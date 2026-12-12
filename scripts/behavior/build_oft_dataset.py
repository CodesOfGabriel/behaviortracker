"""Build crops/features from human intervals, grouped by animal/session/video hash."""
import argparse
import csv
import json
import math
from pathlib import Path
import random
import shutil
import tempfile
from common import write_json
from behavior.contracts import CACHED_SCHEMA, POSTURES, SCHEMA, feature_names
from behavior.open_field import extract, sha256
from oft_dataset_registry import load_frozen_splits


def split_videos(videos, seed=42):
    # Connected components also keep repeat sessions and duplicate videos together.
    parents = list(range(len(videos)))
    def find(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i
    for i, a in enumerate(videos):
        for j in range(i):
            if any(a[k] == videos[j][k] for k in ('animal_id', 'session_id', 'sha256')):
                parents[find(i)] = find(j)
    groups = sorted({find(i) for i in range(len(videos))})
    if len(groups) < 3:
        raise ValueError('At least three independent animal/session/video groups are required for train/validation/test')
    random.Random(seed).shuffle(groups)
    ntest, nval = max(1, round(len(groups)*.2)), max(1, round(len(groups)*.2))
    assignments = {group: 'test' if i < ntest else 'validation' if i < ntest+nval else 'train' for i,group in enumerate(groups)}
    return {v['video_id']: assignments[find(i)] for i,v in enumerate(videos)}


def read_intervals(path):
    grouped = {}
    with Path(path).open(newline='', encoding='utf-8-sig') as source:
        for row in csv.DictReader(source):
            start, end = float(row['start_sec']), float(row['end_sec'])
            if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start or row['label'] not in POSTURES or not row['annotator_id'].strip():
                raise ValueError('Invalid human interval')
            row.update(start=start, end=end)
            grouped.setdefault(row['video_id'], []).append(row)
    for intervals in grouped.values():
        intervals.sort(key=lambda r: r['start'])
        if any(b['start'] < a['end'] for a,b in zip(intervals,intervals[1:])):
            raise ValueError('Overlapping human intervals require adjudication before training')
    return grouped


def build(dataset_root, output, ffmpeg, ffprobe, seed=42, rate=15, splits=None, saved_tracking=False, pose_hash=None):
    root, output = Path(dataset_root), Path(output)
    with (root/'annotations/videos.csv').open(newline='', encoding='utf-8-sig') as source:
        videos = list(csv.DictReader(source))
    if len({v['video_id'] for v in videos}) != len(videos):
        raise ValueError('Duplicate video IDs')
    for v in videos:
        if any(not v.get(k,'').strip() for k in ('video_id','animal_id','session_id','arena_id','sha256')):
            raise ValueError('Video provenance is incomplete')
        if Path(v['video_id']).name != v['video_id'] or any(c in v['video_id'] for c in '/\\'):
            raise ValueError('Unsafe video ID')
    frozen_sha = sha256(splits) if splits else None
    frozen = load_frozen_splits(splits, videos) if splits else None
    assignments = frozen["videos"] if frozen else split_videos(videos, seed)
    annotations = read_intervals(root/'annotations/intervals.csv')
    schema = CACHED_SCHEMA if saved_tracking else SCHEMA
    if not set(annotations).issubset({v['video_id'] for v in videos}):
        raise ValueError('Intervals reference a video absent from videos.csv')
    if output.exists():
        raise ValueError('Use a new output directory to preserve dataset snapshots')
    output.parent.mkdir(parents=True,exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix='oft-dataset-', dir=output.parent))
    try:
        with (work/'dataset.jsonl').open('w') as stream:
            reports = {}
            for video in videos:
                vid = video['video_id']
                tracking = root/'tracking'/vid
                request = json.loads((tracking/'request.json').read_text(encoding='utf-8'))
                filename = video.get('filename') or f'{vid}.mp4'
                if Path(filename).name != filename or '/' in filename or '\\' in filename:
                    raise ValueError('Video filename must stay inside videos/')
                path = root/'videos'/filename
                for annotation in annotations.get(vid, []):
                    if annotation.get('video_sha256') and annotation['video_sha256'] != video['sha256']:
                        raise ValueError('Annotation refers to a different video')
                    if (saved_tracking or video.get('tracking_job_id')) and annotation.get('tracking_job_id') and annotation['tracking_job_id'] != video.get('tracking_job_id'):
                        raise ValueError('Annotation refers to a different tracking run')
                request.update(video=str(path), videoSha256=video['sha256'],samples=str(tracking/'samples.jsonl'), ffmpeg=ffmpeg, ffprobe=ffprobe, sampleRateHz=rate)
                if saved_tracking:
                    from behavior.cached_rearing import extract_cached
                    request["pose"] = str(tracking/'wistar-lab.jsonl')
                    rows, _, report = extract_cached(request, None, pose_hash)
                    report["geometryCandidates"] = geometry_candidates(tracking, request)
                else:
                    rows, _, report = extract(request, work/vid, save_crops=True)
                if any(a['end'] > report['durationSec']+.002 for a in annotations.get(vid, [])):
                    raise ValueError('Annotation exceeds video support')
                video_annotations = annotations.get(vid, [])
                cursor = 0
                for row in rows:
                    while cursor < len(video_annotations) and video_annotations[cursor]['end'] <= row['timestampSec'] + 1e-7:
                        cursor += 1
                    annotation = video_annotations[cursor] if cursor < len(video_annotations) else None
                    if annotation and (annotation['start'] > row['timestampSec'] + 1e-7 or annotation['end'] < row['endSec'] - 1e-7):
                        annotation = None
                    row.update(label=annotation['label'] if annotation else 'UNKNOWN', annotatorId=annotation['annotator_id'] if annotation else None,
                        videoId=vid,animalId=video['animal_id'],sessionId=video['session_id'],arenaId=video['arena_id'],condition=video.get('condition','unspecified'),
                        videoSha256=video['sha256'],split=assignments[vid])
                    if row.get('cropPath'):
                        row['cropPath'] = f"{vid}/{row['cropPath']}"
                    stream.write(json.dumps(row, allow_nan=False)+'\n')
                reports[vid] = report
        if frozen:
            shutil.copyfile(splits, work/'splits.json')
            if sha256(work/'splits.json') != frozen_sha:
                raise ValueError('Frozen partitions changed while building the dataset')
        else:
            write_json(work/'splits.json',dict(seed=seed,policy='connected_animal_session_sha256',videos=assignments))
        write_json(work/'dataset_manifest.json',dict(schemaVersion=1,featureSchema=schema,features=list(feature_names(schema)),
            sampleRateHz=None if saved_tracking else rate, poseModelSha256=pose_hash if saved_tracking else None,
            annotationsSha256=sha256(root/'annotations/intervals.csv'),videosSha256=sha256(root/'annotations/videos.csv'),
            splitsSha256=sha256(work/'splits.json'),videos=videos,reports=reports))
        shutil.copy(root/'annotations/intervals.csv',work/'human_intervals.csv')
        work.rename(output)
    except BaseException:
        shutil.rmtree(work,ignore_errors=True)
        raise


def geometry_candidates(tracking, request):
    from behavior.open_field import read_samples
    from behavior.rearing_evidence import analyze
    report, _ = analyze(list(read_samples(tracking/'samples.jsonl')), request["config"])
    return [{key: row[key] for key in ("startSec", "endSec", "timestampSec")}
            for row in report["candidates"]]


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root');parser.add_argument('output');parser.add_argument('--ffmpeg',default='ffmpeg');parser.add_argument('--ffprobe',default='ffprobe');parser.add_argument('--seed',type=int,default=42);parser.add_argument('--rate',type=int,choices=[10,15,30],default=15)
    parser.add_argument('--splits',type=Path,help='Reuse frozen partitions from the Open Field catalogue')
    parser.add_argument('--saved-tracking', action='store_true', help='Build from saved silhouettes and optional ResNet-50 D pose')
    parser.add_argument('--pose-model-sha256', help='SHA-256 of the pinned ResNet-50 D ONNX file')
    args=parser.parse_args()
    if args.pose_model_sha256 and (not args.saved_tracking or len(args.pose_model_sha256) != 64
                                  or any(c not in '0123456789abcdef' for c in args.pose_model_sha256)):
        parser.error('--pose-model-sha256 requires --saved-tracking and a lowercase SHA-256')
    build(args.root,args.output,args.ffmpeg,args.ffprobe,args.seed,args.rate,args.splits,args.saved_tracking,args.pose_model_sha256)

"""Cache development crop candidates from the existing Wistar detector and native video pixels."""

import argparse
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import cv2 as cv
import torch

from consolidate_oft_review import read_json, verify
from oft_dataset_registry import read_csv, sha256, write_json
from run_oft_development_benchmark import PYTHON_SOURCE, load_detector, native_frames

KIND = "oft-native-wistar-detector-crops"


def prepare(args):
    if args.threads < 1:
        raise ValueError("Set a positive CPU thread count")
    verify(args.dataset)
    catalog = {row["videoId"]:row for row in read_json(args.dataset/"metadata/catalog.json")["recordings"]}
    videos = {row["video_id"]:Path(row["source_path"]) for row in read_csv(args.dataset/"metadata/videos.csv")}
    plan = read_json(args.dataset/"metadata/annotation-plan.json")
    args.output.mkdir(parents=True,exist_ok=True)
    header = args.output/"policy.json"
    index = args.output/"index.json"
    if index.exists():
        raise FileExistsError("This crop cache is already complete")
    cv.setNumThreads(1)
    torch.set_num_threads(args.threads)
    app, model, weights = load_detector(args.models)
    policy = dict(kind=KIND, coordinateSpace="original_display_pixels",
        intakeSha256=sha256(args.dataset/"dataset_manifest.json"),
        sourceSamplingSha256=sha256(args.dataset/"metadata/annotation-plan.json"),
        detectorSha256=weights, threshold=app["DETECTOR_THRESHOLD"], precisionMode=False,
        processing="native displayed pixels, independent per frame, existing uncalibrated detector selection",
        trainingRole="frozen development crop source", threads=args.threads, torch=torch.__version__, openCV=cv.__version__,
        detectorPipelineSha256=sha256(PYTHON_SOURCE/"hybrid_pipeline.py"),
        selectionSha256=sha256(PYTHON_SOURCE/"hybrid/detector_wistar.py"), toolSha256=sha256(Path(__file__)))
    if header.exists():
        if read_json(header) != policy:
            raise ValueError("The partial crop cache uses a different policy")
    else:
        write_json(header,policy)
    policy_hash = sha256(header)
    completed = []
    for entry in plan["recordings"]:
        video_id = entry["videoId"]
        record = catalog[video_id]
        video = videos[video_id]
        path = args.output/(video_id+".json")
        if sha256(video) != record["videoSha256"]:
            raise ValueError(f"Source hash changed: {video.name}")
        if path.exists():
            document = read_json(path)
            if document["videoSha256"] != record["videoSha256"] or document["policySha256"] != policy_hash:
                raise ValueError(f"Stored crop result differs from the current policy: {video.name}")
        else:
            began = perf_counter()
            frames = {row["frameIndex"]:row["timestampSec"] for row in entry["frames"]}
            dims = record["width"],record["height"]
            rows = []
            print(f"Scoring the 50 planned frames in {video.name}",flush=True)
            for i,image in native_frames(video,frames,dims,args.ffmpeg,record["firstSourcePtsSec"]):
                rgb = cv.cvtColor(image,cv.COLOR_BGR2RGB)
                with torch.inference_mode():
                    values, = app["detector_predictions"](model,[app["detector_rgb_tensor"](rgb)])
                candidates = [dict(score=score,x1=x1,y1=y1,x2=x2,y2=y2)
                              for score,label,x1,y1,x2,y2 in values if label==1]
                selected = app["select_detection"](candidates,*dims,threshold=policy["threshold"])
                box = selected["bboxRaw"]
                rows.append(dict(frameIndex=i,timestampSec=frames[i],
                    cropBox=[box[k] for k in ("x","y","width","height")] if box else None, score=selected["score"]))
                if len(rows)%10==0:
                    print(f"{video.name} {len(rows)}/{len(frames)}",flush=True)
            document = dict(policySha256=policy_hash,videoId=video_id,videoSha256=record["videoSha256"],
                dimensions=list(dims), frames=rows, usable_crops=sum(row["cropBox"] is not None for row in rows),
                seconds=perf_counter()-began)
            with TemporaryDirectory(dir=args.output,prefix="oft-detector-") as temp:
                staged = Path(temp)/path.name
                write_json(staged,document)
                staged.rename(path)
        completed.append(dict(videoId=video_id,sha256=sha256(path),frames=len(document["frames"]),
                              usable_crops=document["usable_crops"]))
        print(f"Saved {video.name}: {document['usable_crops']} of {len(document['frames'])} crops",flush=True)
    write_json(index,dict(policySha256=policy_hash,intakeSha256=policy["intakeSha256"],recordings=completed))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset","models","ffmpeg","output"):
        cli.add_argument(f"--{name}",type=Path,required=True)
    cli.add_argument("--threads",type=int,default=4)
    prepare(cli.parse_args())


if __name__ == "__main__":
    main()

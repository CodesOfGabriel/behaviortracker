"""Cache frozen visual features at the exact source frames of the FST motion stream."""

import argparse
import json
from pathlib import Path
from time import perf_counter, process_time

import cv2 as cv
import numpy as np
import onnxruntime as ort

from extract_fst_motion import peak_rss
from extract_fst_backbone import FEATURE_WIDTH
from fst_review_data import read_json, sha256
from oft_resnet50_d import native_crop
from opencv_engine import read_frames, timestamps, write_json


def run(args):
    source_sha = sha256(args.video)
    manifest = read_json(args.recording)
    motion = read_json(args.motion/"report.json")
    backbone = read_json(args.backbone/"manifest.json")
    model = args.backbone/"backbone.onnx"
    motion_path = args.motion/"features.jsonl"
    if (manifest.get("schema") != "fst-review-recording-1" or manifest["sourceSha256"] != source_sha
            or motion.get("schema") != "fst-cylinder-motion-1" or motion["sourceSha256"] != source_sha
            or motion["featuresSha256"] != sha256(motion_path)
            or backbone.get("schema") != "fst-ofd50-backbone-1" or backbone["backboneSha256"] != sha256(model)):
        raise ValueError("The recording, motion stream and backbone must match their manifests")
    if args.preview_frames is not None and args.preview_frames < 1:
        raise ValueError("Preview length must be positive")
    width, height = manifest["width"], manifest["height"]
    output_scale = min(1, 1280/width, 720/height)
    size = round(width*output_scale), round(height*output_scale)
    sx, sy = size[0]/width, size[1]/height
    tanks = {}
    for tank in motion["tanks"]:
        name, roi = tank["animalId"], tank["roiPx"]
        x, y, w, h = (roi[key] for key in ("x", "y", "width", "height"))
        if name in tanks or not (0 <= x < x+w <= width and 0 <= y < y+h <= height):
            raise ValueError("Invalid cylinder rectangle")
        x1, y1, x2, y2 = round(x*sx), round(y*sy), round((x+w)*sx), round((y+h)*sy)
        if min(x2-x1, y2-y1) < 2:
            raise ValueError("Cylinder too small for the visual feature canvas")
        tanks[name] = x1, y1, x2, y2
    if set(tanks) != set(manifest["subjects"]):
        raise ValueError("Cylinder IDs differ from the review manifest")

    pts = manifest["frameTimestampsSec"]
    jobs = {}
    with motion_path.open(encoding="utf-8") as stream:
        for line in stream:
            sample = json.loads(line)
            frame, subject = sample["frame"], sample["animalId"]
            if not 0 <= frame < len(pts) or abs(sample["timestampSec"]-pts[frame]) > .000001 or subject not in tanks:
                raise ValueError("Motion and review frame identities differ")
            if sample["presence"] == "IN_TANK" and sample["features"] is not None:
                scheduled = jobs.setdefault(frame, set())
                if subject in scheduled:
                    raise ValueError("The same cylinder was scheduled twice for one frame")
                scheduled.add(subject)
    expected_frames = min(len(pts), args.preview_frames or len(pts))
    expected_rows = sum(len(subjects) for index, subjects in jobs.items() if index < expected_frames)
    if not expected_rows:
        raise ValueError("No eligible samples for the visual cache")
    cv.setNumThreads(1)
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model), options, providers=["CPUExecutionProvider"])
    frames = read_frames(str(args.video), args.ffmpeg, width, height, output_size=size, frame_limit=args.preview_frames)
    clock = timestamps(str(args.video), args.ffprobe)
    args.output.mkdir(parents=True, exist_ok=True)
    keys = []
    features = np.empty((expected_rows, FEATURE_WIDTH), dtype=np.float32)
    processed = 0
    started, cpu_start = perf_counter(), process_time()
    try:
        for index, image in enumerate(frames):
            stamp = next(clock, None)
            if stamp is None or index >= expected_frames or abs(stamp-pts[index]) > .000001:
                raise ValueError("Decoded source video disagrees with review PTS")
            processed += 1
            if index not in jobs:
                continue
            inputs, subjects = [], sorted(jobs[index])
            for subject in subjects:
                x1, y1, x2, y2 = tanks[subject]
                crop = image[y1:y2, x1:x2]
                tensor, _, _ = native_crop(crop, dict(x=0, y=0, width=x2-x1, height=y2-y1))
                inputs.append(tensor)
            batch, = session.run(["visual_features"], {"images": np.stack(inputs)})
            if batch.shape != (len(inputs), FEATURE_WIDTH) or not np.isfinite(batch).all():
                raise ValueError("Invalid frozen visual feature output")
            features[len(keys):len(keys)+len(inputs)] = batch
            keys.extend((index, subject) for subject in subjects)
        if processed != expected_frames or len(keys) != expected_rows or args.preview_frames is None and next(clock, None) is not None:
            raise ValueError("Visual feature extraction did not reach the declared frame boundary")
    finally:
        frames.close()
        clock.close()

    elapsed, cpu = perf_counter()-started, process_time()-cpu_start
    pending = args.output/"visual.pending.npz"
    np.savez(pending, features=features, frame=np.asarray([key[0] for key in keys]), subject=np.asarray([key[1] for key in keys]))
    target = args.output/"visual.npz"
    pending.replace(target)
    report = dict(schema="fst-cylinder-visual-1", experimental=True, preview=args.preview_frames is not None, sourceSha256=source_sha,
                  motionSha256=motion["featuresSha256"], backboneSha256=backbone["backboneSha256"], featureSha256=sha256(target),
                  recordingSha256=sha256(args.recording), featureCodeSha256=sha256(Path(__file__)), processedFrames=processed,
                  featureRows=len(keys), resizedFrame=size, elapsedSec=elapsed, pythonCpuSec=cpu,
                  decodedFps=processed/elapsed, pythonPeakRssBytes=peak_rss(), runtime=ort.__version__)
    write_json(args.output/"report.json", report)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("video", "recording", "motion", "backbone", "output"):
        parser.add_argument("--"+name, required=True, type=Path)
    parser.add_argument("--ffmpeg", required=True)
    parser.add_argument("--ffprobe", required=True)
    parser.add_argument("--preview-frames", type=int, help="Check the first N frames; these outputs are ineligible for training")
    run(parser.parse_args())

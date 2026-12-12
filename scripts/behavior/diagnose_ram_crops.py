"""Probe frozen RAM pose using label-guided crops on the same development frames."""

import argparse
import json
from pathlib import Path

import cv2 as cv
import numpy as np

from benchmark_ram_transfer import ResNet, Scores, align_frame, decode, native_crop, reference_data, sampled_frames, sha, verify_source_clock
from opencv_engine import write_json
from ram_hybrid import Proposal
from wistar_lab import body_is_usable

FACTORS = (1.25, 1.75, 2.25)
MODES = ("ram_color_crop", *(f"landmark_envelope_{factor}" for factor in FACTORS))


def crops(sample, truth):
    motion = sample.get("arenaToVideo")
    points = np.asarray([point for point in truth.values() if point is not None], np.float64)
    if motion is not None:
        inverse = cv.invertAffineTransform(np.asarray(motion, np.float64).reshape(2, 3))
        points = points@inverse[:, :2].T + inverse[:, 2]
    if len(points) < 2:
        raise ValueError("The crop probe requires two visible landmarks at minimum")
    center_x, center_y = (points.min(axis=0)+points.max(axis=0))/2
    span = float(max(np.ptp(points, axis=0)))
    boxes = {"ram_color_crop": sample["bbox"] if body_is_usable(sample) else None}
    for factor in FACTORS:
        size = max(16., factor*span)
        boxes[f"landmark_envelope_{factor}"] = dict(x=float(center_x-size/2), y=float(center_y-size/2), width=size, height=size)
    return boxes


def run(args):
    request = json.loads(args.request.read_text(encoding="utf-8-sig"))
    config = request["config"]
    transfer = json.loads(args.baseline.read_text(encoding="utf-8-sig"))
    source_sha = sha(args.video)
    if (request["sourceVideoSha256"] != source_sha or transfer["sourceSha256"] != source_sha
            or config["strategy"] != "ram_color_geometry_v2" or transfer["samplesSha256"] != sha(args.samples)
            or transfer["boxesSha256"] != sha(args.boxes) or transfer["landmarksSha256"] != sha(args.landmarks)):
        raise ValueError("The crop ablation must use the same source and references as the paired transfer run")
    _, points = reference_data(args.boxes, args.landmarks)
    with args.samples.open(encoding="utf-8") as stream:
        samples = [json.loads(line) for line in stream]
    if any(samples[index]["frameIndex"] != index for index in points):
        raise ValueError("The selected reference frame disagrees with the source track")
    verify_source_clock(args.video, request["ffprobe"], (sample["timestampSec"] for sample in samples))
    dimensions = config["width"], config["height"]
    cv.setNumThreads(1)
    runtime = ResNet(args.resnet, threads=1)
    if runtime.digest != transfer["resnetSha256"]:
        raise ValueError("The frozen pose weights differ from the paired transfer run")
    scores = {mode: Scores() for mode in MODES}
    evidence = []
    for index, image in sampled_frames(args.video, points, request, dimensions):
        if image.shape[1::-1] != dimensions:
            raise ValueError("Decoded source frame has unexpected dimensions")
        sample = samples[index]
        frame = align_frame(image, sample.get("arenaToVideo"), dimensions)
        boxes = crops(sample, points[index])
        prepared = {name: native_crop(frame, box) for name, box in boxes.items() if box is not None}
        predictions = runtime.infer([values[0] for values in prepared.values()])
        lookup = dict(zip(prepared, predictions, strict=True))
        report = {}
        for mode in MODES:
            box = boxes[mode]
            landmarks = decode(lookup[mode], *prepared[mode][1:], *dimensions) if box is not None else {}
            proposal = Proposal(mode, box, landmarks) if box is not None else None
            scores[mode].record(proposal, sample, None, points[index])
            report[mode] = dict(cropPx=box, landmarks=landmarks)
        evidence.append(dict(frameIndex=index, timestampSec=sample["timestampSec"], crops=report))
    args.output.mkdir(parents=True, exist_ok=False)
    output = args.output/"predictions.json"
    write_json(output, evidence)
    report = dict(stage="label-guided crop diagnostic on the RAM development frames", sourceSha256=source_sha,
                  transferReportSha256=sha(args.baseline), landmarksSha256=sha(args.landmarks), frozenPoseSha256=runtime.digest,
                  codeSha256=sha(Path(__file__)), predictionsSha256=sha(output), cropScaleFactors=FACTORS,
                  modes={mode: score.summarize(None) for mode, score in scores.items()})
    write_json(args.output/"report.json", report)
    print(json.dumps({mode: (item["within10Px"], item["visibleLandmarks"], item["medianLandmarkPx"])
                      for mode, item in report["modes"].items()}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("video", "request", "samples", "boxes", "landmarks", "resnet", "baseline", "output"):
        parser.add_argument("--"+name, required=True, type=Path)
    run(parser.parse_args())

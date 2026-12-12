"""Compare the frozen OFT models and the RAM baselines on one verified recording."""

import argparse
import ast
from collections import defaultdict
import csv
from hashlib import file_digest
from itertools import groupby
import json
from math import dist
from pathlib import Path
from statistics import median
import sys
from time import perf_counter

import cv2 as cv
import numpy as np

SOURCE = Path(__file__).resolve().parents[2] / "src-tauri" / "python"
sys.path.insert(0, str(SOURCE))

from arena_motion import align_frame
from local_audit_video import video_point
from oft_landmark_region import Runtime as Localizer
from oft_resnet50_d import Runtime as ResNet, native_crop, decode
from opencv_engine import read_frames, timestamps, write_json
from ram_hybrid import BARRIERS, POLICY, Fusion, Proposal, transform_box
from wistar_lab import Runtime as Wistar, body_is_usable, decode as decode_wistar, extract, search

MODES = ("ram_color", "wistar", "resnet_body", "resnet_learned", "resnet_hybrid")


def sha(path):
    with Path(path).open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def reference_data(box_path, landmark_path):
    with box_path.open(encoding="utf-8-sig") as stream:
        boxes = {int(row["frame_index"]): (float(row["timestamp_original_s"]), ast.literal_eval(row["human_box"]))
                 for row in csv.DictReader(stream) if row["method"] == "RAM_v11_color"}
    points = defaultdict(dict)
    with landmark_path.open(encoding="utf-8-sig") as stream:
        for row in csv.DictReader(stream):
            if row["method"] == "C" and row["stage"] == "raw":
                index = int(row["source_id"].rsplit("/", 1)[1])
                assert row["landmark"] not in points[index]
                points[index][row["landmark"]] = ((float(row["reference_x"]), float(row["reference_y"]))
                                                    if row["visibility"] == "visible" else None)
    if not boxes or not points:
        raise ValueError("The comparison requires nonempty human box and landmark references")
    return boxes, points


def verify_source_clock(video, ffprobe, times):
    if any(abs(actual-recorded) > .000001 for actual, recorded in zip(timestamps(str(video), ffprobe), times, strict=True)):
        raise ValueError("The decoded source PTS does not match the RAM Color v2 track")


def sampled_frames(video, selected, request, dimensions):
    indexes = sorted(selected)
    frames = read_frames(str(video), request["ffmpeg"], *dimensions,
                         autorotate=request["config"].get("autorotate",True), frame_indices=indexes)
    yield from zip(indexes, frames, strict=True)


def proposal_json(proposal):
    if proposal is None:
        return None
    return {"box": proposal.box, "landmarks": proposal.landmarks, "source": proposal.source,
            "detectorScore": proposal.detector_score}


def box_xyxy(box):
    x, y, w, h = (box[key] for key in ("x", "y", "width", "height"))
    return x, y, x+w, y+h


def iou(first, second):
    area = lambda r: max(0, r[2]-r[0])*max(0, r[3]-r[1])
    intersection = area((max(first[0],second[0]), max(first[1],second[1]), min(first[2],second[2]), min(first[3],second[3])))
    return intersection/(area(first)+area(second)-intersection)


def predict(frame, sample, dimensions, fusion, localizer, resnet, wistar, timings):
    pts = sample["timestampSec"]
    reason = sample.get("reason")
    if reason in BARRIERS:
        fusion.select(None, None, pts, reason)
        return dict.fromkeys(MODES), {"hybridReason": reason}
    motion = sample.get("arenaToVideo")
    baseline = sample["bbox"] if body_is_usable(sample) else None
    start = perf_counter()
    discovered, confidence = localizer.predict_region(frame)
    timings["learnedLocalizer"] += perf_counter()-start
    inverse = cv.invertAffineTransform(np.asarray(motion, np.float64).reshape(2,3)) if motion is not None else None
    learned = transform_box(discovered, inverse)
    aligned = align_frame(frame, motion, dimensions) if baseline or fusion.plausible_box(learned) else None
    proposals, tensors, crops = {}, [], []
    for source, box in (("ram_color",baseline),("learned",learned)):
        if fusion.plausible_box(box):
            tensor, offset, scale = native_crop(aligned, box)
            tensors.append(tensor)
            crops.append((source,box,offset,scale))
    if tensors:
        start = perf_counter()
        values = resnet.infer(tensors)
        timings["resnetPoseBatches"] += perf_counter()-start
        for (source, box, offset, scale), prediction in zip(crops, values, strict=True):
            proposals[source] = Proposal(source, box, decode(prediction, offset, scale, *dimensions),
                                         confidence if source == "learned" else None)
    classic, neural = proposals.get("ram_color"), proposals.get("learned")
    selected, hybrid_reason = fusion.select(classic, neural, pts, reason)
    wistar_proposal = None
    if baseline is not None:
        window = search(baseline)
        start = perf_counter()
        values, = wistar.infer([extract(aligned, window)])
        timings["wistarPoseWithCrop"] += perf_counter()-start
        wistar_proposal = Proposal("ram_color", baseline, decode_wistar(values, window, *dimensions))
    modes = dict(zip(MODES, [Proposal("ram_color", baseline, {}) if baseline else None,
                            wistar_proposal, classic, neural, selected], strict=True))
    return modes, {"hybridReason": hybrid_reason, "learnedRawBoxSourcePx": discovered, "learnedScore": confidence}


class Scores:
    def __init__(self):
        self.boxes = []
        self.points = defaultdict(list)
        self.present = []
        self.false_occluded = 0

    def record(self, proposal, sample, box, points):
        self.present.append(proposal is not None)
        motion = sample.get("arenaToVideo")
        mapped = transform_box(proposal.box, motion) if proposal else None
        if box:
            self.boxes.append(iou(box_xyxy(mapped), box) if mapped else None)
        for name, truth in points.items():
            observation = proposal.landmarks.get(name, {}).get("point") if proposal else None
            if truth is None:
                self.false_occluded += observation is not None
            else:
                error = dist(video_point((observation["x"], observation["y"]), motion), truth) if observation else None
                self.points[name].append(error)

    def summarize(self, clock):
        errors = [value for values in self.points.values() for value in values if value is not None]
        n = len(self.present)
        gaps = None
        if clock is not None:
            gaps = max((clock[ids[-1]+1]-clock[ids[0]]
                        for seen, indexes in groupby(range(n), key=self.present.__getitem__)
                        if not seen and (ids := list(indexes))), default=0.)
        report = dict(frames=n, accepted=sum(self.present), coverage=sum(self.present)/n,
                      maxGapSec=gaps, referenceBoxes=len(self.boxes), iou50=sum(value is not None and value >= .5 for value in self.boxes),
                      visibleLandmarks=sum(map(len,self.points.values())), emittedLandmarks=len(errors),
                      within10Px=sum(value <= 10 for value in errors), medianLandmarkPx=median(errors) if errors else None,
                      falseOccluded=self.false_occluded)
        report["byLandmark"] = {name: dict(visible=len(values), emitted=sum(value is not None for value in values),
                                             within10Px=sum(value is not None and value <= 10 for value in values))
                                for name, values in self.points.items()}
        return report


def benchmark(args):
    request = json.loads(args.request.read_text(encoding="utf-8-sig"))
    video_sha = sha(args.video)
    if request.get("sourceVideoSha256") != video_sha or args.reference_sha != video_sha:
        raise ValueError("Video, body tracking and references must identify the same source SHA-256")
    config = request["config"]
    if config.get("protocol") != "radial_arm_maze" or config.get("strategy") != "ram_color_geometry_v2":
        raise ValueError("The source tracking must use RAM Color v2")
    track = json.loads(args.track_manifest.read_text(encoding="utf-8-sig"))
    if (track.get("timing") != "ffprobe_pts" or not track.get("algorithmVersion", "").startswith("ram-color-geometry-2-")
            or any(track["config"].get(key) != config[key] for key in ("strategy", "width", "height", "walkablePolygonPx", "autorotate"))):
        raise ValueError("The track manifest does not describe the requested RAM Color v2 calibration and timing")
    with args.samples.open(encoding="utf-8") as stream:
        samples = [json.loads(line) for line in stream]
    times = [sample["timestampSec"] for sample in samples]
    if len(times) < 2 or any(sample["frameIndex"] != i for i,sample in enumerate(samples)) or not all(a < b for a,b in zip(times,times[1:])):
        raise ValueError("Tracking indices/PTS are not aligned")
    verify_source_clock(args.video, request["ffprobe"], times)
    boxes, points = reference_data(args.boxes, args.landmarks)
    if any(abs(samples[index]["timestampSec"]-entry[0]) > .001 for index,entry in boxes.items()):
        raise ValueError("Human box PTS does not match the body track")
    dimensions = config["width"],config["height"]
    cv.setNumThreads(2)
    localizer = Localizer(args.resnet/"localizer.onnx", json.loads(args.localizer_manifest.read_text(encoding="utf-8"))["files"]["localizer.onnx"])
    resnet, wistar = ResNet(args.resnet), Wistar(args.wistar, threads=4)
    fusion = Fusion(config["walkablePolygonPx"], *dimensions)
    frames = sampled_frames(args.video, boxes.keys() | points.keys(), request, dimensions) if args.sampled else enumerate(
        read_frames(str(args.video), request["ffmpeg"], *dimensions, autorotate=config.get("autorotate",True)))
    scores = {mode: Scores() for mode in MODES}
    timing = defaultdict(float)
    metadata = {"scope": "annotated frames only" if args.sampled else "whole recording", "sourceSha256": video_sha,
                "config": track["config"], "bodyAlgorithmVersion": track["algorithmVersion"], "bodyManifestSha256": sha(args.track_manifest),
                "requestSha256": sha(args.request), "policy": POLICY, "samplesSha256": sha(args.samples), "boxesSha256": sha(args.boxes),
                "landmarksSha256": sha(args.landmarks), "resnetSha256": resnet.digest, "localizerSha256": sha(args.resnet/"localizer.onnx"),
                "wistarSha256": wistar.digest, "benchmarkCodeSha256": sha(__file__), "fusionCodeSha256": sha(SOURCE/"ram_hybrid.py"),
                "opencvVersion": cv.__version__, "decoder": "ffmpeg rawvideo bgr24", "decoderSha256": sha(request["ffmpeg"]),
                "stage": "experimental zero-shot development benchmark"}
    args.output.mkdir(parents=True, exist_ok=True)
    pending = args.output/"predictions.pending.jsonl"
    started = perf_counter()
    with pending.open("w", encoding="utf-8") as output:
        for index, image in frames:
            sample = samples[index]
            if image.shape[1::-1] != dimensions:
                raise ValueError(f"Unexpected oriented source resolution at frame {index}")
            predictions, diagnostic = predict(image, sample, dimensions, fusion, localizer, resnet, wistar, timing)
            reference_box = boxes[index][1] if index in boxes else None
            for mode, proposal in predictions.items():
                scores[mode].record(proposal, sample, reference_box, points.get(index, {}))
            output.write(json.dumps({"frameIndex":index,"timestampSec":sample["timestampSec"],"arenaToVideo":sample.get("arenaToVideo"),
                                     "observations":{mode:proposal_json(proposal) for mode,proposal in predictions.items()},**diagnostic}, allow_nan=False)+"\n")
            if index % 120 == 0:
                print(f"RAM frame {index}/{len(samples)}", flush=True)
    expected = len(boxes.keys() | points.keys()) if args.sampled else len(samples)
    if len(scores["ram_color"].present) != expected:
        raise ValueError("Did not process the complete requested frame set")
    clock = None if args.sampled else times + [times[-1] + median(b-a for a,b in zip(times,times[1:]))]
    pending.replace(args.output/"predictions.jsonl")
    elapsed = perf_counter()-started
    metadata.update(elapsedSec=elapsed, processingFps=expected/elapsed, stageSeconds=dict(timing),
                    predictionsSha256=sha(args.output/"predictions.jsonl"),
                    modes={mode:score.summarize(clock) for mode,score in scores.items()})
    write_json(args.output/"report.json", metadata)
    print(json.dumps(metadata["modes"], indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("request", "video", "samples", "track-manifest", "boxes", "landmarks", "resnet", "wistar", "localizer-manifest", "output"):
        parser.add_argument("--" + name, type=Path, required=True)
    parser.add_argument("--reference-sha", required=True)
    parser.add_argument("--sampled", action="store_true", help="Run only on union of labeled frames, with no temporal coverage claim")
    benchmark(parser.parse_args())

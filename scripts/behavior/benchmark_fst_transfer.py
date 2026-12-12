"""Test frozen OFT models on FST cylinders against paired reference frames."""

import argparse
import ast
from bisect import bisect_right
from collections import defaultdict
import csv
import json
from math import dist, isfinite
from pathlib import Path
from statistics import median
from time import perf_counter

from benchmark_ram_transfer import SOURCE, cv, iou, sha
from fst_review_data import BEHAVIORS, agreement, read_json, read_review
from oft_landmark_region import Runtime as Localizer
from oft_resnet50_d import Runtime as Pose, decode, native_crop
from opencv_engine import write_json

MODES = ("whole_frame", "cylinder_roi", "presence_box_pose")
STATES = {"present", "absent", "handling", "uncertain"}
ANATOMY = {"head_midpoint", "neck", "mid_back"}


def bounds(box):
    x, y, w, h = (box[key] for key in ("x", "y", "width", "height"))
    return x, y, x+w, y+h


def inside(x, y, rectangle):
    x1, y1, x2, y2 = rectangle
    return x1 <= x < x2 and y1 <= y < y2


def owned(box, rectangle):
    if not box or min(box["width"], box["height"]) <= 0:
        return None
    x1, y1, x2, y2 = bounds(box)
    return box if inside((x1+x2)/2, (y1+y2)/2, rectangle) else None


def references(args):
    rows, points = defaultdict(dict), defaultdict(dict)
    if args.visual_reference is None:
        if args.landmarks is not None:
            raise ValueError("The landmark CSV needs its corresponding visual reference CSV")
        return rows, points
    with args.visual_reference.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            frame, animal = int(row["frame"]), row["animal"]
            if frame < 0 or animal in rows[frame] or row["visualReference"] not in STATES:
                raise ValueError(f"Invalid reference row {(frame, animal)}")
            rows[frame][animal] = {"pts": float(row["timestampSec"]), "state": row["visualReference"],
                                   "box": ast.literal_eval(row["boxReference"]) if row["boxReference"] else None}
    if not rows:
        raise ValueError("No reference frames")
    if args.landmarks:
        with args.landmarks.open(encoding="utf-8-sig", newline="") as stream:
            for row in csv.DictReader(stream):
                frame, animal, name = int(row["frame"]), row["animal"], row["landmark"]
                if (frame not in rows or animal not in rows[frame] or rows[frame][animal]["state"] != "present"
                        or name not in ANATOMY or name in points[frame, animal] or row["visibility"] not in {"visible", "occluded", "unscorable"}):
                    raise ValueError(f"Invalid landmark reference {(frame, animal, name)}")
                if row["visibility"] != "unscorable":
                    points[frame, animal][name] = (float(row["x"]), float(row["y"])) if row["visibility"] == "visible" else None
    return rows, points


def blind_references(args, video, tanks):
    if not args.blind_review:
        return [], {}
    if args.review_manifest is None:
        raise ValueError("Provide the recording manifest with the blind review files")
    manifest = read_json(args.review_manifest)
    clock = manifest["frameTimestampsSec"]
    if (manifest.get("schema") != "fst-review-recording-1" or manifest.get("sourceSha256") != video["sha256"]
            or (manifest["width"], manifest["height"]) != (video["width"], video["height"])
            or len(clock) != video["frameCount"] or len(clock) < 2 or clock[0] != 0
            or any(not isfinite(value) for value in clock) or any(a >= b for a, b in zip(clock, clock[1:]))
            or not isfinite(manifest["endSec"]) or manifest["endSec"] <= clock[-1]
            or set(manifest["subjects"]) != set(tanks)):
        raise ValueError("Blind review manifest does not match the source video and cylinders")
    observers = []
    paired = defaultdict(dict)
    for path in args.blind_review:
        reviewer, intervals, anatomy = read_review(path, manifest)
        if not anatomy or any(observer[0].casefold() == reviewer.casefold() for observer in observers):
            raise ValueError("Use distinct blind observers with at least one anatomical annotation each")
        observers.append((reviewer, intervals, anatomy))
        for (subject, index, name), row in anatomy.items():
            reference = paired[index, subject].setdefault(reviewer, dict(pts=clock[index], points={}, state="uncertain", box=None))
            timeline = intervals[subject]
            position = bisect_right(timeline, index, key=lambda item: item["startFrame"]) - 1
            state = timeline[position]["state"] if position >= 0 and index < timeline[position]["endFrame"] else "uncertain"
            if state in BEHAVIORS:
                reference["state"] = "present"
            elif state in {"absent", "handling", "transition"}:
                reference["state"] = state
            if row["visibility"] == "visible":
                if state == "absent" or not inside(row["x"], row["y"], tanks[subject]):
                    raise ValueError(f"Visible point contradicts presence or cylinder at frame {index} for {subject}")
                if state not in {"handling", "transition"}:
                    reference["points"][name] = row["x"], row["y"]
                    reference["state"] = "present"
            elif row["visibility"] == "occluded" and state not in {"handling", "transition", "absent"}:
                reference["points"][name] = None
    return observers, paired


def score_reference(mode, label, points, box, useful):
    if label["state"] == "present":
        mode["presentBoxes"].append(box is not None)
        for key in sorted(ANATOMY):
            mode[f"{key}Emissions"].append(key in useful)
    if label["state"] == "absent":
        mode["absentFalseBoxes"].append(box is not None)
    if label["state"] in {"handling", "transition"}:
        mode[f"{label['state']}BoxesOutsideScoring"].append(box is not None)
    if body := label["box"]:
        mode["bodyIoU"].append(iou(bounds(box), body) if box else None)
        for key in sorted(ANATOMY):
            mode[f"{key}InApproximateBox"].append(key in useful and inside(*useful[key], body))
    for key, truth in points.items():
        if truth is None:
            mode["occludedFalsePoints"].append(key in useful)
        else:
            error = dist(useful[key], truth) if key in useful else None
            mode["visiblePointErrorsPx"].append(error)
            mode[f"{key}Pck10"].append(error is not None and error <= 10)


def benchmark(args):
    baseline = json.loads(args.baseline.read_text(encoding="utf-8"))
    video = baseline["video"]
    source_sha = sha(args.video)
    if source_sha != video["sha256"] or source_sha != args.reference_sha or baseline["engineId"] != "opencv-fst-presence-3":
        raise ValueError("Video, baseline and references must identify the same source and presence engine")
    rows, points = references(args)
    tanks = {tank["animalId"]: tuple(map(int, bounds(tank["roiPx"]))) for tank in baseline["tanks"]}
    if any(not (0 <= x < x2 <= video["width"] and 0 <= y < y2 <= video["height"])
           for x, y, x2, y2 in tanks.values()):
        raise ValueError("Cylinder ROI outside original video")
    observers, blind = blind_references(args, video, tanks)
    targets = {index: set(animal_rows) for index, animal_rows in rows.items()}
    for index, animal in blind:
        targets.setdefault(index, set()).add(animal)
    if not targets:
        raise ValueError("Provide a visual reference CSV or blind anatomy review files")
    baseline_rows = {(row["frame"], row["animalId"]): row for row in baseline["frames"] if row["frame"] in targets}
    cv.setNumThreads(2)
    localizer = Localizer(args.resnet/"localizer.onnx", json.loads(args.localizer_manifest.read_text(encoding="utf-8"))["files"]["localizer.onnx"])
    pose = Pose(args.resnet)
    scores, timings = defaultdict(lambda: defaultdict(list)), defaultdict(float)
    observer_scores = {reviewer: defaultdict(lambda: defaultdict(list)) for reviewer, _, _ in observers}
    output = []
    capture = cv.VideoCapture(str(args.video))
    started = perf_counter()
    try:
        for index, animals in sorted(targets.items()):
            if not capture.set(cv.CAP_PROP_POS_FRAMES, index):
                raise ValueError(f"Cannot seek frame {index}")
            success, image = capture.read()
            pts = capture.get(cv.CAP_PROP_POS_MSEC)/1000
            if not success or image.shape[1::-1] != (video["width"], video["height"]) or int(capture.get(cv.CAP_PROP_POS_FRAMES)) != index+1:
                raise ValueError(f"Invalid source frame {index}")
            start = perf_counter()
            full_box, full_score = localizer.predict_region(image)
            timings["wholeFrameLocalizer"] += perf_counter()-start
            owners = [animal for animal, roi in tanks.items() if owned(full_box, roi)]
            for animal in sorted(animals):
                label = rows.get(index, {}).get(animal)
                blind_labels = blind.get((index, animal), {})
                presence = baseline_rows[index, animal]
                if any(abs(pts-entry["pts"]) > .004 or abs(presence["timestampSec"]-entry["pts"]) > .000001
                       for entry in ([label] if label is not None else []) + list(blind_labels.values())):
                    raise ValueError(f"Unverified source PTS at frame {index} for {animal}")
                roi = tanks[animal]
                x1, y1, x2, y2 = roi
                start = perf_counter()
                local, score = localizer.predict_region(image[y1:y2, x1:x2])
                timings["perCylinderLocalizer"] += perf_counter()-start
                mapped = {**local, "x": local["x"]+x1, "y": local["y"]+y1} if local else None
                candidates = {
                    "whole_frame": (full_box if owners == [animal] else None, full_score),
                    "cylinder_roi": (owned(mapped, roi), score),
                    "presence_box_pose": (presence["bbox"], None),
                }
                crops = {name: native_crop(image, box) for name, (box, _) in candidates.items() if box is not None}
                start = perf_counter()
                results = pose.infer([item[0] for item in crops.values()]) if crops else []
                timings["sharedPoseBatches"] += perf_counter()-start
                poses = dict(zip(crops, results, strict=True))
                observations = {}
                for name, (box, detector_score) in candidates.items():
                    raw = decode(poses[name], *crops[name][1:], video["width"], video["height"]) if box else {}
                    useful = {key: (point["x"], point["y"]) for key, value in raw.items()
                              if key in ANATOMY and (point := value["point"]) is not None and inside(point["x"], point["y"], roi)}
                    if label is not None:
                        score_reference(scores[name], label, points[index, animal], box, useful)
                    for reviewer, reference in blind_labels.items():
                        score_reference(observer_scores[reviewer][name], reference, reference["points"], box, useful)
                    observations[name] = {"boxPx": box, "detectorScore": detector_score, "rawLandmarks": raw,
                                          "cylinderLandmarksPx": useful}
                output.append(dict(frame=index, timestampSec=presence["timestampSec"], animalId=animal, presence=presence["presence"],
                                   observations=observations, wholeFrameProposalPx=full_box, cylinderProposalPx=mapped))
    finally:
        capture.release()

    def summarize(mode):
        boxes = mode["bodyIoU"]
        errors = [error for error in mode["visiblePointErrorsPx"] if error is not None]
        return {**{name: {"count": sum(map(bool, values)), "total": len(values)} for name, values in mode.items()
                   if name not in {"bodyIoU", "visiblePointErrorsPx"}},
                "iou50": {"count": int(sum(value is not None and value >= .5 for value in boxes)), "total": len(boxes)},
                "pck10": {"count": sum(error <= 10 for error in errors), "total": len(mode["visiblePointErrorsPx"])},
                "pck25": {"count": sum(error <= 25 for error in errors), "total": len(mode["visiblePointErrorsPx"])},
                "medianLandmarkErrorPx": median(errors) if errors else None}

    elapsed = perf_counter()-started
    args.output.mkdir(parents=True, exist_ok=True)
    predictions = args.output/"predictions.json"
    write_json(predictions, output)
    report = dict(sourceSha256=source_sha, stage="experimental annotated-frame zero-shot development benchmark",
                  baselineSha256=sha(args.baseline), baselineEngine=baseline["engineId"],
                  visualReferenceSha256=sha(args.visual_reference) if args.visual_reference else None, referenceType=args.reference_type,
                  landmarksSha256=sha(args.landmarks) if args.landmarks else None, sampledFrames=len(targets), cylinderRows=len(output),
                  blindManifestSha256=sha(args.review_manifest) if observers else None,
                  blindReviewers={reviewer: dict(reviewSha256=sha(path), modes={name: summarize(observer_scores[reviewer][name]) for name in MODES})
                                  for path, (reviewer, _, _) in zip(args.blind_review, observers, strict=True)},
                  humanAgreement=[dict(reviewers=[first[0], second[0]], metrics=agreement(first, second))
                                  for offset, first in enumerate(observers) for second in observers[offset+1:]],
                  localizerSha256=sha(args.resnet/"localizer.onnx"), poseSha256=pose.digest, benchmarkSha256=sha(__file__),
                  predictionsSha256=sha(predictions), proposalCodeSha256=sha(SOURCE/"oft_landmark_region.py"),
                  modes={mode: summarize(scores[mode]) for mode in MODES}, seconds=elapsed, stageSeconds=dict(timings))
    write_json(args.output/"report.json", report)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("video", "baseline", "resnet", "localizer-manifest", "output"):
        parser.add_argument("--"+name, type=Path, required=True)
    parser.add_argument("--visual-reference", type=Path, help="Paired visual presence and approximate boxes CSV")
    parser.add_argument("--review-manifest", type=Path, help="Manifest from the blind review package")
    parser.add_argument("--blind-review", type=Path, action="append", default=[], help="Blind anatomy review JSON, repeat for additional observers")
    parser.add_argument("--landmarks", type=Path, help="Independent visibility-aware head/trunk references, if available")
    parser.add_argument("--reference-sha", required=True)
    parser.add_argument("--reference-type", required=True)
    benchmark(parser.parse_args())

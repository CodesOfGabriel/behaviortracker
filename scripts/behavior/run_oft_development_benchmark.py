"""Run the pretraining OFT A–F diagnostic matrix on verified development recordings."""

import argparse
from collections import defaultdict
from fractions import Fraction
import json
import math
from pathlib import Path
import re
from statistics import median
import subprocess
from tempfile import TemporaryFile
from time import perf_counter, process_time

import cv2 as cv
import numpy as np

from compare_oft_anatomy import landmarks_in_baseline, load_hrnet, observed_box, PYTHON_SOURCE
from consolidate_oft_review import DEVELOPMENT, POINTS, read_json, verify, write_csv
from oft_dataset_registry import read_csv, sha256, write_json
from oft_pose_cohort import Recording, load_tracking_samples, tracking_directories
from arena_motion import align_frame
from hybrid.pose_refinement import point_usable
from local_audit_video import video_point
import wistar_lab

ENDPOINTS = ("head_midpoint", "tail_base")
METHODS = {
    "A": "existing silhouette display geometry / OpenCV",
    "B": "raw HRNet / OpenCV",
    "C": "raw HRNet / human-verified box",
    "D": "raw Wistar Lab / OpenCV",
    "E": "raw Wistar Lab / human-verified box",
    "F": "raw Wistar Lab / Wistar neural detector",
}


def native_frames(video, frames, dimensions, ffmpeg, first_pts):
    width, height = dimensions
    expression = "+".join(f"eq(n,{index})" for index in frames)
    command = [str(ffmpeg), "-nostdin", "-hide_banner", "-loglevel", "info", "-threads", "2",
               "-copyts", "-i", str(video), "-map", "0:v:0", "-an", "-sn", "-dn", "-filter_threads", "1",
               "-vf", f"select='{expression}',showinfo", "-fps_mode", "passthrough", "-frames:v", str(len(frames)),
               "-pix_fmt", "bgr24", "-c:v", "rawvideo", "-threads", "1", "-f", "rawvideo", "pipe:1"]
    with TemporaryFile() as errors, subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors) as process:
        try:
            for index in frames:
                raw = process.stdout.read(width*height*3)
                if len(raw) != width*height*3:
                    raise ValueError(f"Decoded image truncated in {video.name}, frame {index}")
                yield index, np.frombuffer(raw, np.uint8).reshape(height, width, 3)
            return_code = process.wait()
        finally:
            if process.poll() is None:
                process.kill()
        errors.seek(0)
        log = errors.read().decode("utf-8", "replace")
    if return_code:
        raise ValueError(f"FFmpeg failed for {video.name}: {log[-1500:]}")
    base = Fraction(re.search(r"config in time_base: (\d+/\d+)", log)[1])
    metadata = re.findall(r"\bn:\s*(\d+)\s+pts:\s*(-?\d+).*?\bs:(\d+)x(\d+)", log)
    if len(metadata) != len(frames):
        raise ValueError(f"Decoded frame count mismatch: {video.name}")
    for order, (row, time) in enumerate(zip(metadata, frames.values(), strict=True)):
        index, pts, w, h = map(int, row)
        if index != order or (w, h) != (width, height) or abs(float(pts*base)-first_pts-time) > 1.5e-6:
            raise ValueError(f"Native frame clock or dimensions mismatch: {video.name}, selection {order}")


def run_hrnet(engine, image, box, dimensions, *, raw=False):
    runner, keypoints, columns, _, _ = engine
    rgb = cv.cvtColor(image, cv.COLOR_BGR2RGB)
    result, = runner.inference([(rgb, {"bboxes": np.asarray([box], np.float32)})])
    values = np.asarray(result["bodyparts"], float).reshape(-1, len(keypoints), 3)
    if len(values) != 1:
        raise ValueError("Expected one HRNet pose per crop")
    if raw:
        return {name: tuple(map(float,value)) for name,index in columns.items() if np.isfinite(value := values[0,index]).all()}
    detected = dict(zip(("x", "y", "w", "h"), box), observed=True)
    return {name: (*map(float, value), point_usable(value, detected, *dimensions, .60))
            for name, index in columns.items() if np.isfinite(value := values[0, index]).all()}


def run_wistar(model, image, box, dimensions, motion=None):
    crop = wistar_lab.search(box)
    values, = model.infer([wistar_lab.extract(image, crop)])
    pose = wistar_lab.decode(values, crop, *dimensions)
    return {name: (*video_point(wistar_lab.pair(point["raw"]), motion), point["score"], point["point"] is not None)
            for name, point in pose.items() if point["raw"] is not None}


def box_in_registered_frame(box, motion, dimensions):
    if motion is None:
        return box
    inverse = cv.invertAffineTransform(np.asarray(motion, dtype=float).reshape(2,3)).ravel().tolist()
    x, y, w, h = (box[key] for key in ("x","y","width","height"))
    xs, ys = zip(*(video_point((u,v), inverse) for u in (x,x+w) for v in (y,y+h)))
    left, top = max(0., min(xs)), max(0., min(ys))
    right, bottom = min(dimensions[0], max(xs)), min(dimensions[1], max(ys))
    if left >= right or top >= bottom:
        return None
    return dict(x=left, y=top, width=right-left, height=bottom-top)


def load_detector(directory):
    import runpy
    import torch

    pin = read_json(PYTHON_SOURCE.parents[1]/"models/wistar_df_v2/manifest.json")
    expected = {name: item["sha256"] for name, item in pin["files"].items()}
    if sha256(directory/"best_detector.pth") != expected["best_detector.pth"]:
        raise ValueError("Neural detector checkpoint differs from the distribution manifest")
    env = dict(__VIDEO__="", __OUTPUT__=str(directory), __CSV__="", __MODELS__=str(directory),
               __MODEL_BUNDLE_ID__=pin["bundleId"], __DETECTOR_SHA256__=expected["best_detector.pth"],
               __POSE_SHA256__=expected["snapshot-hrnet_w32-001.pt"], __CONFIG_SHA256__=expected["pytorch_config.yaml"],
               __ARENA__={})
    app = runpy.run_path(str(PYTHON_SOURCE/"hybrid_pipeline.py"), init_globals=env)
    app["detector"].__globals__["DEVICE"] = torch.device("cpu")
    return app, app["detector"](), expected["best_detector.pth"]


def detector_selection(engine, image, arena, *, precision, enforce_center=False, projected_arena=False):
    app, model, _ = engine
    height, width = image.shape[:2]
    if projected_arena:
        from arena import open_field_tracking_mask, visible_open_field_polygons
        roi, floor = visible_open_field_polygons(arena,width,height)
        if roi is None:
            return None
        area = max(float(cv.contourArea(roi)),1.0)
        mask = open_field_tracking_mask(arena,width,height,enclosure=roi)
    else:
        roi, floor, area = app["selection_polygons"](width, height, arena)
        mask = app["arena_mask"](width, height, arena)
    rgb = cv.cvtColor(cv.bitwise_and(image, image, mask=mask), cv.COLOR_BGR2RGB)
    detections, = app["detector_predictions"](model, [app["detector_rgb_tensor"](rgb)])

    def inside_enclosure(center):
        x,y = center
        return mask[int(y),int(x)] != 0 and cv.pointPolygonTest(roi,center,False) >= 0

    # Treat each sparse sample as a fresh acquisition. Full-video temporal association is a separate contrast.
    return app["select_detection"](
        [dict(score=score, x1=x1, y1=y1, x2=x2, y2=y2) for score,label,x1,y1,x2,y2 in detections if label==1],
        width, height, threshold=app["DETECTOR_THRESHOLD"], margin=app["BBOX_MARGIN"],
        roi_polygon=roi, floor_polygon=floor, roi_area=area, roi_overlap_min=app["M4_MIN_ROI_OVERLAP"],
        precision=precision, roi_accepts_center=inside_enclosure if enforce_center else None,
    )


def detector_crop(engine, image, config):
    return detector_selection(engine,image,config["arena"],precision=True)["bboxRaw"]


def p95(errors):
    return float(np.percentile(errors, 95)) if errors else None


def accuracy(rows):
    visible = [row for row in rows if row["visibility"] == "visible"]
    visible_with_scale = [row for row in visible if row["normalization_px"]]
    errors = [row["error_px"] for row in visible if row["error_px"] is not None]
    scaled = [row["error_px"]/row["normalization_px"] for row in visible_with_scale if row["error_px"] is not None]
    other = [row for row in rows if row["visibility"] in ("occluded","not_visible","uncertain")]
    report = dict(visible=len(visible), predicted_visible=len(errors),
                  coverage=len(errors)/len(visible) if visible else None, median_error_px=median(errors) if errors else None,
                  p95_error_px=p95(errors), scaled_visible=len(visible_with_scale), scaled_predicted=len(scaled),
                  median_normalized_error=median(scaled) if scaled else None, p95_normalized_error=p95(scaled),
                  non_visible=len(other), predictions_on_non_visible=sum(row["accepted"] for row in other))
    for key, items, denominator, threshold in (
        ("pck_5", errors, len(visible), 5), ("pck_10", errors, len(visible), 10),
        ("pck_20", errors, len(visible), 20), ("pck_normalized_10pct", scaled, len(visible_with_scale), .10),
    ):
        hits = sum(value <= threshold for value in items)
        report[key] = dict(hits=hits, all_observable=hits/denominator if denominator else None,
                           accepted_only=hits/len(items) if items else None)
    return report


def orientation(rows):
    bundles = defaultdict(dict)
    for row in rows:
        if row["landmark"] in ENDPOINTS:
            bundles[row["video_id"], row["frame_index"]][row["landmark"]] = row
    all_visible = inversions = 0
    errors = []
    for pair in bundles.values():
        head, tail = (pair.get(name, {}) for name in ENDPOINTS)
        if not all(row.get("visibility") == "visible" for row in (head, tail)) or not head["normalization_px"]:
            continue
        all_visible += 1
        if not head["accepted"] or not tail["accepted"]:
            continue
        h, t = [(row["reference_x"], row["reference_y"]) for row in (head, tail)]
        a, b = [(row["x"], row["y"]) for row in (head, tail)]
        if a == b:
            continue
        angle = lambda end, start: math.degrees(math.atan2(end[1]-start[1], end[0]-start[0]))
        errors.append(abs((angle(a,b)-angle(h,t)+180)%360-180))
        margin = .10*head["normalization_px"]
        inversions += math.dist(a,t)+margin < math.dist(a,h) and math.dist(b,h)+margin < math.dist(b,t)
    return dict(observable=all_visible, paired=len(errors), inversions=inversions,
                inversion_rate=inversions/len(errors) if errors else None,
                within_30deg_all=sum(value <= 30 for value in errors)/all_visible if all_visible else None,
                within_30deg_accepted=sum(value <= 30 for value in errors)/len(errors) if errors else None,
                median_angular_error_deg=median(errors) if errors else None, p95_angular_error_deg=p95(errors))


def comparisons(predictions):
    out = []
    for first, second in (("A","B"),("A","D"),("B","C"),("B","D"),("D","E"),("D","F")):
        for name in POINTS:
            grouped = [{(row["video_id"],row["frame_index"]): row for row in predictions
                        if row["method"]==method and row["landmark"]==name and row["visibility"]=="visible"
                        and row["supported_landmark"]} for method in (first,second)]
            common = sorted(grouped[0].keys() & grouped[1].keys())
            observable_rows = [[group[key] for key in common] for group in grouped]
            accepted = [[row for row in rows if row["accepted"]] for rows in observable_rows]
            k = min(map(len, accepted))
            if not common:
                continue
            ranked = [sorted(rows, key=lambda row: (-(row["score"] or 0), row["video_id"], row["frame_index"]))[:k]
                      for rows in accepted]
            shared = [key for key in common if all(group[key]["accepted"] for group in grouped)]
            out.append(dict(first=first, second=second, landmark=name, observable=len(common), equal_coverage_count=k,
                            equal_observable_coverage=k/len(common),
                            first_all_observable=accuracy(observable_rows[0]),
                            second_all_observable=accuracy(observable_rows[1]),
                            first_equal_coverage=accuracy(ranked[0]), second_equal_coverage=accuracy(ranked[1]),
                            paired_count=len(shared),
                            first_paired=accuracy([grouped[0][key] for key in shared]),
                            second_paired=accuracy([grouped[1][key] for key in shared])))
    return out


def matched_orientation(predictions, methods):
    grouped = defaultdict(lambda: defaultdict(dict))
    for row in predictions:
        if row["landmark"] in ENDPOINTS:
            grouped[row["method"]][row["video_id"],row["frame_index"]][row["landmark"]] = row
    results = []
    for first,second in (("A","B"),("A","D"),("B","C"),("B","D"),("D","E"),("D","F")):
        if not {first,second} <= set(methods):
            continue
        a,b = grouped[first],grouped[second]
        observable = [key for key in sorted(a.keys() & b.keys()) if all(
            a[key].get(point, {}).get("visibility") == "visible" and a[key][point]["normalization_px"]
            for point in ENDPOINTS)]
        ranked = []
        for current in (a,b):
            accepted = [key for key in observable if all(current[key][point]["accepted"] for point in ENDPOINTS)]
            ranked.append(sorted(accepted,key=lambda key:(-min(current[key][p]["score"] or 0 for p in ENDPOINTS),key)))
        equal = min(map(len,ranked))
        shared = sorted(set(ranked[0]) & set(ranked[1]))
        score = lambda rows,keys: orientation([row for key in keys for row in rows[key].values()])
        results.append(dict(first=first,second=second,observable=len(observable),equal_count=equal,
                            first_all_observable=score(a,observable),second_all_observable=score(b,observable),
                            equal_first=score(a,ranked[0][:equal]),equal_second=score(b,ranked[1][:equal]),
                            common_count=len(shared),common_first=score(a,shared),common_second=score(b,shared)))
    return results


def run(args):
    manifest = verify(args.dataset)
    catalog = {row["videoId"]: row for row in read_json(args.dataset/"metadata/catalog.json")["recordings"]}
    plan = read_json(args.dataset/"metadata/annotation-plan.json")
    annotations = read_json(args.dataset/"annotations/original_review.json")["annotations"]
    videos = {row["video_id"]: row for row in read_csv(args.dataset/"metadata/videos.csv")}
    recordings = [Recording(dict(row, imageWidth=row["width"], imageHeight=row["height"],
                 displayRotationDeg=catalog[row["videoId"]]["displayRotationDeg"]), row["frames"])
                  for row in plan["recordings"] if row["filename"] in DEVELOPMENT]
    runs = tracking_directories(args.tracking_run, recordings)
    requested = set(args.methods)
    if requested & {"C","E"} and not args.boxes:
        raise ValueError("C and E require independent human-verified crops")
    frozen_targets = {(rec.video_id, f["frameIndex"]): (rec, f["timestampSec"]) for rec in recordings for f in rec.frames}
    boxes = {}
    for row in read_csv(args.boxes) if args.boxes else []:
        key = row["video_id"], int(row["frame_index"])
        rec, pts = frozen_targets[key]
        box = {field: float(row[field]) for field in ("x","y","width","height")}
        x,y,w,h = box.values()
        if (key in boxes or row["video_sha256"] != rec.info["videoSha256"] or float(row["timestamp_sec"]) != pts
                or not (0 <= x < x+w <= rec.dimensions[0] and 0 <= y < y+h <= rec.dimensions[1])):
            raise ValueError(f"Human-verified box does not match the source frame: {key}")
        boxes[key] = box
    if requested & {"C","E"} and not boxes:
        raise ValueError("No human-verified boxes are available")
    if args.threads < 1:
        raise ValueError("Use at least one CPU thread")
    if args.output.exists():
        raise FileExistsError(args.output)
    cv.setNumThreads(1)
    import torch
    torch.set_num_threads(args.threads)
    hrnet = load_hrnet(args.hrnet, "cpu", 1, args.threads) if requested & {"B","C"} else None
    wistar = wistar_lab.Runtime(args.wistar, threads=args.threads) if requested & {"D","E","F"} else None
    detector = load_detector(args.hrnet) if "F" in requested else None
    predictions, timings, run_refs = [], [], []
    for rec in recordings:
        rec_id = rec.video_id
        source = Path(videos[rec_id]["source_path"])
        if sha256(source) != rec.info["videoSha256"]:
            raise ValueError("Native decode source has changed")
        samples, provenance = load_tracking_samples(rec, runs[rec_id])
        config = read_json(runs[rec_id]/"request.json")["config"]
        status = read_json(runs[rec_id]/"status.json")
        run_refs.append(dict(**provenance, filename=source.name, engine=status["version"]))
        targets = {frame["frameIndex"]: frame["timestampSec"] for frame in rec.frames}
        for index, image in native_frames(source, targets, rec.dimensions, args.ffmpeg, catalog[rec_id]["firstSourcePtsSec"]):
            sample = samples.get(index)
            motion = sample.get("arenaToVideo") if sample else None
            usable = bool(sample and wistar_lab.body_is_usable(sample))
            human = boxes.get((rec_id,index))
            truth = annotations.get(f"{rec_id}:{index}", {}).get("points", {})
            head, tail = [truth.get(point, {}) for point in ENDPOINTS]
            scale = math.dist((head["xPx"],head["yPx"]), (tail["xPx"],tail["yPx"])) if (
                head.get("visibility") == tail.get("visibility") == "visible") else None
            needs_registered = ("D" in requested and usable) or ("E" in requested and human) or detector is not None
            registered = align_frame(image, motion, rec.dimensions) if motion and needs_registered else image
            for method in sorted(requested):
                if method in {"C","E"} and human is None:
                    continue
                clock, cpu = perf_counter(), process_time()
                found, box = {}, None
                if method == "A" and sample and sample.get("oftLayers"):
                    found = {name: (x,y,score,True) for name,(x,y,score,_) in landmarks_in_baseline(sample).items()}
                elif method in {"B","C"}:
                    candidate = sample if method=="B" and usable else None
                    if method=="C":
                        candidate = dict(bbox=human, source="segmented", contour=[True])
                    box = observed_box(candidate, "local", *rec.dimensions) if candidate else None
                    if box:
                        found = run_hrnet(hrnet,image,box,rec.dimensions)
                elif method=="D" and usable:
                    box = sample["bbox"]
                    found = run_wistar(wistar, registered, box, rec.dimensions, motion)
                elif method=="E":
                    box = box_in_registered_frame(human, motion, rec.dimensions)
                    if box:
                        found = run_wistar(wistar, registered, box, rec.dimensions, motion)
                elif method=="F":
                    if sample and sample.get("reason") not in {"camera_shift", "animal_removed", "researcher_intervention",
                                                               "researcher_intervention_pending"}:
                        with torch.inference_mode():
                            box = detector_crop(detector,registered,config)
                    if box:
                        found = run_wistar(wistar, registered, box, rec.dimensions, motion)
                timings.append(dict(method=method, video_id=rec_id, frame_index=index, crop_available=box is not None,
                                    wall_seconds=perf_counter()-clock, cpu_seconds=process_time()-cpu))
                for name in POINTS:
                    ref = truth.get(name, {})
                    x,y,score,accepted = found.get(name,(None,None,None,False))
                    visible = ref.get("visibility") == "visible"
                    predictions.append(dict(method=method, filename=source.name, video_id=rec_id, frame_index=index,
                        timestamp_sec=targets[index], landmark=name, supported_landmark=(method!="A" or name in ENDPOINTS)
                        and (method not in {"D","E","F"} or name in wistar_lab.POINTS), visibility=ref.get("visibility","missing"),
                        x=x,y=y,score=score,accepted=bool(accepted), reference_x=ref.get("xPx"), reference_y=ref.get("yPx"),
                        normalization_px=scale,error_px=math.dist((x,y),(ref["xPx"],ref["yPx"])) if visible and accepted else None))
        print(f"Verified native timing and scored {source.name}", flush=True)
    groups = defaultdict(list)
    angles = defaultdict(list)
    for row in predictions:
        for group in ("pooled", row["filename"]):
            groups[row["method"],group,row["landmark"]].append(row)
            angles[row["method"],group].append(row)
    performance = defaultdict(list)
    for row in timings:
        for group in ("pooled", row["video_id"]):
            performance[row["method"],group].append(row)
    output = args.output
    output.mkdir(parents=True,exist_ok=False)
    for name, keep in (("geometry_predictions.csv", lambda row: row["method"] == "A"),
                       ("raw_neural_predictions.csv", lambda row: row["method"] != "A")):
        selected = [row for row in predictions if keep(row)]
        if selected:
            write_csv(output/name, tuple(selected[0]), selected)
    write_csv(output/"cpu_timing.csv", tuple(timings[0]), timings)
    write_json(output/"report.json", dict(dataset=manifest["dataset"], scope="development_single_observer",
        intakeManifestSha256=sha256(args.dataset/"dataset_manifest.json"), benchmarkCodeSha256=sha256(Path(__file__)),
        verifiedBoxesSha256=sha256(args.boxes) if args.boxes else None, runs=run_refs,
        wistarCropSpace="same arena-registered input for OpenCV and human boxes when camera registration exists",
        methods={key: METHODS[key] for key in sorted(requested)}, missingMethods=sorted(set(METHODS)-requested),
        normalization="per-frame visible human head_midpoint to tail_base distance, primary observer",
        perAnimal="pending confirmed animal IDs", geometryTiming="saved display extraction only",
        cpuTiming="per-frame model/crop process time and wall time; excludes decode and model initialization",
        comparisonsPolicy="equal count on the same observable landmarks, ranked by native score among accepted rows",
        hrnet=hrnet[3] if hrnet else None, wistar=dict(sha256=wistar.digest, runtime=wistar.ort.__version__) if wistar else None,
        detectorSha256=detector[2] if detector else None, threads=args.threads,
        performance=[dict(method=method, group=group, frames=len(rows), crop_frames=sum(r["crop_available"] for r in rows),
                          cpu_seconds=sum(r["cpu_seconds"] for r in rows), wall_seconds=sum(r["wall_seconds"] for r in rows))
                     for (method,group),rows in performance.items()],
        localization=[dict(method=method, group=group, landmark=name, supported=rows[0]["supported_landmark"],
                           **accuracy(rows)) for (method,group,name),rows in groups.items()],
        orientation=[dict(method=method, group=group, **orientation(rows)) for (method,group),rows in angles.items()],
        comparisons=comparisons(predictions)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset", "ffmpeg", "hrnet", "wistar", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--boxes", type=Path)
    parser.add_argument("--tracking-run", action="append", required=True)
    parser.add_argument("--methods", nargs="+", choices=tuple(METHODS), default=list("ABD"))
    parser.add_argument("--threads", type=int, default=4)
    run(parser.parse_args())


if __name__ == "__main__":
    main()

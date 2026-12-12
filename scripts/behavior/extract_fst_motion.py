"""Generate experimental FST motion rows paired to unmodified local presence results."""

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
from time import perf_counter, process_time

from benchmark_ram_transfer import SOURCE, cv, sha
from fst_temporal_features import CylinderMotion, FLOW, POINTS, VERSION
from oft_resnet50_d import Runtime as Pose, decode, native_crop
from opencv_engine import read_frames, timestamps, write_json


def peak_rss():
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("size", wintypes.DWORD), ("page_fault_count", wintypes.DWORD)] + [
                (field, ctypes.c_size_t) for field in ("peak_working_set", "working_set", "peak_paged", "paged",
                                                     "peak_non_paged", "non_paged", "pagefile", "peak_pagefile")]

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetCurrentProcess.restype = wintypes.HANDLE
        kernel.K32GetProcessMemoryInfo.argtypes = (wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD)
        result = Counters(size=ctypes.sizeof(Counters))
        if not kernel.K32GetProcessMemoryInfo(kernel.GetCurrentProcess(), ctypes.byref(result), result.size):
            raise ctypes.WinError(ctypes.get_last_error())
        return result.peak_working_set
    import resource
    result = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    return result if sys.platform == "darwin" else result * 1024


def optional_pose(image, per_tank, model, sx, sy):
    """Return raw decoded points and points admitted to the experimental feature stream."""
    crops = {}
    for name, row in per_tank.items():
        if row["presence"] == "IN_TANK" and (box := row["bbox"]) is not None:
            x, y, w, h = (box[key] for key in ("x", "y", "width", "height"))
            crops[name] = native_crop(image, dict(x=x*sx, y=y*sy, width=w*sx, height=h*sy))
    if not crops:
        return {}
    batches = model.infer([crop[0] for crop in crops.values()])
    result = {}
    for (name, (_, offset, scale)), values in zip(crops.items(), batches, strict=True):
        raw = decode(values, offset, scale, *image.shape[1::-1])
        x, y, w, h = (per_tank[name]["bbox"][key] for key in ("x", "y", "width", "height"))
        useful = {}
        for point_name in POINTS:
            item = raw[point_name]
            if item["point"] is not None and item["score"] >= .75:
                u, v = item["point"]["x"]/sx, item["point"]["y"]/sy
                if x <= u <= x+w and y <= v <= y+h:
                    useful[point_name] = (u, v)
        result[name] = raw, useful
    return result


def run(args):
    video_sha = sha(args.video)
    baseline = json.loads(args.baseline.read_text(encoding="utf-8"))
    metadata = baseline["video"]
    if metadata["sha256"] != video_sha or baseline["engineId"] != "opencv-fst-presence-3":
        raise ValueError("Source video and baseline SHA-256 or engine differ")
    if not 1 <= args.feature_hz <= 30:
        raise ValueError("Motion sampling frequency must be between 1 and 30 Hz")
    raw_width, raw_height = metadata["width"], metadata["height"]
    scale = min(1., 1280/raw_width, 720/raw_height)
    size = round(raw_width*scale), round(raw_height*scale)
    sx, sy = size[0]/raw_width, size[1]/raw_height
    max_gap = 2.5/args.feature_hz
    tanks, rects = {}, {}
    for tank in baseline["tanks"]:
        name, roi = tank["animalId"], tank["roiPx"]
        x, y, w, h = (roi[field] for field in ("x", "y", "width", "height"))
        if name in tanks or not (0 <= x < x+w <= raw_width and 0 <= y < y+h <= raw_height):
            raise ValueError("Invalid or duplicate cylinder calibration")
        rects[name] = round(x*sx), round(y*sy), round((x+w)*sx), round((y+h)*sy)
        roi_scale = min(144/w, 224/h)
        tanks[name] = CylinderMotion(roi, (max(16, round(w*roi_scale)), max(16, round(h*roi_scale))), max_gap)
    rows = iter(baseline["frames"])
    expected = len(tanks)
    if not expected:
        raise ValueError("No calibrated cylinders")
    cv.setNumThreads(2)
    pose = Pose(args.pose_directory, threads=1) if args.pose_directory else None
    outputs = Counter()
    args.output.mkdir(parents=True, exist_ok=True)
    pending = args.output/"features.pending.jsonl"
    frames = read_frames(str(args.video), args.ffmpeg, raw_width, raw_height, output_size=size)
    clock = timestamps(str(args.video), args.ffprobe)
    started, cpu_start = perf_counter(), process_time()
    tick = 0
    try:
        with pending.open("w", encoding="utf-8") as stream:
            for index, (image, timestamp) in enumerate(zip(frames, clock, strict=True)):
                per_tank = {}
                for _ in range(expected):
                    row = next(rows, None)
                    if (row is None or row["frame"] != index or abs(row["timestampSec"]-timestamp) > .000001
                            or row["animalId"] not in tanks or row["animalId"] in per_tank):
                        raise ValueError(f"FST presence baseline differs from source frame or PTS at {index}")
                    per_tank[row["animalId"]] = row
                outputs["decodedFrames"] += 1
                if timestamp + .000001 < tick/args.feature_hz:
                    # Do not let skipped non-present rows create motion across absence or uncertainty.
                    for name, row in per_tank.items():
                        if row["presence"] != "IN_TANK" or row["bbox"] is None:
                            tanks[name].previous = None
                    continue
                tick = int((timestamp+.000001)*args.feature_hz)+1
                anatomy = optional_pose(image, per_tank, pose, sx, sy) if pose is not None else {}
                for name, row in per_tank.items():
                    x1, y1, x2, y2 = rects[name]
                    raw_anatomy, anatomy_points = anatomy.get(name, (None, None))
                    features = tanks[name].observation(timestamp, image[y1:y2, x1:x2], row["presence"], row["bbox"], row["contour"], anatomy_points)
                    outputs["sampledCylinderRows"] += 1
                    outputs["temporalCylinderRows"] += int(features is not None and features["temporal"] is not None)
                    output = dict(frame=index, timestampSec=timestamp, animalId=name, presence=row["presence"], features=features)
                    if raw_anatomy is not None:
                        output["rawNeuralPose"] = {"coordinateSpace": "resized_frame_px", "points": raw_anatomy}
                        outputs["neuralAnatomyRows"] += int(bool(anatomy_points))
                    stream.write(json.dumps(output, allow_nan=False, separators=(",", ":"))+"\n")
    finally:
        frames.close()
        clock.close()
    if next(rows, None) is not None or outputs["decodedFrames"] != metadata["frameCount"]:
        raise ValueError("Incomplete source or presence baseline")
    elapsed, cpu = perf_counter()-started, process_time()-cpu_start
    target = args.output/"features.jsonl"
    pending.replace(target)
    report = dict(schema=VERSION, experimental=True, sourceSha256=video_sha, baselineSha256=sha(args.baseline),
                  featureCodeSha256=sha(SOURCE/"fst_temporal_features.py"), featuresSha256=sha(target),
                  extractorCodeSha256=sha(Path(__file__)), processingSize=size,
                  poseSha256=pose.digest if pose else None, anatomyPolicy="body_box_score_075" if pose else None,
                  tanks=baseline["tanks"], canvasByTank={name: tank.canvas for name, tank in tanks.items()},
                  flow=FLOW, featureHz=args.feature_hz, maxGapSec=max_gap, baselineEngine=baseline["engineId"],
                  openCvVersion=cv.__version__, counts=dict(outputs), elapsedSec=elapsed, pythonCpuSec=cpu,
                  decodedFps=outputs["decodedFrames"]/elapsed, pythonPeakRssBytes=peak_rss())
    write_json(args.output/"report.json", report)
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("video", "baseline", "output"):
        parser.add_argument("--"+name, type=Path, required=True)
    parser.add_argument("--ffmpeg", required=True)
    parser.add_argument("--ffprobe", required=True)
    parser.add_argument("--feature-hz", default=10., type=float)
    parser.add_argument("--pose-directory", type=Path, help="Experimental frozen pose ablation using presence-verified body boxes")
    run(parser.parse_args())

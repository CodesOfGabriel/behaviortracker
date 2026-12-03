"""Run the shipped Wistar Lab ONNX baseline on a frozen Open Field partition."""

import argparse
from pathlib import Path
from time import perf_counter

import cv2 as cv

from compare_oft_anatomy import POINTS
from evaluate_oft_pose import write_csv
from hybrid.pose_refinement import point_usable
from oft_dataset_registry import sha256, write_json
from oft_pose_cohort import load_cohort, load_tracking, read_json, tracking_directories
from wistar_lab import GATE, Runtime, decode, extract, search


def predict_recording(dataset_path, recording, frames, runtime, threshold):
    observed = {row["frameIndex"]: row for row in frames}
    predictions, elapsed = {}, 0.
    batch_size = runtime.plan.batch
    for start in range(0, len(frames), batch_size):
        window = frames[start:start+batch_size]
        patches, searches = [], []
        for row in window:
            image_path = dataset_path.parent/row["image"]
            if sha256(image_path) != row["imageSha256"]:
                raise ValueError("O PNG diverge do manifesto")
            image = cv.imread(str(image_path), cv.IMREAD_COLOR)
            if image is None or image.shape[1::-1] != recording.dimensions:
                raise ValueError("Imagem sem o tamanho nativo esperado")
            crop = search(dict(zip(("x", "y", "width", "height"), row["cropBox"])))
            searches.append(crop)
            patches.append(extract(image, crop))
        started = perf_counter()
        values = runtime.infer(patches)
        elapsed += perf_counter()-started
        for row, result, crop in zip(window, values, searches, strict=True):
            predictions[row["frameIndex"]] = decode(result, crop, *recording.dimensions)

    candidates, crops = [], []
    for row in recording.frames:
        index = row["frameIndex"]
        info = dict(frame_index=index, timestamp_sec=row["timestampSec"])
        box = observed[index]["cropBox"] if index in observed else [None]*4
        crops.append(dict(info, **dict(zip(("input_x", "input_y", "input_w", "input_h"), box))))
        body = dict(zip(("x", "y", "w", "h"), box), observed=True)
        for point in POINTS:
            result = predictions.get(index, {}).get(point)
            raw = result["raw"] if result else None
            found = (raw["x"], raw["y"], result["score"]) if raw else (None, None, None)
            eligible = bool(raw and point_usable(found, body, *recording.dimensions, threshold))
            candidates.append(dict(info, keypoint=point, x_px=found[0], y_px=found[1], score=found[2], accepted=eligible))
    return candidates, crops, elapsed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset", "catalog", "splits", "model-dir", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--partition", choices=("validation", "test"), required=True)
    parser.add_argument("--tracking-run", action="append", required=True, metavar="VIDEO_ID=DIRECTORY")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--threshold", type=float, default=GATE)
    args = parser.parse_args()
    if args.threads < 1 or not 0 <= args.threshold <= 1:
        parser.error("Número de threads ou limiar inválido")
    if args.output.exists():
        raise FileExistsError(args.output)
    shipped = read_json(Path(__file__).resolve().parents[2]/"models/wistar_lab_v1/manifest.json")
    if read_json(args.model_dir/"manifest.json") != shipped:
        raise ValueError("O manifesto não corresponde ao Wistar Lab fornecido no aplicativo")
    recordings, splits_hash = load_cohort(args.dataset, args.catalog, args.splits, args.partition)
    runs = tracking_directories(args.tracking_run, recordings)
    runtime = Runtime(args.model_dir, threads=args.threads)
    dataset_hash = sha256(args.dataset)
    reports = []
    for rec in recordings:
        frames, coverage = load_tracking(rec, runs[rec.video_id])
        candidates, crops, elapsed = predict_recording(args.dataset, rec, frames, runtime, args.threshold)
        directory = args.output/rec.video_id
        directory.mkdir(parents=True)
        write_csv(directory/"candidates.csv", candidates, list(candidates[0]))
        write_csv(directory/"crops.csv", crops, list(crops[0]))
        report = dict(**coverage, model=shipped["modelId"], modelVersion=shipped["modelVersion"],
                      modelSha256=runtime.digest, preprocessing=shipped["preprocessing"],
                      onnxruntime=runtime.ort.__version__, device=runtime.plan.provider, threads=args.threads,
                      batchSize=runtime.plan.batch, confidenceThreshold=args.threshold,
                      dimensions=rec.dimensions, forwardSeconds=elapsed, manifestSha256=dataset_hash,
                      splitsSha256=splits_hash, partition=args.partition)
        write_json(directory/"report.json", report)
        reports.append(report)
    write_json(args.output/"report.json", dict(recordings=reports))


if __name__ == "__main__":
    main()

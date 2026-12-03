"""Run a parity-checked ONNX pose bundle on a frozen Open Field partition."""

import argparse
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import numpy as np

from export_oft_pose_onnx import preprocessing_contract, tensor_batches, wait_for_ort
from build_oft_pose_dataset import ANATOMY_SCHEMA
from evaluate_oft_pose import write_csv
from hybrid.pose_refinement import point_usable
from model_delivery import verified
from oft_anatomy_lab import Dataset, NativeCrop, POINTS
from oft_dataset_registry import sha256, write_json
from oft_pose_cohort import load_cohort, load_tracking, read_json, tracking_directories


def load_bundle(directory, splits_path, splits_sha):
    parity = read_json(directory/"parity.json")
    frozen = read_json(splits_path)["videos"]
    train = {video for video, partition in frozen.items() if partition == "train"}
    training = set(parity.get("trainingVideoIds") or [])
    if (parity.get("schemaVersion") != 1 or parity.get("status") != "experimental_parity_verified"
            or parity.get("anatomySchema") != ANATOMY_SCHEMA or parity.get("landmarks") != list(POINTS)
            or parity.get("architecture") not in {"cnn5", "hrnet"} or parity.get("partition") != "validation"
            or parity.get("modelInput") != "float32_nchw_native_dlc_crop"
            or parity.get("modelOutput") != "batch_landmark_x_y_score_in_crop_pixels"
            or parity.get("splitsSha256") != splits_sha or not training or not training <= train):
        raise ValueError("Pacote ONNX fora do contrato ou das partições congeladas")
    if (not 0 <= parity["threshold"] <= 1 or parity["threads"] < 1 or parity["batchSize"] < 2
            or parity["provider"] != "CPUExecutionProvider" or parity["thresholdDecisionChanges"]
            or parity["spatialAcceptanceChanges"]):
        raise ValueError("Configuração de execução ONNX diferente do contrato de paridade")
    if parity.get("preprocessingRuntime") != preprocessing_contract():
        raise ValueError("Pré-processamento atual difere da versão usada na paridade")
    for name in ("pose-config.yaml", "pose.onnx"):
        file = parity["files"][name]
        if not verified(directory/name, file["sizeBytes"], file["sha256"]):
            raise ValueError(f"Arquivo modificado ou indisponível no pacote ONNX: {name}")
    return parity


def prediction_rows(rec, frames, predicted, threshold):
    observed = {row["frameIndex"]: row["cropBox"] for row in frames}
    candidates, crops = [], []
    for row in rec.frames:
        index = row["frameIndex"]
        info = dict(frame_index=index, timestamp_sec=row["timestampSec"])
        box = observed.get(index, [None]*4)
        crops.append(dict(info, **dict(zip(("input_x", "input_y", "input_w", "input_h"), box))))
        body = dict(zip(("x", "y", "w", "h"), box), observed=True)
        values = predicted.get(index, [(None, None, None)]*len(POINTS))
        for point, (x, y, score) in zip(POINTS, values, strict=True):
            accepted = x is not None and point_usable((x, y, score), body, *rec.dimensions, threshold)
            candidates.append(dict(info, keypoint=point, x_px=x, y_px=y, score=score, accepted=bool(accepted)))
    return candidates, crops


def predict(args):
    if args.output.exists():
        raise FileExistsError(args.output)
    if args.partition not in {"validation", "test"}:
        raise ValueError("Escolha validação ou teste congelado")
    from deeplabcut.pose_estimation_pytorch.config import PoseConfig

    recordings, splits_sha = load_cohort(args.dataset, args.catalog, args.splits, args.partition)
    dataset_sha = sha256(args.dataset)
    parity = load_bundle(args.bundle, args.splits, splits_sha)
    if args.partition == "validation" and parity["datasetSha256"] != dataset_sha:
        raise ValueError("A validação precisa usar o dataset da verificação de paridade")
    parity_crops = {row["videoId"]: row["trackingSamplesSha256"] for row in parity["validation"]}
    crop = NativeCrop(PoseConfig.from_any(str(args.bundle/"pose-config.yaml")))
    tracking = tracking_directories(args.tracking_run, recordings)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="oft-pose-onnx-predict-", dir=args.output.parent) as temporary:
        work = Path(temporary)
        prepared, total = [], 0
        for rec in recordings:
            frames, info = load_tracking(rec, tracking[rec.video_id])
            if args.partition == "validation" and info["trackingSamplesSha256"] != parity_crops.get(rec.video_id):
                raise ValueError(f"Os recortes de validação diferem da verificação de paridade: {rec.video_id}")
            dataset = Dataset(args.dataset, dict(dimensions=rec.dimensions), crop, frames, {})
            batches = []
            for rows, images, offsets, scales in tensor_batches(dataset, parity["batchSize"]):
                np.save(work/f"input-{total:05d}.npy", images.numpy(), allow_pickle=False)
                batches.append((total, rows, offsets, scales))
                total += 1
            prepared.append((rec, frames, info, batches))

        runtime = wait_for_ort(args.runtime_python, work, args.bundle/"pose.onnx", parity["onnxruntime"], parity["threads"])
        elapsed = runtime["forwardSecondsByBatch"]
        if runtime["batches"] != total or len(elapsed) != total or runtime["provider"] != parity["provider"]:
            raise ValueError("Execução ONNX diverge dos lotes ou do provedor verificado")
        out = work/"predictions"
        reports = []
        for rec, frames, info, batches in prepared:
            predictions, forward = {}, 0.
            for index, rows, offsets, scales in batches:
                data = np.load(work/f"output-{index:05d}.npy", allow_pickle=False)
                if (data.shape != (len(rows), len(POINTS), 3) or not np.isfinite(data).all()
                        or np.any((data[:, :, 2] < 0) | (data[:, :, 2] > 1))):
                    raise ValueError(f"Formato ou valores de pose ONNX inválidos: {rec.video_id}")
                xy = data[:, :, :2]*scales[:, None, :] + offsets[:, None, :]
                for row, coords, scores in zip(rows, xy, data[:, :, 2], strict=True):
                    predictions[row["frameIndex"]] = [(float(x), float(y), float(score))
                        for (x, y), score in zip(coords, scores, strict=True)]
                forward += elapsed[index]
            candidates, crops = prediction_rows(rec, frames, predictions, parity["threshold"])
            directory = out/rec.video_id
            directory.mkdir(parents=True)
            write_csv(directory/"candidates.csv", candidates, list(candidates[0]))
            write_csv(directory/"crops.csv", crops, list(crops[0]))
            report = dict(**info, model=f"{parity['architecture']}-onnx", modelSha256=parity["files"]["pose.onnx"]["sha256"],
                          configSha256=parity["files"]["pose-config.yaml"]["sha256"], preprocessing=parity["modelInput"],
                          dimensions=rec.dimensions, onnxruntime=runtime["onnxruntime"], device=parity["provider"],
                          batchSize=parity["batchSize"], threads=parity["threads"], forwardSeconds=forward,
                          confidenceThreshold=parity["threshold"], manifestSha256=dataset_sha,
                          splitsSha256=splits_sha, partition=args.partition)
            reports.append(report)
            write_json(directory/"report.json", report)
        summary = dict(recordings=reports, checkpointSha256=parity["checkpointSha256"],
                       checkpointTrainingVideoIds=parity["trainingVideoIds"],
                       initializationSha256=parity.get("initializationSha256"), preprocessingRuntime=parity["preprocessingRuntime"],
                       configSha256=parity["files"]["pose-config.yaml"]["sha256"], paritySha256=sha256(args.bundle/"parity.json"),
                       runtimePeakResidentBytes=runtime["peakResidentBytes"], modelBytes=parity["files"]["pose.onnx"]["sizeBytes"])
        write_json(out/"report.json", summary)
        out.rename(args.output)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset", "catalog", "splits", "bundle", "output"):
        parser.add_argument(f"--{name}", required=True, type=Path)
    parser.add_argument("--partition", choices=("validation", "test"), required=True)
    parser.add_argument("--tracking-run", action="append", required=True, metavar="VIDEO_ID=DIRETORIO")
    parser.add_argument("--runtime-python", type=Path, default=Path(sys.executable))
    predict(parser.parse_args())


if __name__ == "__main__":
    main()

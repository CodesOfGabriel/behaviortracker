"""Export an experimental OFT pose checkpoint after parity on validation crops."""

import argparse
from dataclasses import dataclass
from importlib.metadata import version
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

import cv2 as cv
import numpy as np
import torch

from build_oft_pose_dataset import ANATOMY_SCHEMA
import oft_anatomy_lab as lab
from oft_anatomy_lab import Dataset, NativeCrop, POINTS, build_model, predict
from oft_dataset_registry import sha256, write_json
from oft_pose_cohort import load_cohort, load_tracking, read_json, tracking_directories
from hybrid.pose_refinement import point_usable
from wistar_hardware import POSITION_TOLERANCE, SCORE_TOLERANCE


OPSET = 17


def preprocessing_contract():
    return dict(torch=str(torch.__version__), deeplabcut=version("deeplabcut"), numpy=np.__version__,
                opencv=cv.__version__, cropCodeSha256=sha256(Path(lab.__file__)))


def tensor_batches(dataset, batch_size, first_size=None):
    start = 0
    while start < len(dataset):
        stop = min(start+(first_size if start == 0 and first_size else batch_size), len(dataset))
        items = [dataset[index] for index in range(start, stop)]
        images = torch.stack([item[0] for item in items]).float()
        yield dataset.frames[start:stop], images, np.stack([item[5] for item in items]), np.stack([item[6] for item in items])
        start = stop


class PoseGraph(torch.nn.Module):
    def __init__(self, architecture, model, columns):
        super().__init__()
        self.architecture, self.model, self.columns = architecture, model, columns

    def forward(self, images):
        poses, _, _ = predict(self.architecture, self.model, self.columns, images, None, None)
        return poses


@dataclass
class ProbeBatch:
    rows: list
    dimensions: tuple
    offsets: np.ndarray
    scales: np.ndarray
    expected: np.ndarray


def measure_parity(batch, actual, threshold):
    expected = batch.expected
    if actual.shape != expected.shape or not np.isfinite(actual).all() or not np.isfinite(expected).all():
        raise ValueError("Formato ou valores de saída inválidos na comparação ONNX")
    score_delta = float(np.max(np.abs(actual[:, :, 2]-expected[:, :, 2])))
    threshold_changes = int(np.count_nonzero((actual[:, :, 2] >= threshold) != (expected[:, :, 2] >= threshold)))
    scale, offset = batch.scales[:, None, :], batch.offsets[:, None, :]
    expected_xy = expected[:, :, :2]*scale + offset
    actual_xy = actual[:, :, :2]*scale + offset
    position_delta = float(np.max(np.abs(expected_xy-actual_xy)))
    accepted_changes = 0
    for index, row in enumerate(batch.rows):
        box = dict(zip(("x", "y", "w", "h"), row["cropBox"]), observed=True)
        for a, e, a_score, e_score in zip(actual_xy[index], expected_xy[index], actual[index, :, 2], expected[index, :, 2]):
            accepted_changes += point_usable((*a, a_score), box, *batch.dimensions, threshold) != point_usable(
                (*e, e_score), box, *batch.dimensions, threshold)
    return dict(maxOriginalCoordinateDeltaPx=position_delta, maxScoreDelta=score_delta,
                thresholdDecisionChanges=threshold_changes, spatialAcceptanceChanges=int(accepted_changes))


def wait_for_ort(runtime, work, graph, runtime_version, threads):
    runner = Path(__file__).with_name("oft_onnx_runtime_probe.py")
    result = subprocess.run([str(runtime), "-I", str(runner), str(graph), str(work), runtime_version, str(threads)],
                            capture_output=True, text=True, encoding="utf-8", errors="replace")
    if result.returncode:
        raise ValueError("Falha no ONNX Runtime do aplicativo: " + result.stderr.strip()[-1800:])
    return json.loads(result.stdout)


def load_checkpoint(args, splits_sha):
    from deeplabcut.pose_estimation_pytorch.config import PoseConfig

    checkpoint = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
    provenance = checkpoint["provenance"]
    train_ids = set(provenance.get("trainingVideoIds") or [])
    frozen = read_json(args.splits)["videos"]
    allowed = {video for video, partition in frozen.items() if partition == "train"}
    if provenance.get("splitsSha256") != splits_sha or not train_ids or not train_ids <= allowed:
        raise ValueError("O checkpoint precisa ter sido ajustado apenas em gravações de treino da divisão congelada")
    config_sha = sha256(args.config)
    initial_sha = sha256(args.initial) if args.initial else None
    if provenance.get("configSha256") != config_sha or provenance.get("initializationSha256") != initial_sha:
        raise ValueError("Configuração ou pesos de inicialização diferentes dos usados para treinar o checkpoint")
    architecture = provenance["architecture"]
    if architecture not in {"cnn5", "hrnet"}:
        raise ValueError("O contrato ONNX suporta somente os dois candidatos de cinco pontos")
    config = PoseConfig.from_any(str(args.config))
    model, columns = build_model(architecture, config, args.initial)
    model.load_state_dict(checkpoint["model"], strict=True)
    return PoseGraph(architecture, model, columns).eval(), NativeCrop(config), sorted(train_ids)


def prepare_batches(work, datasets, graph, batch_size):
    batches, duration = [], 0.
    graph_path = work/"pose.onnx"
    for dataset in datasets:
        for rows, images, offsets, scales in tensor_batches(dataset, batch_size, first_size=None if batches else 1):
            if not batches:
                torch.onnx.export(graph, (images,), str(graph_path), input_names=["images"], output_names=["pose"],
                                  dynamic_axes={"images": {0: "batch"}, "pose": {0: "batch"}},
                                  opset_version=OPSET, dynamo=False)
            started = perf_counter()
            with torch.inference_mode():
                expected = graph(images).numpy()
            duration += perf_counter()-started
            np.save(work/f"input-{len(batches):05d}.npy", images.numpy(), allow_pickle=False)
            batches.append(ProbeBatch(rows, tuple(dataset.manifest["dimensions"]), offsets, scales, expected))
    return graph_path, batches, duration


def export(args):
    if args.output.exists():
        raise FileExistsError(args.output)
    if args.threads < 1 or args.batch_size < 2 or not 0 <= args.threshold <= 1:
        raise ValueError("Informe limiar válido, pelo menos um thread e lote de pelo menos dois quadros")
    recordings, splits_sha = load_cohort(args.dataset, args.catalog, args.splits, "validation")
    directories = tracking_directories(args.tracking_run, recordings)
    torch.set_num_threads(args.threads)
    graph, crop, train_ids = load_checkpoint(args, splits_sha)
    datasets, coverage = [], []
    for rec in recordings:
        frames, info = load_tracking(rec, directories[rec.video_id])
        datasets.append(Dataset(args.dataset, dict(dimensions=rec.dimensions), crop, frames, {}))
        coverage.append(info)
    observed_lengths = [len(dataset) for dataset in datasets if len(dataset)]
    if not observed_lengths or max([observed_lengths[0]-1, *observed_lengths[1:]]) < 2:
        raise ValueError("A paridade precisa de recortes suficientes para testar lotes unitário e múltiplo")

    repo = Path(__file__).resolve().parents[2]
    runtime_version = read_json(repo/"models/wistar_lab_v1/manifest.json")["runtimeVersion"]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="oft-onnx-", dir=args.output.parent) as temporary:
        work = Path(temporary)
        graph_path, batches, native_time = prepare_batches(work, datasets, graph, args.batch_size)
        native_batches = sorted({len(batch.rows) for batch in batches})
        if len(native_batches) < 2:
            raise ValueError("Os recortes não permitem testar os dois tamanhos de lote do contrato")
        runtime = wait_for_ort(args.runtime_python, work, graph_path, runtime_version, args.threads)
        if runtime["batches"] != len(batches):
            raise ValueError("Os runtimes receberam números diferentes de lotes")
        metrics = [measure_parity(batch, np.load(work/f"output-{i:05d}.npy", allow_pickle=False), args.threshold)
                   for i, batch in enumerate(batches)]
        summary = dict(maxOriginalCoordinateDeltaPx=max(item["maxOriginalCoordinateDeltaPx"] for item in metrics),
                       maxScoreDelta=max(item["maxScoreDelta"] for item in metrics),
                       thresholdDecisionChanges=sum(item["thresholdDecisionChanges"] for item in metrics),
                       spatialAcceptanceChanges=sum(item["spatialAcceptanceChanges"] for item in metrics))
        if (summary["maxOriginalCoordinateDeltaPx"] > POSITION_TOLERANCE or summary["maxScoreDelta"] > SCORE_TOLERANCE
                or summary["thresholdDecisionChanges"] or summary["spatialAcceptanceChanges"]):
            raise ValueError(f"Paridade ONNX reprovada: {summary}")
        bundle = work/"bundle"
        bundle.mkdir()
        model = bundle/"pose.onnx"
        shutil.move(graph_path, model)
        shutil.copyfile(args.config, bundle/"pose-config.yaml")
        files = {path.name: dict(sha256=sha256(path), sizeBytes=path.stat().st_size) for path in bundle.iterdir()}
        write_json(bundle/"parity.json", dict(schemaVersion=1, status="experimental_parity_verified", architecture=graph.architecture,
            anatomySchema=ANATOMY_SCHEMA, landmarks=list(POINTS), opset=OPSET, files=files, partition="validation",
            modelInput="float32_nchw_native_dlc_crop", modelOutput="batch_landmark_x_y_score_in_crop_pixels",
            datasetSha256=sha256(args.dataset), splitsSha256=splits_sha, checkpointSha256=sha256(args.checkpoint),
            trainingVideoIds=train_ids, validation=coverage, threshold=args.threshold, batches=native_batches,
            frames=sum(len(batch.rows) for batch in batches), threads=args.threads, torch=str(torch.__version__),
            batchSize=args.batch_size, preprocessingRuntime=preprocessing_contract(),
            initializationSha256=sha256(args.initial) if args.initial else None,
            onnxruntime=runtime["onnxruntime"], provider=runtime["provider"], nativeForwardSeconds=native_time,
            onnxForwardSeconds=runtime["forwardSeconds"], onnxPeakResidentBytes=runtime["peakResidentBytes"],
            maximumAllowedOriginalCoordinateDeltaPx=POSITION_TOLERANCE,
            maximumAllowedScoreDelta=SCORE_TOLERANCE, **summary))
        bundle.rename(args.output)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("dataset", "catalog", "splits", "checkpoint", "config", "output", "initial"):
        parser.add_argument(f"--{option}", type=Path, required=option != "initial")
    parser.add_argument("--tracking-run", metavar="VIDEO_ID=DIRETORIO", action="append", required=True)
    parser.add_argument("--runtime-python", type=Path, default=Path(sys.executable))
    parser.add_argument("--threshold", type=float, required=True)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--batch-size", type=int, default=4)
    print(json.dumps(export(parser.parse_args()), ensure_ascii=False))


if __name__ == "__main__":
    main()

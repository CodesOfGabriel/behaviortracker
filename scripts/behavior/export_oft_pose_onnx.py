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
    def __init__(self, architecture, model, columns, *, decoder=None):
        super().__init__()
        self.architecture, self.model, self.columns = architecture, model, columns
        self.decoder = decoder or architecture

    def forward(self, images):
        poses, _, _ = predict(self.decoder, self.model, self.columns, images, None, None)
        return poses


@dataclass
class ProbeBatch:
    rows: list
    dimensions: tuple
    offsets: np.ndarray
    scales: np.ndarray
    expected: np.ndarray


def measure_parity(batch, actual, threshold, *, image_bounds_only=False):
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
    accepted_position_delta = 0.
    rejected_raw_position_differences = 0
    for index, row in enumerate(batch.rows):
        box = dict(zip(("x", "y", "w", "h"), row["cropBox"]), observed=True)
        if image_bounds_only:
            width,height = batch.dimensions
            def accepted(xy, score):
                return score >= threshold and 0 <= xy[0] < width and 0 <= xy[1] < height
        else:
            def accepted(xy, score):
                return point_usable((*xy,score),box,*batch.dimensions,threshold)
        for a, e, a_score, e_score in zip(actual_xy[index], expected_xy[index], actual[index, :, 2], expected[index, :, 2]):
            a_accepted, e_accepted = accepted(a,a_score), accepted(e,e_score)
            accepted_changes += a_accepted != e_accepted
            delta = float(np.max(np.abs(a-e)))
            if a_accepted and e_accepted:
                accepted_position_delta = max(accepted_position_delta, delta)
            elif not a_accepted and not e_accepted and delta > POSITION_TOLERANCE:
                rejected_raw_position_differences += 1
    return dict(maxOriginalCoordinateDeltaPx=position_delta, maxScoreDelta=score_delta,
                maxAcceptedOriginalCoordinateDeltaPx=accepted_position_delta,
                rejectedRawCoordinateDifferences=rejected_raw_position_differences,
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


def certify_batches(work, graph_path, batches, runtime_python, runtime_version, threads, threshold,
                    *, image_bounds_only=False):
    native_batches = sorted({len(batch.rows) for batch in batches})
    if len(native_batches) < 2:
        raise ValueError("Os recortes não permitem testar os dois tamanhos de lote do contrato")
    runtime = wait_for_ort(runtime_python, work, graph_path, runtime_version, threads)
    if runtime["batches"] != len(batches):
        raise ValueError("Os runtimes receberam números diferentes de lotes")
    metrics = [measure_parity(batch, np.load(work/f"output-{i:05d}.npy", allow_pickle=False), threshold,
                              image_bounds_only=image_bounds_only) for i,batch in enumerate(batches)]
    summary = dict(maxOriginalCoordinateDeltaPx=max(item["maxOriginalCoordinateDeltaPx"] for item in metrics),
                   maxAcceptedOriginalCoordinateDeltaPx=max(item["maxAcceptedOriginalCoordinateDeltaPx"] for item in metrics),
                   rejectedRawCoordinateDifferences=sum(item["rejectedRawCoordinateDifferences"] for item in metrics),
                   maxScoreDelta=max(item["maxScoreDelta"] for item in metrics),
                   thresholdDecisionChanges=sum(item["thresholdDecisionChanges"] for item in metrics),
                   spatialAcceptanceChanges=sum(item["spatialAcceptanceChanges"] for item in metrics))
    if (summary["maxOriginalCoordinateDeltaPx"] > POSITION_TOLERANCE or summary["maxScoreDelta"] > SCORE_TOLERANCE
            or summary["thresholdDecisionChanges"] or summary["spatialAcceptanceChanges"]):
        raise ValueError(f"Paridade ONNX reprovada: {summary}")
    return native_batches,runtime,summary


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
        native_batches,runtime,summary = certify_batches(work,graph_path,batches,args.runtime_python,runtime_version,
                                                         args.threads,args.threshold)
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


def export_resnet50(args):
    from collections import defaultdict
    from evaluate_oft_resnet50_validation import load_learned_checkpoint
    from oft_resnet50_learning_curve import check_bundle

    if args.threads < 1 or args.batch_size < 2 or args.output.exists():
        raise ValueError("Use a new output, at least one thread and a batch size of two or more")
    bundle_sha = sha256(args.development/"bundle.json")
    bundle = check_bundle(args.development)
    comparison = read_json(args.validation_comparison)
    candidates = {item["method"]:item for item in comparison.get("candidates",[])}
    if (comparison.get("partition") != "validation" or comparison.get("bundleSha256") != bundle_sha
            or set(candidates) != {"resnet50","hrnet","wistar"}):
        raise ValueError("Compare all three models on this validation bundle before selecting an export candidate")
    torch.set_num_threads(args.threads)
    model,crop,provenance = load_learned_checkpoint(args.training_run,bundle_sha)
    if candidates["resnet50"]["model"]["checkpointSha256"] != provenance["checkpointSha256"]:
        raise ValueError("The exported checkpoint must match the evaluated candidate")
    graph = PoseGraph("dlc_resnet50",model,tuple(range(len(POINTS))),decoder="hrnet").eval()
    frames_by_dimensions = defaultdict(list)
    for sample in bundle["samples"]:
        if sample["split"] == "validation" and sample["cropBox"]:
            dims = tuple(sample["dimensions"])
            frames_by_dimensions[dims].append(sample)
    datasets = [Dataset(args.development/"bundle.json",dict(dimensions=dims),crop,samples,{})
                for dims,samples in frames_by_dimensions.items()]
    if not datasets:
        raise ValueError("No reference-linked validation crop is available for parity")
    repo = Path(__file__).resolve().parents[2]
    runtime_version = read_json(repo/"models/wistar_lab_v1/manifest.json")["runtimeVersion"]
    args.output.parent.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory(prefix="oft-resnet50-onnx-",dir=args.output.parent) as temp:
        work = Path(temp)
        graph_path,batches,native_time = prepare_batches(work,datasets,graph,args.batch_size)
        native_batches,runtime,summary = certify_batches(work,graph_path,batches,args.runtime_python,runtime_version,
            args.threads,provenance["threshold"],image_bounds_only=True)
        package = work/"bundle"
        package.mkdir()
        graph_path.rename(package/"pose.onnx")
        shutil.copyfile(args.training_run/"pose-config.yaml",package/"pose-config.yaml")
        files = {path.name:dict(sha256=sha256(path),sizeBytes=path.stat().st_size) for path in package.iterdir()}
        write_json(package/"parity.json",dict(schemaVersion=1,status="experimental_parity_verified",
            architecture="dlc_resnet50",partition="validation",anatomySchema=ANATOMY_SCHEMA,landmarks=list(POINTS),
            modelInput="float32_nchw_native_dlc_crop",modelOutput="batch_landmark_x_y_score_in_crop_pixels",
            checkpointSha256=provenance["checkpointSha256"],initializationSha256=provenance["initializationSha256"],
            validationBundleSha256=bundle_sha,validationComparisonSha256=sha256(args.validation_comparison),
            files=files,opset=OPSET,batches=native_batches,frames=sum(len(batch.rows) for batch in batches),
            threshold=provenance["threshold"],threads=args.threads,batchSize=args.batch_size,
            nativeCpuBackend=("torch_with_mkldnn" if torch.backends.mkldnn.enabled else "torch_without_mkldnn"),
            coordinateParityScope="all_raw_coordinates",
            preprocessingRuntime=preprocessing_contract(),onnxruntime=runtime["onnxruntime"],provider=runtime["provider"],
            nativeForwardSeconds=native_time,onnxForwardSeconds=runtime["forwardSeconds"],
            onnxPeakResidentBytes=runtime["peakResidentBytes"],maximumAllowedOriginalCoordinateDeltaPx=POSITION_TOLERANCE,
            maximumAllowedScoreDelta=SCORE_TOLERANCE,**summary))
        package.rename(args.output)
    return summary


def main():
    if len(sys.argv)>1 and sys.argv[1]=="resnet50":
        parser = argparse.ArgumentParser(description="Check experimental ResNet-50 ONNX parity on its validation bundle")
        for argument in ("development","training-run","validation-comparison","output"):
            parser.add_argument(f"--{argument}",type=Path,required=True)
        parser.add_argument("--runtime-python",type=Path,required=True)
        parser.add_argument("--threads",type=int,default=4)
        parser.add_argument("--batch-size",type=int,default=4)
        print(json.dumps(export_resnet50(parser.parse_args(sys.argv[2:])),ensure_ascii=False))
        return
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

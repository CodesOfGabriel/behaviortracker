"""Compare open-field anatomical candidates on verified, frame-aligned inputs."""

import argparse
import csv
from importlib.metadata import version
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys
from time import perf_counter, process_time

import numpy as np

PYTHON_SOURCE = Path(__file__).resolve().parents[2] / "src-tauri" / "python"
sys.path.insert(0, str(PYTHON_SOURCE))

from local_audit_video import video_point
from oft_layers import digest
from temporal_pose.kalman_smoother import smooth


POINTS = ("nose", "head_midpoint", "neck", "mid_back", "tail_base")
GEOMETRY_POINTS = {"head_midpoint": "head", "tail_base": "tailBase"}
METHODS = ("baseline", "hrnet", "hrnet_temporal")
HARD_GAPS = {"occluded", "camera_shift", "animal_removed", "researcher_intervention",
             "researcher_intervention_pending"}
TERMINATION = {"animal_removed", "researcher_intervention"}
MAX_BRIDGE_SECONDS = .45
MAX_STEP_SECONDS = .25
PTS_TOLERANCE_SECONDS = .001


def frame_clock(video, ffprobe):
    result = subprocess.run([
        ffprobe, "-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(video),
    ], capture_output=True, text=True, check=True)
    times = np.array([float(frame["best_effort_timestamp_time"]) for frame in json.loads(result.stdout)["frames"]])
    if not len(times) or not np.isfinite(times).all() or np.any(np.diff(times) <= 0):
        raise ValueError("Relógio de vídeo ausente ou não crescente")
    return times - times[0]


def load_baseline(path, manifest, video_sha, times):
    metadata = json.loads(manifest.read_text(encoding="utf-8-sig"))
    samples_sha = digest(path)
    expected_samples = metadata.get("samplesSha256") or metadata.get("files", {}).get("samples.jsonl")
    if samples_sha != expected_samples:
        raise ValueError("SHA-256 das amostras diverge do manifesto de rastreamento")
    expected_video = metadata.get("sourceSha256") or metadata.get("identity", {}).get("sourceSha256")
    if expected_video and video_sha != expected_video:
        raise ValueError("O manifesto de rastreamento pertence a outro vídeo")
    with path.open(encoding="utf-8") as stream:
        rows = [json.loads(line) for line in stream]
    if len(rows) != len(times) or metadata.get("frameCount") != len(rows):
        raise ValueError("Vídeo, manifesto e amostras devem cobrir os mesmos quadros")
    for index, (row, timestamp) in enumerate(zip(rows, times)):
        if (row["frameIndex"] != index or not math.isfinite(row["timestampSec"])
                or abs(row["timestampSec"] - timestamp) > PTS_TOLERANCE_SECONDS):
            raise ValueError(f"Índice ou PTS divergente no quadro {index}")
        if "visualization" not in (row.get("oftLayers") or {}):
            raise ValueError("O comparador requer amostras com as camadas de Campo Aberto")
        motion = row.get("arenaToVideo")
        if motion is not None and (
            not isinstance(motion, list) or len(motion) != 6
            or not all(type(value) in (int, float) and math.isfinite(value) for value in motion)
            or motion[0]*motion[4] - motion[1]*motion[3] <= 0
        ):
            raise ValueError(f"Transformação da arena inválida no quadro {index}")
    return rows, samples_sha


def landmarks_in_baseline(row):
    visual = row["oftLayers"]["visualization"] or {}
    temporal = visual.get("temporal") or {}
    estimated = temporal.get("occlusionBridge") or visual.get("source") in {
        "optical_flow", "held_estimate", "interpolated_geometry",
    }
    result = {}
    for point, field in GEOMETRY_POINTS.items():
        value = visual.get(field)
        if value and math.isfinite(value["x"]) and math.isfinite(value["y"]):
            state = "estimated" if estimated else "silhouette_inference"
            x, y = video_point((value["x"], value["y"]), row.get("arenaToVideo"))
            result[point] = (x, y, visual.get("supportScore"), state)
    return result


def observed_box(row, provider, width, height, padding=None):
    # Do not feed predicted/display boxes to the anatomical network.
    if provider == "colab":
        box = row.get("detectorBox")
    else:
        box = row.get("bbox") if row.get("source") == "segmented" and row.get("contour") else None
    if not box:
        return None
    x, y, w, h = (float(box[k]) for k in ("x", "y", "width", "height"))
    if not all(map(math.isfinite, (x, y, w, h))) or min(w, h) <= 0:
        return None
    # The Wistar detector already supplies a pose box with contextual padding.
    if padding is None:
        padding = .12 if provider == "local" else 0
    # The HRNet reads the displayed source frame. Project all four corners
    # before taking its axis-aligned crop so rotation and shear are included.
    motion = row.get("arenaToVideo")
    crop_x, crop_y = zip(*(video_point((u, v), motion)
                          for u in (x - w*padding, x + w*(1+padding))
                          for v in (y - h*padding, y + h*(1+padding))))
    left, top = max(0, math.floor(min(crop_x))), max(0, math.floor(min(crop_y)))
    right, bottom = min(width, math.ceil(max(crop_x))), min(height, math.ceil(max(crop_y)))
    return (left, top, right-left, bottom-top) if right > left and bottom > top else None


def pose_boxes(rows, provider, width, height, stopped, padding, short_gap_crops):
    inputs = []
    for row in rows:
        reason = row.get("reason")
        stopped |= reason in TERMINATION
        if stopped or reason in HARD_GAPS:
            inputs.append((None, "blocked"))
            continue
        box = observed_box(row, provider, width, height, padding)
        inputs.append((box, "observed" if box else "missing"))
    if not short_gap_crops:
        return inputs
    observations = [i for i, (_, state) in enumerate(inputs) if state == "observed"]
    for first, last in zip(observations, observations[1:]):
        if last <= first + 1 or rows[last]["timestampSec"] - rows[first]["timestampSec"] > MAX_STEP_SECONDS:
            continue
        if any(state != "missing" for _, state in inputs[first+1:last]):
            continue
        a, b = inputs[first][0], inputs[last][0]
        left, top = min(a[0], b[0]), min(a[1], b[1])
        right, bottom = max(a[0]+a[2], b[0]+b[2]), max(a[1]+a[3], b[1]+b[3])
        inputs[first+1:last] = [((left, top, right-left, bottom-top), "neighbor_union")] * (last-first-1)
    return inputs


def smooth_landmarks(rows, raw, boxes):
    result = [dict(value) for value in raw]
    times = np.array([row["timestampSec"] for row in rows])
    blocked = np.array([row.get("reason") in HARD_GAPS for row in rows])
    for point in POINTS:
        anchors = [i for i, value in enumerate(raw) if point in value]
        if not anchors:
            continue
        segments = [[anchors[0]]]
        for a, b in zip(anchors, anchors[1:]):
            gap = times[b] - times[a]
            length = (math.hypot(*boxes[a][2:]) + math.hypot(*boxes[b][2:])) / 2
            displacement = math.dist(raw[a][point][:2], raw[b][point][:2])
            bridge = b == a+1 or (gap <= MAX_BRIDGE_SECONDS and displacement <= length*.35)
            if bridge and not blocked[a:b+1].any() and np.max(np.diff(times[a:b+1])) <= MAX_STEP_SECONDS:
                segments[-1].append(b)
            else:
                segments.append([b])
        for segment in segments:
            start, end = segment[0], segment[-1]
            if start == end:
                continue
            length = float(np.median([math.hypot(*boxes[i][2:]) for i in segment]))
            st = times[segment]
            positions = [raw[i][point][:2] for i in segment]
            values = np.stack([np.interp(times[start:end+1], st, axis) for axis in zip(*positions)], axis=-1)
            variances = np.full(len(values), (.5*length)**2)
            for i in segment:
                variances[i-start] = (length * (.015 + .08*(1-raw[i][point][2])))**2
            filtered, _ = smooth(values[:, None, :], times[start:end+1], variances, length)
            for i in range(start, end+1):
                x, y = filtered[i-start, 0]
                original = raw[i].get(point)
                if original:
                    dx, dy = x-original[0], y-original[1]
                    scale = min(1., length*.08 / max(math.hypot(dx, dy), 1e-9))
                    result[i][point] = (original[0]+dx*scale, original[1]+dy*scale, original[2], "filtered")
                else:
                    # Interpolation is display-only and bounded by observed coordinates.
                    x, y = values[i-start]
                    result[i][point] = (float(x), float(y), None, "estimated")
    return result


def load_hrnet(models, device, batch_size, threads):
    import cv2 as cv
    import torch
    from deeplabcut.pose_estimation_pytorch import get_pose_inference_runner
    from deeplabcut.pose_estimation_pytorch.config import PoseConfig

    bundle = json.loads((PYTHON_SOURCE.parents[1] / "models/wistar_df_v2/manifest.json").read_text(encoding="utf-8"))
    names = ("pytorch_config.yaml", "snapshot-hrnet_w32-001.pt")
    hashes = {name: digest(models / name) for name in names}
    if any(hashes[name] != bundle["files"][name]["sha256"] for name in names):
        raise ValueError("Os arquivos HRNet não correspondem ao pacote Wistar D+F v2")
    if device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA indisponível neste ambiente")
    torch.set_num_threads(threads)
    began = perf_counter()
    config = PoseConfig.from_any(str(models / names[0]))
    keypoints = list(config["metadata"]["bodyparts"])
    columns = {point: keypoints.index(point) for point in POINTS}
    settings = dict(config.get("inference") or {})
    settings["multithreading"] = {**(settings.get("multithreading") or {}), "enabled": False}
    runner = get_pose_inference_runner(model_config=config, snapshot_path=str(models / names[1]),
                                       max_individuals=1, device=device, batch_size=batch_size,
                                       inference_cfg=settings)
    hardware = torch.cuda.get_device_name() if device == "cuda" else "CPU"
    environment = dict(device=device, hardware=hardware, torch=torch.__version__, openCV=cv.__version__,
                       deepLabCut=version("deeplabcut"), batchSize=batch_size, threads=threads, weights=hashes,
                       keypointIndices=columns)
    return runner, keypoints, columns, environment, perf_counter() - began


def infer(video, rows, start, stopped, provider, models, device, batch_size, threads, threshold,
          ffmpeg, ffprobe, padding=None, short_gap_crops=False):
    import cv2 as cv
    from hybrid.pose_refinement import point_usable
    from layer_video import capture

    runner, keypoints, columns, environment, load_seconds = load_hrnet(models, device, batch_size, threads)
    cap = capture(video, ffmpeg, ffprobe, autorotate=True)
    raw = [{} for _ in rows]
    candidates = [{} for _ in rows]
    transforms = []
    batch, pending = [], []
    decode_seconds = pose_seconds = 0.

    preprocess = runner.preprocessor

    def record_transform(image, context):
        value, context = preprocess(image, context)
        offset = tuple(map(float, context["offsets"][0]))
        scale = tuple(map(float, context["scales"][0]))
        size = tuple(map(int, context["top_down_crop_size"]))
        transforms.append((*offset, *scale, *size))
        return value, context

    runner.preprocessor = record_transform

    def flush():
        nonlocal pose_seconds
        if not batch:
            return
        began = perf_counter()
        predictions = runner.inference(batch)
        if len(predictions) != len(batch):
            raise ValueError("A HRNet retornou uma quantidade de poses diferente do lote")
        for prediction, index in zip(predictions, pending):
            body = np.asarray(prediction["bodyparts"], dtype=float).reshape(-1, len(keypoints), 3)
            if len(body) != 1:
                raise ValueError("A HRNet deveria retornar uma única pose por recorte")
            detection = dict(zip(("x", "y", "w", "h"), boxes[index]), observed=True)
            for point, column in columns.items():
                value = body[0, column]
                usable = point_usable(value, detection, width, height, threshold)
                candidates[index][point] = (*[float(v) if np.isfinite(v) else None for v in value], usable)
                if usable:
                    raw[index][point] = (*map(float, value), "model_prediction")
        pose_seconds += perf_counter() - began
        batch.clear()
        pending.clear()

    try:
        width, height = (int(cap.get(prop)) for prop in (cv.CAP_PROP_FRAME_WIDTH, cv.CAP_PROP_FRAME_HEIGHT))
        if min(width, height) <= 0:
            raise ValueError("Dimensões do vídeo ausentes")
        inputs = pose_boxes(rows, provider, width, height, stopped, padding, short_gap_crops)
        boxes = [box for box, _ in inputs]
        began = perf_counter()
        # Sequential decoding keeps the absolute index exact for VFR and FFmpeg fallback.
        grab = cap.grab if hasattr(cap, "grab") else lambda: cap.read()[0]
        for i in range(start):
            if not grab():
                raise ValueError(f"Vídeo terminou no quadro {i}")
        skip_seconds = perf_counter() - began
        for i, box in enumerate(boxes):
            began = perf_counter()
            ok, frame = cap.read()
            if not ok or frame.shape[:2] != (height, width):
                raise ValueError(f"Quadro {i+start} ausente ou com dimensões divergentes")
            if box:
                batch.append((cv.cvtColor(frame, cv.COLOR_BGR2RGB), {"bboxes": np.array([box], np.float32)}))
                pending.append(i)
            decode_seconds += perf_counter() - began
            if len(batch) == batch_size:
                flush()
        flush()
    finally:
        cap.release()
    timings = dict(loadSeconds=load_seconds, seekPrefixSeconds=skip_seconds, decodeAndPrepareSeconds=decode_seconds,
                   inferenceSeconds=pose_seconds)
    if len(transforms) != sum(box is not None for box in boxes):
        raise ValueError("As transformações de recorte não correspondem aos quadros inferidos")
    transforms = iter(transforms)
    return raw, boxes, timings, environment, (width, height), candidates, [
        (state, next(transforms) if box is not None else None) for box, state in inputs
    ]


def read_reference(path, video_sha, times, dimensions, annotator):
    reference = {}
    animals = set()
    with path.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            if row["keypoint"] not in POINTS or row["status"] != "approved":
                continue
            if annotator and row["annotator_id"] != annotator:
                continue
            if (row["annotation_source"] != "human" or not row["annotator_id"]
                    or not row["reviewer_id"] or row["reviewer_id"] == row["annotator_id"]):
                raise ValueError("A referência requer anotação humana revisada por outro identificador")
            if row["video_sha256"] != video_sha:
                raise ValueError("A referência humana pertence a outro vídeo")
            index = int(row["frame_index"])
            timestamp = float(row["timestamp_sec"])
            if (not 0 <= index < len(times) or not math.isfinite(timestamp)
                    or abs(timestamp-times[index]) > PTS_TOLERANCE_SECONDS):
                raise ValueError(f"PTS da referência divergente no quadro {index}")
            group = reference.setdefault(index, {})
            point = row["keypoint"]
            if point in group:
                raise ValueError("Referência duplicada; selecione um observador com --annotator")
            visibility = row["visibility"]
            if visibility not in {"visible", "occluded", "not_visible", "uncertain"}:
                raise ValueError("Visibilidade humana desconhecida")
            location = (float(row["x_px"]), float(row["y_px"])) if visibility == "visible" else None
            if location and not all(0 <= value < dim for value, dim in zip(location, dimensions)):
                raise ValueError("Ponto humano fora da imagem")
            group[point] = (visibility, location)
            animals.add(row["animal_id"])
    if len(animals) > 1:
        raise ValueError("O comparador espera um animal por gravação")
    return reference


def statistics(rows, values, reference, boxes):
    points = {point: dict(visible=0, predictions=0, estimatedOnVisible=0, occluded=0,
                          estimatedOnOccluded=0, predictedOnOccluded=0,
                          visibleWithoutCrop=0, visibleOutsideCrop=0) for point in POINTS}
    errors = {point: [] for point in POINTS}
    flips = []
    both_visible = comparable = 0
    for row, result, box in zip(rows, values, boxes):
        annotations = reference.get(row["frameIndex"], {})
        for point, (visibility, location) in annotations.items():
            counts = points[point]
            prediction = result.get(point)
            estimated = prediction is not None and prediction[3] == "estimated"
            if visibility == "visible":
                counts["visible"] += 1
                counts["estimatedOnVisible"] += estimated
                if box is None:
                    counts["visibleWithoutCrop"] += 1
                else:
                    x, y, w, h = box
                    counts["visibleOutsideCrop"] += not (x <= location[0] < x + w and y <= location[1] < y + h)
                if prediction and not estimated:
                    counts["predictions"] += 1
                    errors[point].append(math.dist(location, prediction[:2]))
            elif visibility == "occluded":
                counts["occluded"] += 1
                counts["estimatedOnOccluded"] += estimated
                counts["predictedOnOccluded"] += prediction is not None and not estimated
        if not all(point in annotations and annotations[point][0] == "visible" for point in GEOMETRY_POINTS):
            continue
        h, t = (annotations[p][1] for p in GEOMETRY_POINTS)
        length = math.dist(h, t)
        if length <= 0:
            continue
        both_visible += 1
        if not all(point in result and result[point][3] != "estimated" for point in GEOMETRY_POINTS):
            continue
        comparable += 1
        head, tail = (result[p][:2] for p in GEOMETRY_POINTS)
        if (math.dist(head, t) + length*.10 < math.dist(head, h)
                and math.dist(tail, h) + length*.10 < math.dist(tail, t)):
            flips.append((row["frameIndex"], row["timestampSec"]))
    episodes = []
    for index, timestamp in flips:
        if (episodes and index == episodes[-1]["endFrame"]+1
                and timestamp-episodes[-1]["endSeconds"] <= MAX_STEP_SECONDS):
            episodes[-1].update(endFrame=index, endSeconds=timestamp)
        else:
            episodes.append(dict(startFrame=index, endFrame=index, startSeconds=timestamp, endSeconds=timestamp))
    for episode in episodes:
        episode["durationSecondsLowerBound"] = episode["endSeconds"] - episode["startSeconds"]
    for point, counts in points.items():
        error = errors[point]
        counts.update(
            coverage=counts["predictions"]/counts["visible"] if counts["visible"] else None,
            pck5Px=sum(value <= 5 for value in error)/counts["visible"] if counts["visible"] else None,
            pck10Px=sum(value <= 10 for value in error)/counts["visible"] if counts["visible"] else None,
            maePx=float(np.mean(error)) if error else None,
            rmsePx=float(np.linalg.norm(error)/math.sqrt(len(error))) if error else None,
            medianErrorPx=float(np.median(error)) if error else None,
            p95ErrorPx=float(np.percentile(error, 95)) if error else None,
        )
    return dict(points=points, bothVisible=both_visible, comparableFrames=comparable, swapFrames=len(flips),
                swapRate=len(flips)/comparable if comparable else None, swapEpisodes=episodes)


def run(args, *, clock=frame_clock):
    wall_begin, cpu_begin = perf_counter(), process_time()
    if not 0 <= args.confidence <= 1 or min(args.batch_size, args.threads) < 1:
        raise ValueError("Limiar, lote ou contagem de threads inválidos")
    if args.crop_margin is not None and not 0 <= args.crop_margin <= 1:
        raise ValueError("Margem de recorte deve ser uma fração entre 0 e 1")
    ffprobe = args.ffprobe or shutil.which("ffprobe")
    if not ffprobe:
        raise ValueError("FFprobe é necessário para verificar PTS")
    video_sha = digest(args.video)
    if video_sha != args.video_sha256.lower():
        raise ValueError("O arquivo de vídeo diverge do SHA-256 informado")
    times = clock(args.video, ffprobe)
    source, samples_sha = load_baseline(args.samples, args.manifest, video_sha, times)
    stop = args.end_frame if args.end_frame is not None else len(source)
    if not 0 <= args.start_frame < stop <= len(source):
        raise ValueError("Intervalo fora do vídeo")
    rows = source[args.start_frame:stop]
    stopped = any(row.get("reason") in TERMINATION for row in source[:args.start_frame])
    raw, boxes, timings, environment, dimensions, candidates, crop_metadata = infer(
        args.video, rows, args.start_frame, stopped, args.provider, args.models, args.device,
        args.batch_size, args.threads, args.confidence, args.ffmpeg, ffprobe,
        args.crop_margin, args.short_gap_crops,
    )
    started = perf_counter()
    filtered = smooth_landmarks(rows, raw, boxes)
    timings["temporalSeconds"] = perf_counter() - started
    variants = dict(zip(METHODS, ([landmarks_in_baseline(row) for row in rows], raw, filtered)))
    reference = read_reference(args.reference, video_sha, times, dimensions, args.annotator) if args.reference else {}
    scored = sum(row["frameIndex"] in reference for row in rows)
    metrics = {key: statistics(rows, value, reference, boxes) for key, value in variants.items()} if scored else None
    versions = sorted({str(((row["oftLayers"]["visualization"] or {}).get("temporal") or {}).get("version", "unknown"))
                       for row in rows})
    report = dict(
        videoSha256=video_sha, samplesSha256=samples_sha, sourceManifestSha256=digest(args.manifest),
        referenceSha256=digest(args.reference) if args.reference else None,
        provider=args.provider, baselineTemporalVersions=versions, startFrame=args.start_frame, endFrameExclusive=stop,
        dimensions=dimensions, coordinateSpace="original_display_pixels",
        confidenceThreshold=args.confidence, maximumBridgeSeconds=MAX_BRIDGE_SECONDS,
        engine=environment, time=timings, cropMarginPerSide=args.crop_margin if args.crop_margin is not None
        else (.12 if args.provider == "local" else 0.),
        noObservedCrop=sum(state != "observed" for state, _ in crop_metadata),
        noInferenceCrop=sum(box is None for box in boxes),
        inferredFrames=sum(box is not None for box in boxes),
        neighborUnionCrops=sum(state == "neighbor_union" for state, _ in crop_metadata),
        hardGaps=sum(row.get("reason") in HARD_GAPS for row in rows), approvedReferenceFrames=scored,
        accuracy=metrics, temporalCodeSha256=digest(PYTHON_SOURCE / "temporal_pose/kalman_smoother.py"),
        comparatorCodeSha256=digest(__file__),
    )
    args.output.mkdir(parents=True, exist_ok=False)
    with (args.output / "predictions.csv").open("w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(("frame_index", "timestamp_sec", "method", "keypoint", "x_px", "y_px",
                         "score", "state", "observed_crop", "tracking_reason"))
        for method, values in variants.items():
            for row, value, (crop_state, _) in zip(rows, values, crop_metadata):
                for point in POINTS:
                    writer.writerow((row["frameIndex"], row["timestampSec"], method, point,
                                     *value.get(point, (None, None, None, "missing")),
                                     crop_state == "observed", row.get("reason")))
    with (args.output / "hrnet_candidates.csv").open("w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(("frame_index", "timestamp_sec", "keypoint", "x_px", "y_px", "score", "accepted", "crop_source"))
        for row, values, (state, _) in zip(rows, candidates, crop_metadata):
            for point in POINTS:
                writer.writerow((row["frameIndex"], row["timestampSec"], point,
                                 *values.get(point, (None, None, None, False)), state))
    with (args.output / "crops.csv").open("w", encoding="utf-8", newline="") as stream:
        writer = csv.writer(stream)
        writer.writerow(("frame_index", "timestamp_sec", "crop_source", "input_x", "input_y", "input_w", "input_h",
                         "offset_x", "offset_y", "scale_x", "scale_y", "net_w", "net_h"))
        for row, box, (state, transform) in zip(rows, boxes, crop_metadata):
            writer.writerow((row["frameIndex"], row["timestampSec"], state, *(box or [None]*4),
                             *(transform or [None]*6)))
    timings.update(wallSeconds=perf_counter()-wall_begin, processCpuSeconds=process_time()-cpu_begin)
    (args.output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False)+"\n", encoding="utf-8")
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("video", "samples", "manifest", "models", "output"):
        parser.add_argument(f"--{flag}", type=Path, required=True)
    parser.add_argument("--video-sha256", required=True)
    parser.add_argument("--provider", choices=("local", "colab"), required=True)
    parser.add_argument("--device", choices=("cpu", "cuda"), required=True)
    parser.add_argument("--start-frame", type=int, default=0)
    parser.add_argument("--end-frame", type=int)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--annotator")
    parser.add_argument("--confidence", type=float, default=.60)
    parser.add_argument("--batch-size", type=int, default=2)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--crop-margin", type=float, help="Margem externa por lado, como fração da caixa")
    parser.add_argument("--short-gap-crops", action="store_true",
                        help="Usa a união de caixas observadas vizinhas em lacunas curtas de detecção")
    parser.add_argument("--ffmpeg")
    parser.add_argument("--ffprobe")
    args = parser.parse_args()
    try:
        report = run(args)
    except (KeyError, OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Erro no comparador: {error}\n")
    print(f"Quadros comparados: {report['endFrameExclusive']-report['startFrame']}. "
          f"Quadros com referência aprovada: {report['approvedReferenceFrames']}.")


if __name__ == "__main__":
    main()

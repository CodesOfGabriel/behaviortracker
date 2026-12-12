"""Pipeline D+F portado do notebook M, com artefatos compatíveis com o app."""

from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, nullcontext
import csv
import hashlib
from importlib.metadata import version
import json
from itertools import islice
import math
import os
import shutil
import time
from pathlib import Path

import cv2
import numpy as np
import pandas as pd
import torch
import torchvision
from torchvision.models.detection import fasterrcnn_resnet50_fpn_v2
from torchvision.models.detection.faster_rcnn import FastRCNNPredictor
from torchvision.transforms.functional import to_tensor

import deeplabcut.pose_estimation_pytorch as pep
from deeplabcut.pose_estimation_pytorch.apis.videos import create_df_from_prediction
from deeplabcut.pose_estimation_pytorch.config import PoseConfig
from hybrid.detector_wistar import select_detection


VIDEO = __VIDEO__
OUTPUT = Path(__OUTPUT__)
CSV_PATH = __CSV__
MODELS = Path(__MODELS__)
MODEL_BUNDLE_ID = __MODEL_BUNDLE_ID__
EXPECTED_DETECTOR_SHA256 = __DETECTOR_SHA256__
EXPECTED_POSE_SHA256 = __POSE_SHA256__
EXPECTED_CONFIG_SHA256 = __CONFIG_SHA256__
ARENA = __ARENA__ or {}
DEVICE = torch.device("cuda:0" if torch.cuda.is_available() else "cpu")
LOCAL_PROGRESS = globals().get("LOCAL_PROGRESS")
# RAM explicitly disables this policy; local and legacy model runs retain their policy.
OFT_PRECISION = LOCAL_PROGRESS is None and MODEL_BUNDLE_ID == "wistar_df_v2"
LAYERED_OFT = True
OPEN_FIELD_TRACKING = True
POSE_RUNNER = None
KEYPOINTS = []
DETECTOR_THRESHOLD = .30
BBOX_MARGIN = .12
FC_THRESHOLD = .60
LAST_DETECTOR_BATCH_SIZE = 1
M4_MIN_ROI_OVERLAP = .22


def gpu_name():
    if DEVICE.type != "cuda":
        return "cpu"
    return torch.cuda.get_device_name(DEVICE.index or 0)


def detector_batch_size():
    if DEVICE.type != "cuda":
        return 1
    memory_gb = torch.cuda.get_device_properties(DEVICE).total_memory / (1024 ** 3)
    batch = 16 if memory_gb >= 35 else 8 if memory_gb >= 20 else 4 if memory_gb >= 14 else 2
    return max(1, batch // 4) if OFT_PRECISION else batch


def phase(message):
    print(f"BEHAVETRACKER_HYBRID_PHASE={message}", flush=True)


def local_progress(stage, processed=None, total=None, fps=None):
    if LOCAL_PROGRESS is not None:
        LOCAL_PROGRESS(stage, processed, total, fps, gpu_name() if DEVICE.type == "cuda" else "CPU")


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        for block in iter(lambda: handle.read(4 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def polygon(points, width, height, name):
    if not isinstance(points, list) or len(points) < 3:
        raise ValueError(f"{name} precisa de ao menos três vértices")
    result = []
    for point in points:
        x, y = float(point["x"]), float(point["y"])
        if not math.isfinite(x) or not math.isfinite(y) or not 0 <= x <= width or not 0 <= y <= height:
            raise ValueError(f"{name} possui vértice fora do vídeo")
        result.append([round(x), round(y)])
    return np.asarray(result, dtype=np.int32)


def arena_mask(width, height, arena, include_walls=None):
    if include_walls is None:
        include_walls = OPEN_FIELD_TRACKING
    if include_walls and OPEN_FIELD_TRACKING:
        from arena import open_field_tracking_mask
        return open_field_tracking_mask(arena, width, height)
    mask = np.full((height, width), 255, dtype=np.uint8)
    regions = []
    if arena.get("cornersPx"):
        regions.append(polygon(arena["cornersPx"], width, height, "piso"))
    if include_walls and arena.get("rimCornersPx"):
        regions.append(polygon(arena["rimCornersPx"], width, height, "borda"))
    if regions:
        mask.fill(0)
        for region in regions:
            cv2.fillPoly(mask, [region], 255)
    for index, points in enumerate(arena.get("occlusionPolygonsPx", [])):
        cv2.fillPoly(mask, [polygon(points, width, height, f"oclusão {index + 1}")], 0)
    return mask


def selection_polygons(width, height, arena):
    rim = arena.get("rimCornersPx") or arena.get("cornersPx")
    floor = arena.get("cornersPx")
    if not rim or not floor:
        return None, None, None
    if OPEN_FIELD_TRACKING:
        from arena import open_field_tracking_polygon
        roi = np.asarray(open_field_tracking_polygon(arena, width, height), np.float32)
    else:
        roi = polygon(rim, width, height, "borda")
    floor_poly = polygon(floor, width, height, "piso")
    return roi, floor_poly, max(float(cv2.contourArea(roi)), 1.0)


def detector():
    checkpoint = torch.load(MODELS / "best_detector.pth", map_location="cpu", weights_only=True)
    if checkpoint.get("num_classes") != 2 or "state_dict" not in checkpoint:
        raise RuntimeError("Checkpoint do detector incompatível")
    # Match the scale at which this detector was trained. Larger inputs are
    # optional retries, not a replacement for the trained operating scale.
    model = fasterrcnn_resnet50_fpn_v2(weights=None, weights_backbone=None, min_size=640, max_size=1280)
    features = model.roi_heads.box_predictor.cls_score.in_features
    model.roi_heads.box_predictor = FastRCNNPredictor(features, 2)
    model.load_state_dict(checkpoint["state_dict"], strict=True)
    return model.to(DEVICE).eval()


def detector_rgb_tensor(rgb):
    # Match ToTensor for uint8 RGB with a single float32 output buffer.
    pixels = np.empty((3, *rgb.shape[:2]), dtype=np.float32)
    np.divide(rgb.transpose(2, 0, 1), np.float32(255), out=pixels)
    return torch.from_numpy(pixels)


def detector_frames(capture, mask, prefetch, register=None):
    convert = detector_rgb_tensor if prefetch else to_tensor

    def prepare(frame):
        masked = cv2.bitwise_and(frame, frame, mask=mask)
        return convert(cv2.cvtColor(masked, cv2.COLOR_BGR2RGB))

    def read(count, ordered_map):
        batch = []
        for _ in range(count):
            ok, frame = capture.read()
            if not ok:
                break
            batch.append(register(frame) if register else frame)
        return list(ordered_map(prepare, batch))

    try:
        if not prefetch:
            while batch := read(1, map):
                yield from batch
            return
        cores = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count()
        workers = min(4, max(1, (cores or 1) // 2))
        chunk_size = max(2, workers)
        phase(f"Detector Wistar · preparação de quadros na CPU · threads: {workers}")
        # A single reader owns the decoder. Map preserves frame order and
        # there is only one group queued ahead of the consumer.
        pool = ThreadPoolExecutor(max_workers=workers) if workers > 1 else nullcontext()
        with pool as prep, ThreadPoolExecutor(max_workers=1) as reader:
            ordered_map = prep.map if prep is not None else map
            pending = reader.submit(read, chunk_size, ordered_map)
            while batch := pending.result():
                if len(batch) < chunk_size:
                    yield from batch
                    break
                pending = reader.submit(read, chunk_size, ordered_map)
                yield from batch
    finally:
        capture.release()


def detector_predictions(model, batch):
    predictions = model([tensor.to(DEVICE, non_blocking=DEVICE.type == "cuda") for tensor in batch])
    if len(predictions) != len(batch):
        raise RuntimeError("Detector retornou contagem diferente dos quadros enviados")
    sizes = [len(result["scores"]) for result in predictions]
    # One transfer per batch. Class IDs (0 and 1) are exact in float32.
    packed = torch.cat([torch.column_stack((p["scores"], p["labels"], p["boxes"]))
                        for p in predictions]).cpu().numpy()
    return np.split(packed, np.cumsum(sizes[:-1], dtype=np.intp))


def run_detector(video, mask):
    if MODEL_BUNDLE_ID == "wistar_df_v2" and LAYERED_OFT:
        from layer_video import capture as open_video
        capture = open_video(video,globals().get("LAYERED_FFMPEG"),globals().get("LAYERED_FFPROBE"))
    else:
        capture = cv2.VideoCapture(video)
    width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
    fps = float(capture.get(cv2.CAP_PROP_FPS))
    total = int(capture.get(cv2.CAP_PROP_FRAME_COUNT))
    if width <= 0 or height <= 0 or not fps > 0:
        capture.release()
        raise RuntimeError("Vídeo sem resolução ou FPS válidos")
    camera = None
    arena_updates = []
    if MODEL_BUNDLE_ID == "wistar_df_v2" and LAYERED_OFT and ARENA:
        from arena_motion import ArenaRegistration
        try:
            camera = ArenaRegistration.from_video(video, globals().get("LAYERED_FFMPEG") or shutil.which("ffmpeg"),
                ARENA["cornersPx"], (width, height), ARENA.get("referenceFrameSec") or 0.)
        except BaseException:
            capture.release()
            raise

    def register(frame):
        frame, matrix, motion = camera.apply(frame, retry=len(arena_updates) % 6 == 0)
        arena_updates.append((matrix, motion is None, camera.step_motion_px))
        return frame
    phase(f"Detector Wistar · GPU {gpu_name()} · carregando modelo")
    model = detector()
    rows, contexts = [], []
    roi_poly, floor_poly, roi_area = selection_polygons(width, height, ARENA)
    previous_box = None
    previous_frame = -1
    started = time.monotonic()
    batch_size = detector_batch_size()
    adaptive = OFT_PRECISION and DEVICE.type == "cuda"
    max_batch_size = 16
    if adaptive:
        free_gib = torch.cuda.mem_get_info(DEVICE)[0] / (1024 ** 3)
        max_batch_size = max(batch_size, 16 if free_gib >= 16 else 8 if free_gib >= 8 else 4)
    tuning = adaptive and max_batch_size > batch_size
    best_size, best_rate, measured_seconds = batch_size, 0., 0.
    global LAST_DETECTOR_BATCH_SIZE
    LAST_DETECTOR_BATCH_SIZE = 0
    successful_batches = 0
    phase(f"Detector Wistar · lote inicial {batch_size} · GPU {gpu_name()}")
    print(f"BEHAVETRACKER_DETECTOR_PROGRESS=0/{total or '?'}", flush=True)

    def choose(prediction, arena_to_video):
        frame_index = len(rows)

        def inside_enclosure(center):
            x, y = center
            if mask[int(y), int(x)] == 0 or cv2.pointPolygonTest(roi_poly, center, False) < 0:
                return False
            if arena_to_video is None:
                return True
            a,b,c,d,e,f = arena_to_video
            return 0 <= a*x + b*y + c < width and 0 <= d*x + e*y + f < height

        return select_detection(
            [{"score": score, "x1": x1, "y1": y1, "x2": x2, "y2": y2}
             for score, label, x1, y1, x2, y2 in prediction if label == 1],
            width, height, threshold=DETECTOR_THRESHOLD, margin=BBOX_MARGIN,
            roi_polygon=roi_poly if MODEL_BUNDLE_ID == "wistar_df_v2" else None,
            floor_polygon=floor_poly if MODEL_BUNDLE_ID == "wistar_df_v2" else None,
            previous_box=previous_box if MODEL_BUNDLE_ID == "wistar_df_v2" else None,
            frame_gap=max(1, frame_index - previous_frame) if previous_box is not None else 1,
            roi_area=roi_area, roi_overlap_min=M4_MIN_ROI_OVERLAP,
            precision=OFT_PRECISION,
            roi_accepts_center=inside_enclosure if OPEN_FIELD_TRACKING and roi_poly is not None else None,
        )

    def append_prediction(prediction, input_tensor):
        nonlocal previous_box, previous_frame
        frame_index = len(rows)
        matrix, camera_lost, step_motion = arena_updates[frame_index] if camera else (None, False, None)
        selected = choose(prediction[:0] if camera_lost else prediction, matrix)
        camera_columns = {"arena_to_video": json.dumps(matrix) if matrix is not None else "",
                          "camera_registration_lost": camera_lost,
                          "arena_step_motion_px": step_motion if step_motion is not None else ""} if camera else {}
        attempts = [{"mask": "visible_arena", "minSize": 640, "audit": selected["audit"]}]
        selected_scale, selected_mask = 640, "visible_arena"
        if OFT_PRECISION and not camera_lost and not selected["observed"]:
            # Both scales use the same masked input and chronological context.
            for retry_size, retry_max in ((960, 1600), (1280, 2048)):
                label = "visible_arena"
                original_min, original_max = model.transform.min_size, model.transform.max_size
                try:
                    model.transform.min_size, model.transform.max_size = (retry_size,), retry_max
                    candidate = choose(detector_predictions(model, [input_tensor])[0], matrix)
                except RuntimeError as error:
                    if DEVICE.type != "cuda" or "out of memory" not in str(error).lower():
                        raise
                    attempts.append({"mask": label, "minSize": retry_size, "error": "cuda_out_of_memory"})
                else:
                    attempts.append({"mask": label, "minSize": retry_size, "audit": candidate["audit"]})
                    if candidate["observed"]:
                        selected, selected_scale, selected_mask = candidate, retry_size, label
                        break
                    continue
                finally:
                    model.transform.min_size, model.transform.max_size = original_min, original_max
                torch.cuda.empty_cache()
            selected["audit"] = {**selected["audit"], "retries": attempts}
        audit = selected["audit"]
        if not selected["observed"]:
            rows.append({"frame": len(rows), "x": "", "y": "", "w": "", "h": "",
                         "score": selected["score"] or 0.0, "observed": False,
                         "selection_rank": "", "roi_overlap": "", "floor_overlap": "",
                         "anchor_on_floor": False, "candidate_audit": json.dumps(audit), **camera_columns})
            rows[-1]["quality_flags"] = "camera_shift" if camera_lost else ";".join(selected.get("qualityFlags", []))
            rows[-1].update(detector_scale=selected_scale, detector_mask=selected_mask)
            contexts.append({"bboxes": np.empty((0, 4), np.float32)})
            return
        raw = selected["bboxRaw"]
        pose_box = selected["bboxPose"]
        px, py = pose_box["x"], pose_box["y"]
        qx, qy = px + pose_box["width"], py + pose_box["height"]
        w, h = pose_box["width"], pose_box["height"]
        previous_box = ((raw["x"], raw["y"], raw["x"] + raw["width"], raw["y"] + raw["height"])
                        if OFT_PRECISION else (px, py, qx, qy))
        previous_frame = frame_index
        rows.append({"frame": len(rows), "x": px, "y": py, "w": w, "h": h,
                     "score": selected["score"], "observed": True,
                     "raw_x1": raw["x"], "raw_y1": raw["y"],
                     "raw_x2": raw["x"] + raw["width"], "raw_y2": raw["y"] + raw["height"],
                     "selection_rank": selected["selectionRank"],
                     "roi_overlap": selected["roiOverlap"],
                     "floor_overlap": selected["floorOverlap"],
                     "anchor_on_floor": selected["anchorOnFloor"],
                     "candidate_audit": json.dumps(audit), "quality_flags": "",
                     "detector_scale": selected_scale, "detector_mask": selected_mask, **camera_columns})
        contexts.append({"bboxes": np.asarray([[px, py, w, h]], dtype=np.float32)})

    queued = deque()
    last_progress = started
    with closing(detector_frames(capture, mask, adaptive, register if camera else None)) as frames, torch.inference_mode():
        while True:
            local_progress("tracking", len(rows), total or None, len(rows) / max(time.monotonic() - started, 1e-6))
            queued.extend(islice(frames, max(0, batch_size - len(queued))))
            batch = list(islice(queued, batch_size))
            if not batch:
                break
            batch_start = time.monotonic()
            try:
                predictions = detector_predictions(model, batch)
            except RuntimeError as error:
                if DEVICE.type != "cuda" or "out of memory" not in str(error).lower() or len(batch) <= 1:
                    raise
                predictions = None
            if predictions is None:
                # Split the decoded frames in place. Seeking by frame can
                # misalign variable-frame-rate videos and FFmpeg fallbacks.
                batch_size = len(batch) // 2
                max_batch_size = batch_size
                tuning = False
                torch.cuda.empty_cache()
                phase(f"Detector Wistar · memória insuficiente; reduzindo lote para {batch_size}")
                continue
            successful_batches += 1
            LAST_DETECTOR_BATCH_SIZE = max(LAST_DETECTOR_BATCH_SIZE, len(predictions))
            elapsed_batch = max(time.monotonic() - batch_start, 1e-6)
            if tuning and len(batch) == batch_size:
                # Skip the first batch of each size (allocator and kernel warmup).
                if successful_batches > 1:
                    measured_seconds += elapsed_batch
                if successful_batches == 3:
                    rate = 2 * batch_size / measured_seconds
                    phase(f"Detector Wistar · lote {batch_size} · {rate:.2f} quadros/s na inferência")
                    if rate > best_rate * 1.05:
                        best_size, best_rate = batch_size, rate
                        tuning = batch_size < max_batch_size
                        batch_size = min(max_batch_size, batch_size * 2)
                        successful_batches, measured_seconds = 0, 0.
                    else:
                        batch_size, tuning = best_size, False
                        phase(f"Detector Wistar · usando lote {batch_size} pela vazão medida")
            elif not OFT_PRECISION and DEVICE.type == "cuda" and successful_batches >= 3 and batch_size < max_batch_size:
                batch_size = min(max_batch_size, batch_size * 2)
                phase(f"Detector Wistar · lote ajustado para {batch_size}")
            for prediction in predictions:
                append_prediction(prediction, queued.popleft())
            now = time.monotonic()
            if last_progress == started or now - last_progress >= 2:
                rate = len(rows) / max(now - started, 1e-6)
                print(f"BEHAVETRACKER_DETECTOR_PROGRESS={len(rows)}/{total or '?'} "
                      f"({rate:.2f} frames/s) · lote {len(batch)}", flush=True)
                last_progress = now
    if not rows:
        raise RuntimeError("Vídeo sem frames")
    pd.DataFrame(rows).to_csv(OUTPUT / "detections.csv", index=False)
    rate = len(rows) / max(time.monotonic() - started, 1e-6)
    print(f"BEHAVETRACKER_DETECTOR_PROGRESS={len(rows)}/{total or len(rows)} concluído "
          f"({rate:.2f} frames/s) · lote máximo {LAST_DETECTOR_BATCH_SIZE}", flush=True)
    return rows, contexts, len(rows), fps, width, height


def pose_dataframe(video, contexts, count):
    config = PoseConfig.from_any(str(MODELS / "pytorch_config.yaml"))
    global KEYPOINTS, POSE_RUNNER
    KEYPOINTS = list(config["metadata"]["bodyparts"])
    if len(KEYPOINTS) != 27:
        raise RuntimeError(f"Esperados 27 keypoints; configuração declarou {len(KEYPOINTS)}")
    inference_config = None
    if OFT_PRECISION:
        # DLC 3.0.2's asynchronous runner only extracts results after a neural
        # batch. Empty bounding boxes create no batch, so an empty suffix can
        # remain unreturned. Sequential preprocessing extracts every real frame,
        # including missing poses, while retaining neural batching on the GPU.
        # Copy these settings; the verified model configuration stays immutable.
        inference_config = dict(config.get("inference") or {})
        inference_config["multithreading"] = {
            **(inference_config.get("multithreading") or {}), "enabled": False,
        }
    runner = pep.get_pose_inference_runner(
        model_config=config, snapshot_path=str(MODELS / "snapshot-hrnet_w32-001.pt"),
        max_individuals=1, device=str(DEVICE), batch_size=2 if DEVICE.type == "cuda" else 1,
        inference_cfg=inference_config,
    )
    POSE_RUNNER = runner
    if LOCAL_PROGRESS is None:
        iterator = pep.VideoIterator(str(video))
    else:
        class LocalVideoIterator(pep.VideoIterator):
            def __next__(self):
                local_progress("pose", self._index, count)
                return super().__next__()

        iterator = LocalVideoIterator(str(video))
    iterator.set_context(contexts)
    predictions = pep.video_inference(
        video=iterator, pose_runner=runner, detector_runner=None, robust_nframes=LOCAL_PROGRESS is None,
    )
    if len(predictions) != count:
        raise RuntimeError(f"DeepLabCut retornou {len(predictions)}/{count} frames; alinhamento temporal não pode ser confirmado")
    frame_df = create_df_from_prediction(
        predictions=predictions, dlc_scorer="wistar_extdet_hrnet_adaptada",
        multi_animal=True, model_cfg=config, output_path=OUTPUT,
        output_prefix="pose_raw", save_as_csv=True,
    )
    raw_csv = OUTPUT / "pose_raw.csv"
    if not (OUTPUT / "pose_raw.h5").is_file():
        raise RuntimeError("DeepLabCut não gerou o H5 bruto esperado")
    if not raw_csv.is_file():
        frame_df.to_csv(raw_csv)
    return frame_df


def column(frame_df, bodypart, coordinate):
    matches = [item for item in frame_df.columns if len(item) >= 2 and item[-2] == bodypart and item[-1] == coordinate]
    if len(matches) != 1:
        raise RuntimeError(f"Coluna {bodypart}/{coordinate} ambígua ou ausente")
    return frame_df[matches[0]].to_numpy(dtype=float)


def filtered(values):
    result = []
    half = 2
    for index, sample in enumerate(values):
        x, y, likelihood = sample
        if not all(math.isfinite(value) for value in (x, y, likelihood)) or likelihood < FC_THRESHOLD:
            result.append((None, None, likelihood))
            continue
        window = [
            item for item in values[max(0, index - half):min(len(values), index + half + 1)]
            if all(math.isfinite(value) for value in item) and item[2] >= FC_THRESHOLD
        ]
        if len(window) < 3:
            result.append((None, None, likelihood))
        else:
            result.append((float(np.median([item[0] for item in window])),
                           float(np.median([item[1] for item in window])), likelihood))
    return result


def refine_pose(frame_df, detections, fps):
    global POSE_RUNNER
    from hybrid.pose_refinement import refine_video
    from hybrid.pose_continuity import recover_points, coverage_summary
    from hybrid.temporal_runtime import recover_video
    raw = np.stack([np.column_stack([column(frame_df, part, c) for c in ("x", "y", "likelihood")])
                    for part in KEYPOINTS], axis=1)
    def progress(done, total):
        print(f"BEHAVETRACKER_POSE_REFINEMENT_PROGRESS={done}/{total}", flush=True)
    selected, accepted, reasons, votes, sources, policy = refine_video(
        VIDEO, raw, detections, KEYPOINTS, POSE_RUNNER.inference, progress=progress)
    before_flow, before_flow_reasons = selected.copy(), reasons.copy()
    neural_accepted = accepted.copy()
    phase("Conferindo movimento dos pontos entre âncoras em ambas as direções")
    def flow_progress(direction, done, total):
        print(f"BEHAVETRACKER_POSE_FLOW_PROGRESS={direction}:{done}/{total}", flush=True)
    selected, recovered, continuity = recover_points(VIDEO, selected, accepted, detections, KEYPOINTS, fps,
                                                     progress=flow_progress)
    sources[recovered] = "optical_flow"
    reasons[recovered] = "visual_recovery_pending_review"
    # The HRNet runner is no longer needed. Release its CUDA allocations before
    # loading the temporal network, including on smaller Colab GPUs.
    POSE_RUNNER = None
    import gc
    gc.collect()
    if DEVICE.type == "cuda":
        getattr(torch.cuda, "empty_cache", lambda: None)()
    phase("Acompanhando imagens em ambas as direções; estimativas identificadas para revisão")
    def temporal_progress(direction, done, total):
        print(f"BEHAVETRACKER_POSE_TEMPORAL_PROGRESS={direction}:{done}/{total}", flush=True)
    temporal, temporal_recovered, temporal_policy, temporal_anchors, temporal_support = recover_video(
        VIDEO, before_flow, neural_accepted, detections, KEYPOINTS, MODELS, DEVICE, ARENA,
        progress=temporal_progress)
    selected[temporal_recovered] = temporal[temporal_recovered]
    sources[temporal_recovered] = "temporal_tracker"
    reasons[temporal_recovered & neural_accepted] = "temporal_disagreement_pending_review"
    reasons[temporal_recovered & ~neural_accepted] = "temporal_estimate_pending_review"
    recovered |= temporal_recovered
    accepted = neural_accepted | recovered
    policy = {**policy, "version": "pose-consensus-temporal-4", "continuity": continuity["policy"],
              "temporal": temporal_policy,
              "coverage": coverage_summary(accepted, recovered, KEYPOINTS, fps)}
    refined = frame_df.copy()
    for item in refined.columns:
        if item[-2] in KEYPOINTS and item[-1] in ("x", "y", "likelihood"):
            refined[item] = selected[:, KEYPOINTS.index(item[-2]), ("x", "y", "likelihood").index(item[-1])]
    with (OUTPUT / "pose_refinement.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=["frame_index", "keypoint", "raw_x_px", "raw_y_px", "raw_likelihood",
                                                  "selected_x_px", "selected_y_px", "selected_likelihood",
                                                  "tracking_accepted", "tracking_reason", "agreeing_views", "pose_source",
                                                  "flow_anchor_before", "flow_anchor_after", "flow_max_fb_error_px",
                                                  "temporal_anchor_frame", "temporal_image_support"])
        writer.writeheader()
        for index in range(len(detections)):
            for joint, part in enumerate(KEYPOINTS):
                writer.writerow({"frame_index": index, "keypoint": part,
                          "raw_x_px": raw[index, joint, 0], "raw_y_px": raw[index, joint, 1],
                          "raw_likelihood": raw[index, joint, 2],
                          "selected_x_px": selected[index, joint, 0], "selected_y_px": selected[index, joint, 1],
                          "selected_likelihood": selected[index, joint, 2],
                          "tracking_accepted": bool(accepted[index, joint]), "tracking_reason": reasons[index, joint],
                          "agreeing_views": int(votes[index, joint]), "pose_source": sources[index, joint],
                          "flow_anchor_before": int(continuity["before"][index, joint]),
                          "flow_anchor_after": int(continuity["after"][index, joint]),
                          "flow_max_fb_error_px": continuity["error"][index, joint],
                          "temporal_anchor_frame": int(temporal_anchors[index, joint]),
                          "temporal_image_support": str(temporal_support[index, joint])})
    center = KEYPOINTS.index("mouse_center")
    policy.update({"acceptedKeypointCount": int((accepted & ~recovered).sum()),
                   "visualKeypointCount": int(accepted.sum()), "totalKeypointCount": int(accepted.size),
                   "rawCenterAboveLikelihoodThreshold": int((raw[:, center, 2] >= FC_THRESHOLD).sum()),
                   "acceptedCenterFrames": int((accepted[:, center] & ~recovered[:, center]).sum()),
                   "visualCenterFrames": int(accepted[:, center].sum())})
    return refined, {"accepted": accepted, "reasons": reasons, "sources": sources, "policy": policy,
                     "original": before_flow, "original_reasons": before_flow_reasons}


def export_canonical(frame_df, detections, fps, width, height, refinement=None):
    rows = []
    points = {part: tuple(column(frame_df, part, coordinate) for coordinate in ("x", "y", "likelihood"))
              for part in KEYPOINTS}
    for frame in range(len(detections)):
        detection = detections[frame]
        bbox = (detection["x"], detection["y"], detection["w"], detection["h"]) if detection["observed"] else ("", "", "", "")
        for joint, (bodypart, (xs, ys, likelihoods)) in enumerate(points.items()):
            x, y, likelihood = xs[frame], ys[frame], likelihoods[frame]
            valid = detection["observed"] and all(math.isfinite(value) for value in (x, y, likelihood)) and 0 <= x < width and 0 <= y < height
            status = "valid" if valid and likelihood >= FC_THRESHOLD else "low_confidence" if valid else "missing"
            accepted = valid and status == "valid"
            reason = ""
            if refinement is not None:
                accepted = accepted and bool(refinement["accepted"][frame, joint])
                reason = str(refinement["reasons"][frame, joint])
                if valid and not accepted:
                    status = "jump" if reason == "temporal_spike" else "low_confidence"
            recovered = refinement is not None and refinement["sources"][frame, joint] in ("optical_flow", "temporal_tracker")
            if recovered:
                status = "low_confidence"  # Flow is never a new measured neural observation.
            rows.append([frame, frame / fps, "animal_1", bodypart, x if valid else "", y if valid else "",
                         max(0., min(1., likelihood)) if math.isfinite(likelihood) else 0., status,
                         "unknown", bbox[0], bbox[1], bbox[2], bbox[3], "recovered" if recovered else "detected"])
            if refinement is not None:
                rows[-1].extend([str(accepted).lower(), reason, refinement["policy"]["version"]])
                if recovered:
                    rx, ry, score = refinement["original"][frame, joint]
                    raw_visible = (detection["observed"] and np.isfinite([rx, ry, score]).all()
                                   and 0 <= rx < width and 0 <= ry < height)
                    raw_status = ("jump" if refinement["original_reasons"][frame, joint] == "temporal_spike"
                                  else "low_confidence") if raw_visible else "missing"
                    rows[-1].extend([rx if raw_visible else "", ry if raw_visible else "",
                                     max(0., min(1., score)) if math.isfinite(score) else 0.,
                                     raw_status, "unknown", "detected"])
                else:
                    rows[-1].extend([""]*6)
    header = ["frame_index", "timestamp_sec", "animal_id", "keypoint", "x_px", "y_px", "likelihood",
              "status", "spatial_region", "bbox_x", "bbox_y", "bbox_width", "bbox_height", "source"]
    if refinement is not None:
        header.extend(["tracking_accepted", "tracking_reason", "processing_version"])
        header.extend(["raw_x_px", "raw_y_px", "raw_likelihood", "raw_status", "raw_spatial_region", "raw_source"])
    canonical_path = OUTPUT / "canonical_pose.csv"
    with canonical_path.open("w", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(header)
        writer.writerows(rows)
    if Path(CSV_PATH) != canonical_path:
        Path(CSV_PATH).write_bytes(canonical_path.read_bytes())


def export_quality_and_filtered(frame_df, detections, fps, refinement=None, raw_df=None):
    filtered_rows = []
    quality_rows = []
    for joint, bodypart in enumerate(KEYPOINTS):
        values = list(zip(column(frame_df, bodypart, "x"),
                          column(frame_df, bodypart, "y"),
                          column(frame_df, bodypart, "likelihood")))
        trusted = [point if refinement is None or (refinement["accepted"][frame, joint]
                   and refinement["sources"][frame, joint] not in ("optical_flow", "temporal_tracker"))
                   else (np.nan, np.nan, point[2]) for frame, point in enumerate(values)]
        smoothed = filtered(trusted)
        original = values if raw_df is None else list(zip(*(column(raw_df, bodypart, c) for c in ("x", "y", "likelihood"))))
        for frame, (raw, final) in enumerate(zip(original, smoothed)):
            rx, ry, likelihood = raw
            fx, fy, _ = final
            recovered = refinement is not None and refinement["sources"][frame, joint] in ("optical_flow", "temporal_tracker")
            if recovered:
                # Display the image estimate, but never feed it into the median
                # of neighbouring measured points or label that median valid.
                fx, fy, _ = values[frame]
                if not np.isfinite([fx, fy]).all():
                    fx = fy = None
            filtered_rows.append({
                "frame_index": frame, "keypoint": bodypart,
                "raw_x_px": rx if math.isfinite(rx) else "",
                "raw_y_px": ry if math.isfinite(ry) else "",
                "raw_likelihood": likelihood if math.isfinite(likelihood) else 0.,
                "likelihood": final[2] if math.isfinite(final[2]) else 0.,
                "filtered_x_px": "" if fx is None else fx,
                "filtered_y_px": "" if fy is None else fy,
                "filtered_status": "low_confidence" if fx is not None and recovered else "valid" if fx is not None else "missing",
                "source": "recovered" if recovered else "detected",
            })
    reference = column(frame_df, "mouse_center", "likelihood") if "mouse_center" in KEYPOINTS else None
    for frame, detection in enumerate(detections):
        flags = list(filter(None, detection.get("quality_flags", "").split(";")))
        if not detection["observed"]:
            flags.append("sem_bbox")
        if reference is None:
            flags.append("centro_nao_confiavel")
        else:
            likelihood = reference[frame]
            if not math.isfinite(likelihood) or likelihood < FC_THRESHOLD:
                flags.append("centro_nao_confiavel")
        if refinement is not None:
            center = KEYPOINTS.index("mouse_center")
            if not refinement["accepted"][frame, center] and "centro_nao_confiavel" not in flags:
                flags.append("centro_nao_confiavel")
            if refinement["sources"][frame, center] in ("optical_flow", "temporal_tracker"):
                flags.append("centro_recuperado_revisar")
            flags.extend(sorted(set(str(r) for r in refinement["reasons"][frame] if r)))
        quality_rows.append({
            "frame_index": frame, "timestamp_sec": frame / fps,
            "observed": detection["observed"], "quality_flags": ";".join(flags),
        })
    pd.DataFrame(filtered_rows).to_csv(OUTPUT / "pose_filtered.csv", index=False)
    pd.DataFrame(quality_rows).to_csv(OUTPUT / "qc_by_frame.csv", index=False)


def main():
    phase("Inicializando pipeline de rastreamento")
    local_progress("model_setup")
    if MODEL_BUNDLE_ID not in ("wistar_df_v1", "wistar_df_v2"):
        raise RuntimeError("Modelo de análise desconhecido")
    layered_active = MODEL_BUNDLE_ID == "wistar_df_v2" and LAYERED_OFT
    for filename, expected in (("best_detector.pth", EXPECTED_DETECTOR_SHA256),
                               ("snapshot-hrnet_w32-001.pt", EXPECTED_POSE_SHA256),
                               ("pytorch_config.yaml", EXPECTED_CONFIG_SHA256)):
        if layered_active and filename != "best_detector.pth":
            continue
        if sha256(MODELS / filename) != expected:
            raise RuntimeError(f"Integridade do modelo inválida: {filename}")
    if DEVICE.type != "cuda" and LOCAL_PROGRESS is None:
        raise RuntimeError("O rastreamento requer CUDA")
    if DEVICE.type == "cpu":
        torch.set_num_threads(min(8, os.cpu_count() or 1))
    OUTPUT.mkdir(parents=True, exist_ok=True)
    if layered_active:
        from layer_video import capture as open_video
        capture = open_video(VIDEO,globals().get("LAYERED_FFMPEG"),globals().get("LAYERED_FFPROBE"))
    else:
        capture = cv2.VideoCapture(VIDEO)
    width, height = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH)), int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
    capture.release()
    if ARENA and (ARENA.get("videoWidth") != width or ARENA.get("videoHeight") != height):
        raise RuntimeError("A ROI foi calibrada em uma resolução diferente do vídeo")
    if layered_active:
        from oft_layered_pipeline import cached_detector, detector_identity, run as run_layers
        phase("Camada 1/4 · localizando o animal")
        identity = detector_identity(VIDEO, ARENA, EXPECTED_DETECTOR_SHA256, __file__)
        detections, _, count, fps, width, height = cached_detector(
            OUTPUT, identity, lambda: run_detector(VIDEO, arena_mask(width, height, ARENA)))
        phase("Camadas 2–4 · silhueta, orientação e rearing")
        def layer_progress(done,total):
            local_progress("pose",done,total)
            print(f"BEHAVETRACKER_POSE_REFINEMENT_PROGRESS={done}/{total}",flush=True)
        run_layers(VIDEO, detections, OUTPUT, ARENA, fps, width, height,
            model_directory=globals().get("LAYERED_REARING_MODEL_DIRECTORY", OUTPUT/"rearing_model"),
            ffmpeg=globals().get("LAYERED_FFMPEG"),ffprobe=globals().get("LAYERED_FFPROBE"),progress=layer_progress)
        canonical = OUTPUT/"canonical_pose.csv"
        if Path(CSV_PATH) != canonical:
            Path(CSV_PATH).write_bytes(canonical.read_bytes())
        Path(str(CSV_PATH)+".complete").write_text("complete",encoding="utf-8")
        phase("Camadas concluídas; estimativas e propostas identificadas para revisão")
        return
    if OFT_PRECISION:
        from hybrid.temporal_assets import prepare_assets
        phase("Verificando integridade do modelo de acompanhamento temporal")
        prepare_assets(MODELS)
    phase("Preparando máscara da arena")
    mask = arena_mask(width, height, ARENA)
    phase("Executando detector Wistar")
    local_progress("tracking", 0)
    detections, contexts, count, fps, width, height = run_detector(VIDEO, mask)
    phase("Executando HRNet adaptada")
    local_progress("pose")
    pose = pose_dataframe(VIDEO, contexts, count)
    raw_pose = pose
    refinement = None
    if OFT_PRECISION:
        phase("Conferindo poses com rotações, contraste e contexto; rejeitando outliers")
        pose, refinement = refine_pose(raw_pose, detections, fps)
    phase("Calculando controle de qualidade e filtro F+C")
    local_progress("quality")
    export_quality_and_filtered(pose, detections, fps, refinement=refinement, raw_df=raw_pose)
    phase("Gerando CSV canônico")
    export_canonical(pose, detections, fps, width, height, refinement=refinement)
    canonical_path = Path(CSV_PATH)
    if not canonical_path.is_file() or canonical_path.stat().st_size == 0:
        raise RuntimeError("O CSV canônico não foi gerado")
    phase("Gerando manifesto")
    manifest = {
        "schemaVersion": 1, "pipelineVersion": "hybrid-df-precision-6" if OFT_PRECISION else "hybrid-df-notebook-port-1",
        "engineId": "wistar_superanimal_hybrid_v1", "modelBundleId": MODEL_BUNDLE_ID,
        "detectorSha256": sha256(MODELS / "best_detector.pth"),
        "poseCheckpointSha256": sha256(MODELS / "snapshot-hrnet_w32-001.pt"),
        "sourceSha256": sha256(VIDEO), "frameCount": count, "fps": fps,
        "frameWidth": width, "frameHeight": height, "keypointCount": len(KEYPOINTS),
        "keypoints": KEYPOINTS,
        "detectorThreshold": DETECTOR_THRESHOLD, "bboxMargin": BBOX_MARGIN,
        "detectorSelection": {
            "roiOverlapMinimum": M4_MIN_ROI_OVERLAP,
            "minAreaFraction": .0004, "maxAreaFraction": .40,
            "continuityWeight": .48, "maxJumpFraction": .27,
            "floorOverlapWeight": .20 if OFT_PRECISION else .68, "floorAnchorBonus": .08 if OFT_PRECISION else .25,
            "ambiguityRankMargin": .10 if OFT_PRECISION else None,
            "initialAndReacquisitionThreshold": .65 if OFT_PRECISION else DETECTOR_THRESHOLD,
        },
        "detectorInput": {"minSize": 640, "maxSize": 1280,
                          "includeWalls": OFT_PRECISION or MODEL_BUNDLE_ID == "wistar_df_v1",
                          "retries": [{"mask": "floor", "minSize": 640, "maxSize": 1280},
                                      {"mask": "visible_arena", "minSize": 1280, "maxSize": 2048}] if OFT_PRECISION else []},
        "detectorBatchSize": LAST_DETECTOR_BATCH_SIZE,
        "poseLikelihoodThreshold": FC_THRESHOLD,
        "runtime": {"device": str(DEVICE), "torch": torch.__version__, "torchvision": torchvision.__version__,
                    "deepLabCut": version("deeplabcut"), "openCV": cv2.__version__},
        "artifacts": {"detections": "detections.csv", "poseRawCsv": "pose_raw.csv",
                      "poseRawH5": "pose_raw.h5", "poseFiltered": "pose_filtered.csv",
                      "quality": "qc_by_frame.csv", "canonical": "canonical_pose.csv"},
    }
    if refinement is not None:
        manifest["poseRefinement"] = refinement["policy"]
        manifest["artifacts"]["poseRefinement"] = "pose_refinement.csv"
    (OUTPUT / "run_manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    (OUTPUT / "canonical_pose.csv.complete").write_text("ok", encoding="utf-8")
    phase("Pipeline de rastreamento concluído")


if __name__ == "__main__":
    main()

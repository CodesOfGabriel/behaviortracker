"""Experimental OFT ResNet-50 D inference in the desktop CPU runtime."""

from collections import Counter
import json
from math import atan2, degrees, isfinite
from pathlib import Path
from time import perf_counter

import cv2 as cv
import numpy as np

from model_delivery import install_small_config, verified

MODEL_ID = "oft_resnet50_d"
POINTS = "nose", "head_midpoint", "neck", "mid_back", "tail_base"
SIDE = 256
THRESHOLD = .60
MEAN = np.asarray([.485, .456, .406], dtype=np.float32) * 255
RECIPROCAL_STD = np.reciprocal(np.asarray([.229, .224, .225], dtype=np.float32) * 255)


def load_manifest(path):
    manifest = json.loads(Path(path).read_text(encoding="utf-8"))
    if (manifest.get("modelId") != MODEL_ID or manifest.get("experimental") is not True
            or manifest.get("scientificValidation") != "pending" or manifest.get("protocols") != ["open_field"]
            or tuple(manifest.get("landmarks", ())) != POINTS or manifest.get("inputSize") != SIDE
            or manifest.get("threshold") != THRESHOLD or set(manifest.get("files", {})) != {"pose.onnx"}):
        raise ValueError("Contrato incompatível com ResNet-50 D.")
    return manifest


def install(manifest_path, cache, source):
    manifest = load_manifest(manifest_path)
    pin = manifest["files"]["pose.onnx"]
    cache = Path(cache)
    cache.mkdir(parents=True, exist_ok=True)
    target = cache/"pose.onnx"
    if not verified(target, pin["sizeBytes"], pin["sha256"]):
        if not source or not verified(source, pin["sizeBytes"], pin["sha256"]):
            raise ValueError("O aplicativo não encontrou o modelo ResNet-50 D certificado.")
        install_small_config(Path(source).read_bytes(), target, pin["sizeBytes"], pin["sha256"])
    data = Path(manifest_path).read_bytes()
    from hashlib import sha256
    install_small_config(data, cache/"manifest.json", len(data), sha256(data).hexdigest())


def install_localizer(source, target, manifest_path):
    pin = json.loads(Path(manifest_path).read_text(encoding="utf-8"))["files"]["localizer.onnx"]
    if not verified(source, pin["sizeBytes"], pin["sha256"]):
        raise ValueError("O aplicativo não encontrou o localizador certificado.")
    install_small_config(Path(source).read_bytes(), target, pin["sizeBytes"], pin["sha256"])


def native_crop(image, box):
    bounds = np.asarray([box[key] for key in ("x", "y", "width", "height")], dtype=np.float32)
    if not np.isfinite(bounds).all() or min(bounds[2:]) <= 0:
        raise ValueError("Caixa corporal inválida.")
    anchor = bounds[:2] + bounds[2:]*np.float32(.5)
    radius = max(bounds[2:])*np.float32(.5)
    left, top = np.rint(anchor-radius).astype(int)
    right, bottom = np.rint(anchor+radius).astype(int)
    h, w = image.shape[:2]
    x0, x1, y0, y1 = max(left, 0), min(right, w), max(top, 0), min(bottom, h)
    if x1 <= x0 or y1 <= y0:
        raise ValueError("Caixa corporal fora da imagem.")
    patch = cv.copyMakeBorder(image[y0:y1, x0:x1], y0-top, bottom-y1, x0-left, right-x1, cv.BORDER_CONSTANT)
    patch = cv.resize(patch, (SIDE, SIDE), interpolation=cv.INTER_LINEAR)
    tensor = cv.cvtColor(patch, cv.COLOR_BGR2RGB).astype(np.float32)
    cv.subtract(tensor, (*map(float, MEAN), 0.), tensor)
    cv.multiply(tensor, (*map(float, RECIPROCAL_STD), 1.), tensor)
    return np.ascontiguousarray(tensor.transpose(2, 0, 1)), (int(left), int(top)), (
        (right-left)/SIDE, (bottom-top)/SIDE)


class Runtime:
    def __init__(self, cache, threads=4):
        import onnxruntime as ort

        root = Path(cache)
        self.manifest = load_manifest(root/"manifest.json")
        pin = self.manifest["files"]["pose.onnx"]
        model = root/"pose.onnx"
        if not verified(model, pin["sizeBytes"], pin["sha256"]) or ort.__version__ != self.manifest["runtimeVersion"]:
            raise ValueError("Runtime ou pesos ResNet-50 D incompatíveis com o modelo certificado.")
        self.digest = pin["sha256"]
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        self.session = ort.InferenceSession(str(model), opts, providers=["CPUExecutionProvider"])

    def infer(self, tensors):
        pose, = self.session.run(["pose"], {"images": np.stack(tensors)})
        if pose.shape != (len(tensors), len(POINTS), 3):
            raise ValueError("Formato das predições ResNet-50 D incompatível.")
        return pose


def decode(values, offset, scale, width, height):
    results = {}
    for i, name in enumerate(POINTS):
        raw = accepted = score = None
        reason = "no_body_crop"
        if values is not None:
            u, v, score = map(float, values[i])
            x, y = u * scale[0] + offset[0], v * scale[1] + offset[1]
            if not all(map(isfinite, (x, y, score))):
                score, reason = None, "nonfinite_model_output"
            else:
                raw = dict(x=x, y=y)
                if not (0 <= x < width and 0 <= y < height):
                    reason = "outside_source"
                elif not THRESHOLD <= score <= 1:
                    reason = "below_threshold"
                else:
                    accepted, reason = raw, None
        results[name] = dict(raw=raw, score=score, point=accepted,
                             state="observed" if accepted else "unknown", reason=reason)
    return results


def direction(landmarks):
    h, t = (landmarks[name]["point"] for name in ("head_midpoint", "tail_base"))
    if not h or not t or h == t:
        return dict(level=None, state="unknown", angleDeg=None, source=None, uncertainty="unknown")
    theta = degrees(atan2(h["y"]-t["y"], h["x"]-t["x"]))
    return dict(level=1, state="observed", angleDeg=theta, source="head_midpoint+tail_base", uncertainty="uncalibrated")


def in_arena_coordinates(landmarks, box, motion):
    inverse = cv.invertAffineTransform(np.asarray(motion, dtype=np.float64).reshape(2, 3))
    for observation in landmarks.values():
        for field in ("raw", "point"):
            if point := observation[field]:
                x, y = inverse @ (point["x"], point["y"], 1.)
                observation[field] = dict(x=float(x), y=float(y))
    x, y, w, h = (box[key] for key in ("x", "y", "width", "height"))
    corners = np.array([[x,y,1.], [x+w,y,1.], [x,y+h,1.], [x+w,y+h,1.]]) @ inverse.T
    left, top = corners.min(axis=0)
    width, height = corners.max(axis=0) - (left, top)
    return dict(x=float(left), y=float(top), width=float(width), height=float(height))


def run(request, root, frame_size, autorotate, reader, cancelled, progress, expected_frames):
    from arena_motion import align_frame
    from wistar_lab import SCHEMA, body_is_usable

    runtime = Runtime(request["oftResnetDDirectory"])
    localizer = None
    if localizer_model := request.get("oftLandmarkRegionModel"):
        from oft_landmark_region import Runtime as Localizer
        localizer = Localizer(localizer_model["path"], localizer_model["pin"])
    provenance = (dict(cropSource="learned_landmark_region_v1", localizerSha256=localizer_model["pin"]["sha256"])
                  if localizer is not None else {})
    target = root/"wistar-lab.jsonl"
    pending = target.with_suffix(".tmp")
    w, h = frame_size
    capture = reader(request["video"], request["ffmpeg"], w, h, autorotate=autorotate)
    counters, timing = Counter(), Counter()
    batch = []
    started = perf_counter()

    def emit(output):
        ready = [row for row in batch if row[1] is not None]
        before = perf_counter()
        poses = iter(runtime.infer([row[1] for row in ready]) if ready else ())
        timing["inference"] += perf_counter()-before
        counters["inferredCrops"] += len(ready)
        before = perf_counter()
        for sample, tensor, offset, scale, crop_source in batch:
            landmarks = decode(next(poses) if tensor is not None else None, offset, scale, w, h)
            crop_box = dict(x=offset[0], y=offset[1], width=scale[0]*SIDE, height=scale[1]*SIDE) if tensor is not None else None
            if crop_source == "learned_landmark_region_v1" and (motion := sample.get("arenaToVideo")):
                crop_box = in_arena_coordinates(landmarks, crop_box, motion)
            orientation = direction(landmarks)
            counters.update(name for name, point in landmarks.items() if point["state"] == "observed")
            counters[orientation["state"]] += 1
            record = dict(schemaVersion=SCHEMA, frameIndex=sample["frameIndex"], timestampSec=sample["timestampSec"],
                          modelId=MODEL_ID, modelVersion=runtime.manifest["modelVersion"], modelSha256=runtime.digest,
                          region=sample.get("spatialRegion", "unknown"), trackingBox=sample.get("bbox"),
                          anatomicalSearchBox=crop_box, landmarks=landmarks, orientation=orientation, skeleton=None,
                          predictionBackend="CPU (ONNX)", metricEligibility={"anatomy": False, "locomotion": "from_body_track"},
                          experimental=True, **provenance)
            if crop_source == "observed_body_fallback":
                record["cropSource"] = crop_source
            output.write(json.dumps(record, allow_nan=False, separators=(",", ":"))+"\n")
        batch.clear()
        timing["postProcessingAndExport"] += perf_counter()-before

    try:
        with (root/"samples.jsonl").open(encoding="utf-8") as samples, pending.open("w", encoding="utf-8") as output:
            index = 0
            for index, line in enumerate(samples, 1):
                if cancelled():
                    raise InterruptedError("Análise anatômica cancelada.")
                sample = json.loads(line)
                before = perf_counter()
                frame = next(capture, None)
                timing["decode"] += perf_counter()-before
                if frame is None or sample["frameIndex"] != index-1:
                    raise ValueError("Anatomia e tracking têm números de quadro diferentes.")
                tensor = offset = scale = None
                crop_source = None
                if localizer is not None and sample.get("reason") != "camera_shift":
                    before = perf_counter()
                    box, _ = localizer.predict(frame, request["config"]["arena"], sample.get("arenaToVideo"))
                    timing["localization"] += perf_counter()-before
                    if box is not None:
                        before = perf_counter()
                        tensor, offset, scale = native_crop(frame, box)
                        timing["crop"] += perf_counter()-before
                        crop_source = "learned_landmark_region_v1"
                if tensor is None and body_is_usable(sample) and (localizer is None or (
                    sample.get("source") == "segmented" and sample.get("trackingAccepted") is True
                    and (sample.get("localQuality") or {}).get("identity") != "unverified"
                    and sample.get("reason") not in {"occluded", "animal_removed"}
                )):
                    before = perf_counter()
                    if motion := sample.get("arenaToVideo"):
                        frame = align_frame(frame, motion, (w, h))
                    tensor, offset, scale = native_crop(frame, sample["bbox"])
                    timing["crop"] += perf_counter()-before
                    if localizer is not None:
                        crop_source = "observed_body_fallback"
                        counters["fallbackBodyCrops"] += 1
                batch.append((sample, tensor, offset, scale, crop_source))
                if len(batch) == 4:
                    emit(output)
                    if index % 24 == 0:
                        progress(index)
            if batch:
                emit(output)
            if not index or index != expected_frames or next(capture, None) is not None:
                raise ValueError("Anatomia e tracking têm números de quadro diferentes.")
        pending.replace(target)
    finally:
        capture.close()
        pending.unlink(missing_ok=True)
    if not provenance:
        provenance = dict(cropSource="Observed OpenCV tracking box")
    return dict(modelId=MODEL_ID, modelVersion=runtime.manifest["modelVersion"], modelSha256=runtime.digest, frames=index,
                counts=dict(counters), stageSeconds=dict(timing), elapsedSec=perf_counter()-started, cpuThreads=4,
                batchSize=4, backend="CPU (ONNX)", experimental=True, anatomicalMetricsValid=False,
                **provenance)

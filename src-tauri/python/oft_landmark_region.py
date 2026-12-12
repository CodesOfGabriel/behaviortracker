"""The learned OFT landmark-region localizer for the desktop CPU runtime."""

from math import exp
from pathlib import Path

import cv2 as cv
import numpy as np

from arena import visible_open_field_polygons
from model_delivery import verified

WIDTH, HEIGHT, STRIDE = 256, 144, 8
THRESHOLD = .50
BOX_FIELDS = ("x", "y", "width", "height")


def prepare(image):
    rgb = cv.cvtColor(cv.resize(image, (WIDTH, HEIGHT), interpolation=cv.INTER_AREA), cv.COLOR_BGR2RGB)
    return np.ascontiguousarray(rgb.transpose(2, 0, 1), dtype=np.float32) / np.float32(255)


def decode(output, dimensions):
    heatmap = output[0]
    if not np.isfinite(output).all():
        raise ValueError("Saída inválida do localizador de Campo Aberto.")
    y, x = np.unravel_index(heatmap.argmax(), heatmap.shape)
    confidence = 1 / (1 + exp(-max(-80., float(heatmap[y, x]))))
    if confidence < THRESHOLD:
        return None, confidence
    u, v, w, h = 1 / (1 + np.exp(-np.clip(output[1:, y, x], -80, 80)))
    width, height = dimensions
    cx, cy = (int(x)+float(u))*STRIDE/WIDTH*width, (int(y)+float(v))*STRIDE/HEIGHT*height
    half_w, half_h = float(w)*width/2, float(h)*height/2
    left, right = max(0., cx-half_w), min(width, cx+half_w)
    top, bottom = max(0., cy-half_h), min(height, cy+half_h)
    return dict(zip(BOX_FIELDS, (left, top, right-left, bottom-top))), confidence


def encloses(arena, motion, dimensions, box):
    if motion is not None:
        affine = np.asarray(motion).reshape(2, 3)
        arena = {name: [dict(x=float(u), y=float(v)) for u, v in
                        np.asarray([(p["x"], p["y"]) for p in points]) @ affine[:, :2].T + affine[:, 2]]
                 for name, points in arena.items() if name in ("cornersPx", "rimCornersPx") and points}
    roi, _ = visible_open_field_polygons(arena, *dimensions)
    center = box["x"]+box["width"]/2, box["y"]+box["height"]/2
    return roi is not None and cv.pointPolygonTest(roi, center, False) >= 0


class Runtime:
    def __init__(self, path, pin):
        import onnxruntime as ort

        path = Path(path)
        if not verified(path, pin["sizeBytes"], pin["sha256"]):
            raise ValueError("Modelo do localizador de Campo Aberto incompatível.")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = opts.inter_op_num_threads = 1
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        self.session = ort.InferenceSession(str(path), opts, providers=["CPUExecutionProvider"])

    def predict_region(self, image):
        """Return the frozen model's proposal before applying protocol geometry."""
        output, = self.session.run(["region"], {"images": prepare(image)[None]})
        if output.shape != (1, 5, HEIGHT//STRIDE, WIDTH//STRIDE):
            raise ValueError("Formato da saída do localizador de Campo Aberto incompatível.")
        return decode(output[0], (image.shape[1], image.shape[0]))

    def predict(self, image, arena, motion=None):
        dimensions = image.shape[1], image.shape[0]
        box, score = self.predict_region(image)
        if box is not None and (min(box["width"], box["height"]) <= 0 or not encloses(arena, motion, dimensions, box)):
            return None, score
        return box, score

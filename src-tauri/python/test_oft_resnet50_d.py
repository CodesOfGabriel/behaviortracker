import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from oft_resnet50_d import run


class LearnedCropFallbackTests(unittest.TestCase):
    def test_learned_crop_wins_and_only_observed_bodies_get_a_fallback(self):
        box = dict(x=12, y=18, width=30, height=30)
        learned_box = dict(x=8, y=8, width=20, height=20)
        samples = [dict(frameIndex=i, timestampSec=i/24, bbox=box, source="segmented", status="valid",
                        trackingAccepted=i < 2) for i in range(3)]
        samples[1].update(status="low_confidence", localQuality=dict(tracking="observed", geometry="boundary", identity="consistent"))
        samples[2].update(status="missing", reason="researcher_intervention")
        request = dict(video="video.mp4", ffmpeg="ffmpeg", config=dict(arena={}), oftResnetDDirectory="models",
                       oftLandmarkRegionModel=dict(path="localizer.onnx", pin=dict(sha256="localizer")))
        detected = iter([(learned_box, .9), (None, .2), (None, .2)])
        pose = SimpleNamespace(infer=lambda inputs: np.tile([128., 128., .9], (len(inputs), 5, 1)),
                               digest="pose", manifest=dict(modelVersion="test"))
        with TemporaryDirectory() as tmp, patch("oft_resnet50_d.Runtime", return_value=pose), \
             patch("oft_landmark_region.Runtime", return_value=SimpleNamespace(predict=lambda *_: next(detected))):
            root = Path(tmp)
            (root/"samples.jsonl").write_text("".join(json.dumps(s)+"\n" for s in samples), encoding="utf-8")
            result = run(request, root, (64, 64), False,
                         lambda *args, **kwargs: (np.zeros((64, 64, 3), np.uint8) for _ in samples),
                         lambda: False, lambda _: None, len(samples))
            rows = [json.loads(line) for line in (root/"wistar-lab.jsonl").read_text(encoding="utf-8").splitlines()]

        self.assertEqual(result["counts"]["fallbackBodyCrops"], 1)
        self.assertEqual(rows[0]["cropSource"], "learned_landmark_region_v1")
        self.assertEqual(rows[0]["anatomicalSearchBox"], learned_box)
        self.assertEqual(rows[1]["cropSource"], "observed_body_fallback")
        self.assertEqual(rows[1]["anatomicalSearchBox"], box)
        self.assertEqual(rows[1]["localizerSha256"], "localizer")
        self.assertIsNone(rows[2]["anatomicalSearchBox"])
        self.assertEqual(rows[2]["landmarks"]["nose"]["state"], "unknown")

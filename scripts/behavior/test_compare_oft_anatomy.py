import csv
import json
from pathlib import Path
import tempfile
import unittest

import numpy as np

from compare_oft_anatomy import (
    digest, landmarks_in_baseline, load_baseline, observed_box, pose_boxes, read_reference,
    smooth_landmarks, statistics,
)


def sample(index, timestamp, **fields):
    return dict(frameIndex=index, timestampSec=timestamp, oftLayers={"visualization": None}, **fields)


class AnatomyComparisonTest(unittest.TestCase):
    def test_alignment_rejects_wrong_sha_and_pts(self):
        with tempfile.TemporaryDirectory() as folder:
            samples = Path(folder) / "samples.jsonl"
            manifest = Path(folder) / "layer_manifest.json"
            samples.write_text(json.dumps(sample(0, 0)) + "\n", encoding="utf-8")
            manifest.write_text(json.dumps(dict(samplesSha256=digest(samples), frameCount=1,
                                               identity={"sourceSha256": "source"})), encoding="utf-8")
            self.assertEqual(len(load_baseline(samples, manifest, "source", [0])[0]), 1)
            with self.assertRaisesRegex(ValueError, "PTS"):
                load_baseline(samples, manifest, "source", [.05])
            with self.assertRaisesRegex(ValueError, "outro"):
                load_baseline(samples, manifest, "different", [0])
            samples.write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "amostras"):
                load_baseline(samples, manifest, "source", [0])

    def test_uses_observed_crops_only(self):
        box = dict(x=10, y=15, width=30, height=20)
        row = sample(0, 0, bbox=box, detectorBox=box, source="segmented", contour=[{}])
        self.assertEqual(observed_box(row, "local", 100, 100), (6, 12, 38, 26))
        self.assertEqual(observed_box(row, "colab", 100, 100), (10, 15, 30, 20))
        row.update(source="predicted", detectorBox=None)
        self.assertIsNone(observed_box(row, "local", 100, 100))
        self.assertIsNone(observed_box(row, "colab", 100, 100))

    def test_projects_registered_landmarks_and_crops_to_the_source_frame(self):
        box = dict(x=10, y=15, width=30, height=20)
        row = sample(0, 0, bbox=box, detectorBox=box, source="segmented", contour=[{}],
                     arenaToVideo=[0, -1, 65, 1, 0, -13])
        row["oftLayers"]["visualization"] = {"head": {"x": 25, "y": 20}, "supportScore": .8}
        points = landmarks_in_baseline(row)
        self.assertEqual(points["head_midpoint"], (45, 12, .8, "silhouette_inference"))
        self.assertEqual(observed_box(row, "local", 100, 100, 0), (30, 0, 20, 27))
        self.assertEqual(observed_box(row, "colab", 100, 100), (30, 0, 20, 27))
        scored = statistics([row], [points], {0: {"head_midpoint": ("visible", (45, 12))}},
                            [observed_box(row, "local", 100, 100, 0)])
        self.assertEqual(scored["points"]["head_midpoint"]["medianErrorPx"], 0)
        self.assertEqual(scored["points"]["head_midpoint"]["visibleOutsideCrop"], 0)

    def test_short_gaps_are_estimated_and_stop_at_occlusion_and_cuts(self):
        times = [.0, .05, .1, .15, .2, .25, .9, .95, 1.]
        rows = [sample(i, t, reason="occluded" if i == 3 else "") for i, t in enumerate(times)]
        raw = [{} for _ in rows]
        boxes = [None for _ in rows]
        for i in (0, 2, 4, 5, 7):
            raw[i]["head_midpoint"] = (float(i), 5., .95, "model_prediction")
            boxes[i] = (0, 0, 10, 10)
        filtered = smooth_landmarks(rows, raw, boxes)
        self.assertEqual(filtered[1]["head_midpoint"], (1., 5., None, "estimated"))
        for index in (3, 6, 8):
            self.assertEqual(filtered[index], {})
        self.assertEqual(raw[1], {})

    def test_short_gap_pose_crops_keep_provenance_and_respect_hard_gaps(self):
        def observed(index, timestamp, x):
            return sample(index, timestamp, source="segmented", contour=[{}],
                          bbox=dict(x=x, y=15, width=30, height=20))

        rows = [observed(0, .0, 10), sample(1, .05), observed(2, .1, 20),
                sample(3, .15, reason="occluded"), observed(4, .2, 20), sample(5, .25)]
        boxes = pose_boxes(rows, "local", 100, 100, False, .25, True)
        self.assertEqual(boxes[1], ((2, 10, 56, 30), "neighbor_union"))
        self.assertEqual(boxes[3], (None, "blocked"))
        self.assertEqual(boxes[5], (None, "missing"))
        self.assertEqual(pose_boxes(rows, "local", 100, 100, False, .25, False)[1], (None, "missing"))

    def test_swaps_and_coverage_require_paired_visible_reference(self):
        rows = [sample(i, i*.1) for i in range(4)]
        human_pose = {"head_midpoint": ("visible", (10, 10)), "tail_base": ("visible", (30, 10))}
        reference = {i: human_pose for i in (0, 1, 3)}
        reference[2] = {"head_midpoint": ("occluded", None)}
        swapped = {"head_midpoint": (30, 10, .9, "model_prediction"),
                   "tail_base": (10, 10, .9, "model_prediction")}
        estimated = {"head_midpoint": (30, 10, None, "estimated")}
        metrics = statistics(rows, [swapped, swapped, estimated, estimated], reference,
                             [(0, 0, 40, 40), (0, 0, 40, 40), None, None])
        self.assertEqual(metrics["swapFrames"], 2)
        self.assertEqual(metrics["comparableFrames"], 2)
        self.assertEqual(metrics["swapEpisodes"][0]["durationSecondsLowerBound"], .1)
        head = metrics["points"]["head_midpoint"]
        self.assertEqual(head["estimatedOnOccluded"], 1)
        self.assertEqual(head["visibleWithoutCrop"], 1)
        self.assertEqual(head["coverage"], 2/3)
        self.assertEqual(head["medianErrorPx"], 20)

    def test_accepts_only_frame_aligned_approved_human_annotations(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "reference.csv"
            row = dict(keypoint="head_midpoint", status="approved", annotation_source="human", video_sha256="source",
                       reviewer_id="R2", annotator_id="R1", frame_index=1, timestamp_sec=.05,
                       visibility="visible", x_px=10, y_px=15, animal_id="A1")

            def write():
                with path.open("w", encoding="utf-8", newline="") as stream:
                    writer = csv.DictWriter(stream, fieldnames=list(row))
                    writer.writeheader()
                    writer.writerow(row)

            write()
            self.assertEqual(read_reference(path, "source", np.array([0, .05]), (100, 100), None),
                             {1: {"head_midpoint": ("visible", (10, 15))}})
            row.update(timestamp_sec=.06)
            write()
            with self.assertRaisesRegex(ValueError, "PTS"):
                read_reference(path, "source", [0, .05], (100, 100), None)
            row.update(timestamp_sec=.05, annotation_source="automatic")
            write()
            with self.assertRaisesRegex(ValueError, "humana"):
                read_reference(path, "source", [0, .05], (100, 100), None)


if __name__ == "__main__":
    unittest.main()

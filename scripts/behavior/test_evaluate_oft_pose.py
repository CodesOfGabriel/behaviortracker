import unittest

from evaluate_oft_pose import evaluate, paired_spatial
from benchmark_oft_pose_cohort import animal_points, macro


def candidate(x, y, score):
    return {"x_px": str(x), "y_px": str(y), "score": str(score)}


class EvaluateOftPoseTest(unittest.TestCase):
    def test_emission_is_separate_from_human_coverage_and_paired_swaps(self):
        head, tail = "head_midpoint", "tail_base"
        crop = {0: (0, 0, 100, 100), 1: (0, 0, 100, 100)}
        raw = {(0, head): candidate(80, 10, .9), (0, tail): candidate(10, 10, .9),
               (1, head): candidate(10, 10, .5)}
        labels = {(0, head): ("visible", (10, 10), {}), (0, tail): ("visible", (80, 10), {}),
                  (1, head): ("occluded", None, {})}
        curves, orientation, high = evaluate(raw, crop, (100, 100), labels, [.4, .8], .8, 20)
        head_curves = [r for r in curves if r["landmark"] == head]
        self.assertEqual([r["emitted"] for r in head_curves], [2, 1])
        self.assertEqual([r["human_occluded"] for r in head_curves], [1, 1])
        self.assertEqual([r["emitted_occluded"] for r in head_curves], [1, 0])
        self.assertEqual([r["visible_coverage"] for r in head_curves], [1, 1])
        self.assertEqual([r["mae_px"] for r in head_curves], [70, 70])
        self.assertEqual([r["swaps"] for r in orientation], [1, 1])
        self.assertEqual(len(high), 2)
        without_human, without_swaps, without_errors = evaluate(raw, crop, (100, 100), {}, [.8], .8, 20)
        self.assertTrue(all(r["mae_px"] is None for r in without_human))
        self.assertIsNone(without_swaps[0]["swaps"])
        self.assertEqual(without_errors, [])

    def test_paired_errors_use_common_visible_and_individual_thresholds(self):
        key = (0, "nose")
        labels = {key: ("visible", (10, 10), {})}
        before, after = {key: candidate(13, 14, .70)}, {key: candidate(11, 10, .55)}
        crop = {0: (0, 0, 40, 40)}
        self.assertEqual(paired_spatial(before, after, crop, labels, (40, 40), .6, .6), [])
        result = paired_spatial(before, after, crop, labels, (40, 40), .6, .5)
        self.assertEqual(result[0]["change_px"], -4)

    def test_macro_groups_repeated_recordings_and_keeps_missing_visible_points(self):
        video_rows = []
        for animal, frames, predictions in (("a", 3, 1), ("a", 2, 1), ("b", 1, 1)):
            labels = {(index, "nose"): ("visible", (10., 10.), {}) for index in range(frames)}
            tracking_boxes = {index: (0., 0., 30., 40.) if index < predictions else None for index in range(frames)}
            raw = {(index, "nose"): candidate(16, 10, .8) for index in range(predictions)}
            curves, _, _ = evaluate(raw, tracking_boxes, (100, 100), labels, [.5], .8, 20)
            nose = next(row for row in curves if row["landmark"] == "nose")
            video_rows.append(dict(animal_id=animal, candidate="candidate", **nose))
        animals = animal_points(video_rows)
        self.assertEqual(len(animals), 2)
        a = animals[0]
        self.assertEqual((a["recordings"], a["human_visible"], a["scored"]), (2, 5, 2))
        self.assertEqual((a["pck10"], a["pck_body10"]), (.4, 0.))
        estimates = macro(animals, ("candidate", "landmark"), ("visible_coverage", "mae_px"))[0]["metrics"]
        self.assertEqual(estimates["visible_coverage"], dict(mean=.7, animals=2))
        self.assertEqual(estimates["mae_px"], dict(mean=6., animals=2))


if __name__ == "__main__":
    unittest.main()

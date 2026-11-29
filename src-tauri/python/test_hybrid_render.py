import sys
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from hybrid_render import REGIONS, draw_panel, floor_speed_pairs, image_displacement_series, immobility_flags, locomotor_series, smooth_series, visual_point


def center(frame, x, score=.9, status="valid"):
    return {"frame_index": str(frame), "keypoint": "mouse_center", "x_px": str(x),
            "y_px": "10", "likelihood": str(score), "status": status}


class PerspectiveResult:
    def __init__(self, point):
        self.point = point

    def __getitem__(self, index):
        assert index == (0, 0)
        return self.point


class HybridRenderTests(unittest.TestCase):
    def test_wall_tracking_is_visible_but_never_creates_or_bridges_floor_speed_pairs(self):
        floor=dict(trackingAccepted=True,localQuality=dict(tracking="observed",geometry="floor"))
        wall=dict(trackingAccepted=True,localQuality=dict(tracking="observed",geometry="wall_projection"))
        uncertain=dict(trackingAccepted=True,localQuality=dict(tracking="uncertain",geometry="floor"))
        rows=[floor,floor,wall,floor,floor,uncertain,floor,floor]
        self.assertEqual(floor_speed_pairs([None,4,8,10,12,14,16,18],rows),[None,4,None,None,12,None,None,18])

    def test_image_displacement_uses_visible_boundary_boxes_without_filling_losses(self):
        rows = [dict(status="low_confidence", source="segmented", trackingAccepted=True,
                     localQuality={"tracking": "observed", "geometry": "boundary"},
                     bbox=dict(x=i*2, y=10, width=30, height=20)) for i in range(7)]
        rows[2]["trackingAccepted"] = False
        rows[5]["reason"] = "researcher_intervention"
        self.assertEqual(image_displacement_series(rows, [i*.25 for i in range(7)]),
                         [None, 8., None, None, 8., None, None])
        self.assertEqual(floor_speed_pairs([8.]*7, rows), [None]*7)

    def test_palette_covers_model_names(self):
        config = Path(__file__).resolve().parents[2] / "models/wistar_df_v2/pytorch_config.yaml"
        bodyparts = config.read_text().split("  bodyparts:\n", 1)[1].split("  unique_bodyparts:", 1)[0]
        names = [line.strip().removeprefix("- ") for line in bodyparts.splitlines() if line.strip()]
        self.assertEqual(len(names), 27)
        self.assertEqual(set(names), set(REGIONS))

    def test_visual_threshold_keeps_metric_threshold_separate(self):
        self.assertIsNotNone(visual_point(center(0, 10, .5, "low_confidence"), 100, 100))
        self.assertIsNone(visual_point(center(0, 10, .49), 100, 100))
        self.assertIsNone(visual_point(center(0, float("nan")), 100, 100))
        self.assertIsNone(visual_point(center(0, 110), 100, 100))

    def test_speed_uses_calibration_and_never_bridges_gaps(self):
        fake_numpy = types.SimpleNamespace(float32=lambda value: value)
        fake_cv2 = types.SimpleNamespace(
            getPerspectiveTransform=lambda source, destination: (source, destination),
            perspectiveTransform=lambda point, matrix: PerspectiveResult(
                (point[0][0][0] / 2, point[0][0][1] / 2)),
        )
        arena = {"cornersPx": [{"x": 0, "y": 0}, {"x": 200, "y": 0},
                               {"x": 200, "y": 200}, {"x": 0, "y": 200}],
                 "widthCm": 100, "heightCm": 100}
        rows = [[center(0, 10)], [center(1, 20)], [center(2, 30, .4, "low_confidence")],
                [center(3, 40)], [center(4, 50)]]
        with patch.dict(sys.modules, {"cv2": fake_cv2, "numpy": fake_numpy}):
            speed = locomotor_series(rows, [0, .25, .5, .75, 1], arena, 200, 200)
        self.assertEqual(speed, [None, 20, None, None, 20])
        self.assertEqual(smooth_series(speed, [0, .25, .5, .75, 1]), speed)

    def test_rejected_refined_points_are_not_drawn_even_at_high_likelihood(self):
        rejected = {**center(0, 10, .99), "tracking_accepted": "false"}
        self.assertIsNone(visual_point(rejected, 100, 100))
        self.assertIsNone(visual_point(center(0, 10, .99, "jump"), 100, 100))
        self.assertIsNotNone(visual_point({**rejected, "tracking_accepted": "true"}, 100, 100))
        self.assertIsNotNone(visual_point({**rejected, "tracking_accepted": ""}, 100, 100))

    def test_recovered_or_predicted_center_is_visible_but_never_a_measured_speed_pair(self):
        arena = {"cornersPx": [{"x": 0, "y": 0}, {"x": 100, "y": 0},
                               {"x": 100, "y": 100}, {"x": 0, "y": 100}],
                 "widthCm": 100, "heightCm": 100}
        for source in ("recovered", "predicted"):
            estimate = {**center(1, 20, .99), "source": source, "tracking_accepted": "true"}
            self.assertIsNotNone(visual_point(estimate, 100, 100))
            values = locomotor_series([[center(0, 10)], [estimate], [center(2, 30)], [center(3, 40)]],
                                      [0, .25, .5, .75], arena, 100, 100)
            self.assertEqual(values, [None, None, None, 40.])

    def test_immobility_requires_duration_and_resets_at_gap(self):
        values = [None, 1, 1, 1, None, 1, 1]
        times = [0, .25, .5, .75, 1, 1.25, 1.5]
        self.assertEqual(immobility_flags(values, times), [False, False, True, True, False, False, True])
        self.assertEqual(smooth_series([None, 4, 8, None, 10], times[:5]),
                         [None, 4, 6, None, 10])

    def test_chart_reveals_only_current_valid_segment(self):
        lines = []
        fake_cv2 = types.SimpleNamespace(
            FONT_HERSHEY_SIMPLEX=0, LINE_AA=0,
            rectangle=lambda *args: None, addWeighted=lambda *args: None,
            putText=lambda *args: None, circle=lambda *args: None,
            line=lambda frame, start, end, color, *args: lines.append(color),
        )

        class Frame:
            shape = (720, 1280, 3)

            def copy(self):
                return self

            def __getitem__(self, key):
                return self

            def __setitem__(self, key, value):
                pass

        times = [0, .25, .5, .75, 1]
        series = [None, 5, 6, None, 8]
        with patch.dict(sys.modules, {"cv2": fake_cv2}):
            draw_panel(Frame(), 1, times[1], 5, "wistar_df_v2", "animal_1", 2, .9,
                       series[1], series, times, False)
            self.assertEqual(lines.count((153, 211, 52)), 0)
            draw_panel(Frame(), 2, times[2], 5, "wistar_df_v2", "animal_1", 2, .9,
                       series[2], series, times, False)
            self.assertEqual(lines.count((153, 211, 52)), 1)
            draw_panel(Frame(), 4, times[4], 5, "wistar_df_v2", "animal_1", 2, .9,
                       series[4], series, times, False)
            self.assertEqual(lines.count((153, 211, 52)), 2)

    def test_empty_chart_explains_missing_calibration_or_missing_pairs(self):
        labels = []
        fake_cv2 = types.SimpleNamespace(
            FONT_HERSHEY_SIMPLEX=0, LINE_AA=0,
            rectangle=lambda *args: None, addWeighted=lambda *args: None,
            putText=lambda frame, label, *args: labels.append(label),
            circle=lambda *args: None, line=lambda *args: None,
        )

        class Frame:
            shape = (720, 1280, 3)

            def copy(self):
                return self

            def __getitem__(self, key):
                return self

            def __setitem__(self, key, value):
                pass

        with patch.dict(sys.modules, {"cv2": fake_cv2}):
            draw_panel(Frame(), 0, 0, 2, "wistar", "animal_1", 0, None,
                       None, [None, None], [0, .25], False, calibrated=False)
            self.assertIn("CALIBRACAO INDISPONIVEL", labels)
            labels.clear()
            draw_panel(Frame(), 0, 0, 2, "wistar", "animal_1", 0, None,
                       None, [None, None], [0, .25], False, calibrated=True)
            self.assertIn("SEM PARES VALIDOS NESTE TRECHO", labels)


if __name__ == "__main__":
    unittest.main()

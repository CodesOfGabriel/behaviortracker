import unittest

import cv2 as cv
import numpy as np

from fst_temporal_features import CylinderMotion


class CylinderMotionTests(unittest.TestCase):
    def setUp(self):
        self.roi = {"x": 200, "y": 100, "width": 80, "height": 120}
        self.motion = CylinderMotion(self.roi, (80, 120), .25)

    def observe(self, timestamp, x, y):
        frame = np.zeros((120, 80, 3), dtype=np.uint8)
        cv.rectangle(frame, (x, y), (x+20, y+30), (255, 255, 255), -1)
        cx, cy = 200+x, 100+y
        box = {"x": cx, "y": cy, "width": 20, "height": 30}
        contour = [dict(x=cx+dx, y=cy+dy) for dx, dy in [(0, 0), (20, 0), (20, 30), (0, 30)]]
        return self.motion.observation(timestamp, frame, "IN_TANK", box, contour, {"head_midpoint": (cx+10, cy+5)})

    def test_signed_motion_and_optional_anatomy_in_cylinder_coordinates(self):
        initial = self.observe(0., 15, 40)
        self.assertAlmostEqual(initial["centerX"], 25/80)
        self.assertIsNone(initial["temporal"])
        motion = self.observe(.1, 19, 34)["temporal"]
        self.assertAlmostEqual(motion["centerHorizontalVelocity"], .5)
        self.assertAlmostEqual(motion["centerUpwardVelocity"], .5)
        self.assertAlmostEqual(motion["anatomyVelocity"]["head_midpoint"][1], .5)
        self.assertGreater(motion["foreground"]["upwardFlow"], motion["foreground"]["downwardFlow"])

    def test_uncertain_and_missing_timestamps_break_temporal_links(self):
        self.observe(0., 15, 40)
        self.assertIsNone(self.motion.observation(.1, None, "UNCERTAIN", None, None))
        self.assertIsNone(self.observe(.2, 15, 40)["temporal"])
        self.assertIsNone(self.observe(.6, 15, 40)["temporal"])
        with self.assertRaises(ValueError):
            self.observe(.59, 15, 40)


if __name__ == "__main__":
    unittest.main()

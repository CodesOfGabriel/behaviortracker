import unittest

import numpy as np

from ram_rewards import RewardScan


def rectangle(x, y, width, height):
    return [dict(x=px, y=py) for px, py in ((x, y), (x + width, y), (x + width, y + height), (x, y + height))]


class RewardScanTests(unittest.TestCase):
    def scan(self, after, interaction=True):
        detector = RewardScan([{"id": 3, "polygonPx": rectangle(20, 20, 40, 40)}], rectangle(0, 0, 100, 100), 100, 100, 2)
        clean = np.full((100, 100, 3), 180, np.uint8)
        full = clean.copy()
        full[33:39, 35:41] = [30, 50, 90]
        for index in range(18):
            in_cup = 5 <= index <= 7 and interaction
            if index < 8:
                frame = full
            elif after == "empty":
                frame = clean
            elif after == "moved":
                frame = clean.copy()
                frame[33:39, 46:52] = [30, 50, 90]
            elif after == "exposure":
                frame = (full.astype(np.int16) + 15).astype(np.uint8)
            else:
                frame = clean if index < 10 else full
            second = index / 5
            box = dict(x=30, y=30, width=29, height=25) if in_cup else dict(x=70, y=70, width=20, height=20)
            detector.observe(detector.capture(frame, second), index, second, box)
        return detector.report()

    def test_reports_visible_change_interval_after_occlusion(self):
        result = self.scan("empty")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["assessedPotIds"], [3])
        self.assertEqual(result["suggestions"], [dict(potId=3, frameIndex=8, lastPresentSec=.8,
                                                       firstAbsentSec=1.6, supportedUntilSec=2.2)])

    def test_rejects_transient_changes_moving_food_and_lighting(self):
        for after in ("transient", "moved", "exposure"):
            with self.subTest(after=after):
                self.assertEqual(self.scan(after)["suggestions"], [])
        self.assertEqual(self.scan("empty", interaction=False)["suggestions"], [])


if __name__ == "__main__":
    unittest.main()

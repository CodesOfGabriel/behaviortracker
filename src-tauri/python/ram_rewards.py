"""Suggest reward removal from persistent, local changes in a baited cup."""

import math

import cv2
import numpy as np


VERSION = "ram-cup-appearance-1"
SAMPLE_INTERVAL = .18


def _box_touches(bounds, animal):
    x, y, w, h = animal
    left, top, right, bottom = bounds
    margin = .15 * min(w, h)
    return x - margin < right and x + w + margin > left and y - margin < bottom and y + h + margin > top


def _box(value):
    if value is None:
        return None
    values = tuple(float(value[key]) for key in ("x", "y", "width", "height"))
    return values if all(math.isfinite(value) for value in values) and min(values[2:]) > 0 else None


class _Cup:
    def __init__(self, cup):
        self.id = cup["id"]
        self.points = np.asarray([(p["x"], p["y"]) for p in cup["polygonPx"]], dtype=np.float32)
        self.bounds = (*self.points.min(axis=0), *self.points.max(axis=0))
        self.initial = []
        self.reference = None
        self.last_present = None
        self.interacted = False
        self.assessed = False
        self.pending = None
        self.suggestion = None
        self.mask = None

    def configure(self, width, height, scale, maze):
        points = np.rint(self.points * scale).astype(np.int32)
        left, top = np.maximum(points.min(axis=0), 0)
        right, bottom = np.minimum(points.max(axis=0) + 1, (width, height))
        if right - left < 8 or bottom - top < 8:
            return
        self.crop = np.s_[top:bottom, left:right]
        region = np.zeros((bottom - top, right - left), dtype=np.uint8)
        cv2.fillPoly(region, [points - (left, top)], 1)
        if maze is not None:
            region &= maze[self.crop]
        self.size = (min(64, right - left), min(64, bottom - top))
        mask = cv2.resize(region, self.size, interpolation=cv2.INTER_NEAREST).astype(bool)
        if mask.sum() >= 48:
            self.mask = mask
            self.area = int(mask.sum())

    def patch(self, frame):
        patch = cv2.resize(frame[self.crop], self.size, interpolation=cv2.INTER_AREA)
        lab = cv2.cvtColor(patch, cv2.COLOR_BGR2LAB).astype(np.float32)
        # Uniform exposure shifts should not look like a disappearing pellet.
        return lab - np.median(lab[self.mask], axis=0)

    def track(self, patch, box, frame_index, second):
        if box is None:
            self.pending = None
            return
        if _box_touches(self.bounds, box):
            self.interacted = True
            self.pending = None
            return
        if patch is None or self.suggestion is not None:
            return
        if self.reference is None:
            if not self.interacted:
                self.initial.append(patch)
                self.last_present = second
                if len(self.initial) == 4:
                    baseline = np.stack(self.initial)
                    self.reference = np.median(baseline, axis=0)
                    noise = np.max(np.abs(baseline - self.reference), axis=-1)
                    self.threshold = max(11., 3 * float(np.percentile(noise[:, self.mask], 95)) + 4)
                    self.initial.clear()
            return
        if not self.interacted:
            self.last_present = second
            return
        self.assessed = True
        change = np.max(np.abs(self.reference - patch), axis=-1)
        changed = (change >= self.threshold) & self.mask
        if changed.sum() > .27 * self.area:
            self.pending = None
            return
        count, labels, stats, _ = cv2.connectedComponentsWithStats(changed.astype(np.uint8))
        minimum = max(4, round(.003 * self.area))
        if count == 1 or int(stats[1:, cv2.CC_STAT_AREA].max()) < minimum:
            self.last_present = second
            self.pending = None
            return
        largest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        component = labels == largest
        # Reject broad changes or competing components, such as a pellet moving inside the cup.
        if component.sum() > .18 * self.area or changed.sum() > 1.65 * component.sum():
            self.pending = None
            return
        kernel = np.ones((5, 5), np.uint8)
        surround = cv2.dilate(component.astype(np.uint8), kernel).astype(bool) & self.mask & ~changed
        if surround.sum() < 6:
            self.pending = None
            return
        center_before = np.median(self.reference[surround], axis=0)
        center_after = np.median(patch[surround], axis=0)
        contrast_before = float(np.median(np.max(np.abs(self.reference[component] - center_before), axis=-1)))
        contrast_after = float(np.median(np.max(np.abs(patch[component] - center_after), axis=-1)))
        if contrast_before < self.threshold or contrast_after > .65 * contrast_before:
            self.pending = None
            return
        previous = self.pending
        if previous is None or second - previous[2] > .5 or (previous[3] & component).sum() < .35 * (previous[3] | component).sum():
            self.pending = (frame_index, second, second, component, 1)
            return
        self.pending = (previous[0], previous[1], second, component, previous[4] + 1)
        if self.pending[4] >= 4 and second - previous[1] >= .48:
            self.suggestion = {"potId": self.id, "frameIndex": previous[0], "lastPresentSec": self.last_present,
                               "firstAbsentSec": previous[1], "supportedUntilSec": second}


class RewardScan:
    def __init__(self, cups, walkable, width, height, revision):
        self.walkable = walkable
        self.source_size = (width, height)
        self.revision = revision
        self.frame_size = None
        self.next_sample = 0
        self.error = False
        self.cups = []
        try:
            self.cups = [_Cup(cup) for cup in cups]
        except (ValueError, TypeError, IndexError, KeyError):
            self.error = True

    def wants_frame(self, second):
        return not self.error and bool(self.cups) and second >= self.next_sample

    def capture(self, frame, second):
        if not self.wants_frame(second) or frame is None:
            return None
        try:
            height, width = frame.shape[:2]
            if self.frame_size is None:
                self.frame_size = (width, height)
                scale = np.divide(self.frame_size, self.source_size)
                maze = np.zeros((height, width), dtype=np.uint8)
                points = [(p["x"], p["y"]) for p in self.walkable]
                cv2.fillPoly(maze, [np.rint(np.asarray(points) * scale).astype(np.int32)], 1)
                for cup in self.cups:
                    cup.configure(width, height, scale, maze)
            if self.frame_size != (width, height):
                raise ValueError("Frame size changed")
            self.next_sample = second + SAMPLE_INTERVAL
            return [cup.patch(frame) if cup.mask is not None and cup.suggestion is None else None for cup in self.cups]
        except (cv2.error, ValueError, TypeError, IndexError, ArithmeticError):
            self.error = True
            return None

    def observe(self, snapshot, frame_index, second, animal):
        if self.error:
            return
        try:
            bounds = _box(animal)
            for index, cup in enumerate(self.cups):
                cup.track(snapshot[index] if snapshot is not None else None, bounds, frame_index, second)
        except (cv2.error, ValueError, TypeError, IndexError, KeyError, ArithmeticError):
            self.error = True

    def report(self):
        return {"method": VERSION, "geometryRevision": self.revision, "status": "unavailable" if self.error else "completed",
                "assessedPotIds": [cup.id for cup in self.cups if cup.assessed],
                "suggestions": [] if self.error else sorted((cup.suggestion for cup in self.cups if cup.suggestion),
                                                            key=lambda item: item["firstAbsentSec"])}


def scan_video(video, observations, scan):
    capture = cv2.VideoCapture(str(video))
    previous_second = -1.
    try:
        for expected_frame, (frame_index, second, animal, *registration) in enumerate(observations):
            if frame_index != expected_frame or not math.isfinite(second) or second < 0 or second <= previous_second or not capture.grab():
                scan.error = True
                break
            previous_second = second
            snapshot = None
            motion, registration_lost = registration or (None, False)
            if not registration_lost and scan.wants_frame(second):
                ok, frame = capture.retrieve()
                if not ok:
                    scan.error = True
                    break
                if motion:
                    from arena_motion import align_frame
                    frame = align_frame(frame, motion, scan.source_size)
                snapshot = scan.capture(frame, second)
            scan.observe(snapshot, frame_index, second, animal)
        if previous_second < 0 or (not scan.error and capture.grab()):
            scan.error = True  # The clock and image sequence must remain aligned.
    finally:
        capture.release()
    return scan.report()


if __name__ == "__main__":
    import json
    import sys
    from pathlib import Path

    video_path, samples_path, request = sys.argv[1:4]
    config = json.loads(request)
    detector = RewardScan(config["cups"], config["maze"], config["width"], config["height"], config["revision"])
    with Path(samples_path).open(encoding="utf-8") as samples:
        rows = map(json.loads, samples)
        observations = ((row["frameIndex"], row["timestampSec"], row.get("bbox")
                         if row["status"] == "valid" and row["source"] == "segmented" else None,
                         row.get("arenaToVideo"), row.get("reason") == "camera_shift") for row in rows)
        print(json.dumps(scan_video(video_path, observations, detector), allow_nan=False))

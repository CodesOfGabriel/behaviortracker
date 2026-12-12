"""Experimental RAM proposal selection in calibrated maze coordinates."""

from dataclasses import dataclass
from math import dist, hypot, isfinite

import cv2 as cv
import numpy as np


POLICY = "ram-hybrid-selection-v1"
FIELDS = ("x", "y", "width", "height")
CORE = {"head_midpoint", "neck", "mid_back", "tail_base"}
STRUCTURE = {"neck", "mid_back"}
BARRIERS = {"camera_shift", "researcher_intervention", "researcher_intervention_pending", "animal_removed"}


def xy(point):
    return point["x"], point["y"]


def center(box):
    return box["x"] + box["width"]/2, box["y"] + box["height"]/2


def transform_box(box, motion):
    if box is None or motion is None:
        return box
    x, y, width, height = (box[field] for field in FIELDS)
    corners = np.array([[x, y, 1], [x+width, y, 1], [x, y+height, 1], [x+width, y+height, 1]])
    mapped = corners @ np.asarray(motion).reshape(2, 3).T
    left, top = mapped.min(axis=0)
    width, height = mapped.max(axis=0) - (left, top)
    return dict(zip(FIELDS, map(float, (left, top, width, height)), strict=True))


@dataclass(frozen=True)
class Proposal:
    source: str
    box: dict
    landmarks: dict
    detector_score: float | None = None


class Fusion:
    def __init__(self, walkable_polygon, width, height, max_speed_fraction=.21, anchor_age=.25):
        self.polygon = np.asarray([xy(point) for point in walkable_polygon], dtype=np.float32)
        if len(self.polygon) < 3 or not np.isfinite(self.polygon).all() or cv.contourArea(self.polygon) <= 0:
            raise ValueError("A geometria RAM precisa de um contorno transitável válido.")
        self.diagonal = hypot(width, height)
        self.max_speed = self.diagonal * max_speed_fraction
        self.anchor_age = anchor_age
        self.anchor = None

    def inside(self, point):
        return cv.pointPolygonTest(self.polygon, point, False) >= 0

    def plausible_box(self, box):
        return (box is not None and all(isfinite(box[key]) for key in FIELDS)
                and min(box["width"], box["height"]) > 0 and self.inside(center(box)))

    def anatomical_support(self, proposal):
        accepted = {name: observation for name, observation in proposal.landmarks.items()
                    if name in CORE and observation.get("state") == "observed" and observation.get("point")}
        if not accepted or not all(isfinite(v) for obs in accepted.values() for v in xy(obs["point"])):
            return 0, 0.
        useful = {name: obs for name, obs in accepted.items() if self.inside(xy(obs["point"]))}
        if len(useful) < 2 or not STRUCTURE.intersection(useful):
            return 0, 0.
        points = [xy(value["point"]) for value in useful.values()]
        span = max(dist(first, second) for first in points for second in points)
        if not 3 <= span <= max(proposal.box["width"], proposal.box["height"]) * 1.5:
            return 0, 0.
        return len(useful), sum(obs["score"] for obs in useful.values()) / len(useful)

    def select(self, classical, learned, timestamp, reason=None):
        if reason in BARRIERS:
            self.anchor = None
            return None, reason
        options = []
        for proposal in (classical, learned):
            if proposal is None or not self.plausible_box(proposal.box):
                continue
            support = self.anatomical_support(proposal)
            if proposal.source == "learned" and (proposal.detector_score is None or proposal.detector_score < .65 or support[0] < 2):
                continue
            if self.anchor is not None:
                previous, time = self.anchor
                dt = timestamp - time
                if 0 < dt <= self.anchor_age and dist(previous, center(proposal.box)) > self.max_speed * dt + 12:
                    continue
            options.append((proposal, support))
        if not options:
            return None, "no_reliable_observation"
        if len(options) == 2:
            first, second = (item[0] for item in options)
            tolerance = max(18., min(max(p.box["width"], p.box["height"]) for p in (first, second)) * .45)
            if dist(center(first.box), center(second.box)) > tolerance:
                return None, "detectors_disagree"
        selected, _ = max(options, key=lambda item: (item[1], item[0].source == "ram_color"))
        self.anchor = (center(selected.box), timestamp)
        return selected, "agreement" if len(options) == 2 else "single_reliable_candidate"

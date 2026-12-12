"""Experimental motion features in a fixed cylinder coordinate system."""

from math import hypot

import cv2 as cv
import numpy as np

VERSION = "fst-cylinder-motion-1"
POINTS = ("head_midpoint", "neck", "mid_back")
FLOW = dict(pyr_scale=.5, levels=3, winsize=15, iterations=3, poly_n=5, poly_sigma=1.2, flags=0)


class CylinderMotion:
    def __init__(self, roi, canvas, max_gap_sec):
        self.x, self.y, self.width, self.height = (roi[key] for key in ("x", "y", "width", "height"))
        self.canvas = canvas
        self.max_gap_sec = max_gap_sec
        self.previous = None
        self.last_timestamp = None

    def normalized(self, x, y):
        return (x-self.x)/self.width, (y-self.y)/self.height

    def observation(self, timestamp, crop, presence, box, contour, landmarks=None):
        if self.last_timestamp is not None and timestamp <= self.last_timestamp:
            raise ValueError("Cylinder timestamps must increase")
        self.last_timestamp = timestamp
        before, self.previous = self.previous, None
        if presence != "IN_TANK" or box is None:
            return None
        current = cv.resize(cv.cvtColor(crop, cv.COLOR_BGR2GRAY), self.canvas, interpolation=cv.INTER_AREA)
        width, height = self.canvas
        cx, cy = self.normalized(box["x"]+box["width"]/2, box["y"]+box["height"]/2)
        area = box["width"]*box["height"]/(self.width*self.height)
        mask = np.zeros_like(current)
        if contour and len(contour) >= 3:
            coordinates = [self.normalized(point["x"], point["y"]) for point in contour]
            cv.fillPoly(mask, [np.rint(np.asarray(coordinates) * [width, height]).astype(np.int32)], 1)
        points = {key: self.normalized(*landmarks[key]) for key in POINTS if landmarks and key in landmarks}
        self.previous = timestamp, current, mask, cx, cy, points
        features = {"centerX": cx, "centerY": cy, "boxAreaFraction": area,
                    "silhouetteFraction": float(mask.mean()) if mask.any() else None,
                    "anatomy": points, "temporal": None}
        if before is None or timestamp-before[0] > self.max_gap_sec:
            return features
        prior_timestamp, prior, prior_mask, prior_x, prior_y, prior_points = before
        dt = timestamp-prior_timestamp
        dx, dy = (cx-prior_x)/dt, (prior_y-cy)/dt
        silhouette = mask | prior_mask
        support = cv.dilate(silhouette, cv.getStructuringElement(cv.MORPH_ELLIPSE, (7, 7))).astype(bool)
        if support.any():
            flow = cv.calcOpticalFlowFarneback(prior, current, None, **FLOW)
            flow_x, flow_up = flow[:, :, 0]/(width*dt), -flow[:, :, 1]/(height*dt)
            speeds = np.hypot(flow_x, flow_up)
            changed = cv.absdiff(prior, current) >= 12
            foreground = {
                "changedFraction": float(changed[support].mean()),
                "meanSpeed": float(speeds[support].mean()),
                "meanAbsX": float(np.abs(flow_x[support]).mean()),
                "meanAbsY": float(np.abs(flow_up[support]).mean()),
                "upwardFlow": float(np.maximum(flow_up[support], 0.).mean()),
                "downwardFlow": float(np.maximum(-flow_up[support], 0.).mean()),
                "outsideMeanSpeed": float(speeds[~support].mean()) if not support.all() else None,
                "silhouetteChangedFraction": float((mask ^ prior_mask).sum()/silhouette.sum()) if mask.any() and prior_mask.any() else None,
            }
        else:
            foreground = None
        features["temporal"] = {
            "deltaSec": dt, "centerHorizontalVelocity": dx, "centerUpwardVelocity": dy,
            "centerSpeed": hypot(dx, dy), "foreground": foreground,
            "anatomyVelocity": {key: ((points[key][0]-prior_points[key][0])/dt, (prior_points[key][1]-points[key][1])/dt)
                                for key in points if key in prior_points},
        }
        return features

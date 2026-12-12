"""Temporal rearing features from completed Open Field results, without video decoding."""
from contextlib import nullcontext
import json
from pathlib import Path
import time

import cv2 as cv
import numpy as np

from .contracts import CACHED_OFFSETS_MS
from .observation_quality import behavior_observation_quality

POSE_ID = "oft_resnet50_d"
MAX_SUPPORT_SEC = .15
POINTS = ("nose", "head_midpoint", "neck", "mid_back", "tail_base")
PAIRS = (("nose_tail", "nose", "tail_base"), ("neck_tail", "neck", "tail_base"),
         ("head_neck", "head_midpoint", "neck"), ("back_tail", "mid_back", "tail_base"))


def points_xy(points):
    return np.asarray([[p["x"], p["y"]] for p in points], dtype=np.float32)


def pose_values(pose, expected_hash, scale):
    if (pose.get("modelId") != POSE_ID or pose.get("modelSha256") != expected_hash
            or not expected_hash):
        return {}
    landmarks = pose.get("landmarks", {})
    points = {}
    for name in POINTS:
        landmark = landmarks.get(name) or {}
        if landmark.get("state") == "observed" and landmark.get("point"):
            point = points_xy([landmark["point"]])[0]
            if np.isfinite(point).all():
                points[name] = point
    values = {key: float(np.linalg.norm(points[a]-points[b])/scale)
              for key, a, b in PAIRS if a in points and b in points}
    if all(key in points for key in ("neck", "mid_back", "tail_base")):
        head = points["neck"]-points["mid_back"]
        tail = points["tail_base"]-points["mid_back"]
        length = np.linalg.norm(head)*np.linalg.norm(tail)
        if length > 0:
            values["trunk_bend"] = float(np.clip(np.dot(head, tail)/length, -1, 1))
    return values


def observation(row, terminated):
    if terminated or row.get("reason") in {"researcher_intervention_pending", "camera_shift"}:
        return "UNOBSERVED"
    quality = behavior_observation_quality(row)
    reflection_support = (row.get("reflectionGuard") or {}).get("bodySupportFraction")
    low_support = reflection_support is not None and (
        not isinstance(reflection_support, (int, float)) or not np.isfinite(reflection_support) or reflection_support < .45)
    if quality == "OBSERVED" and (low_support or len(row.get("contour") or []) < 3):
        return "UNCERTAIN"
    return quality


def shape_values(row, scale, wall):
    contour = points_xy(row.get("bodyAxisContour") or row["contour"])
    if not np.isfinite(contour).all() or len(contour) < 3:
        return {}
    area = cv.contourArea(contour)
    major, minor = sorted(cv.minAreaRect(contour)[1], reverse=True)
    if min(area, minor) <= 0:
        return {}
    hull_area = cv.contourArea(cv.convexHull(contour))
    values = dict(area=area/scale**2, length=major/scale, aspect=major/minor, solidity=area/hull_area)
    axis = row.get("bodyAxis") or {}
    if axis.get("state") == "reliable" and len(axis.get("points", [])) >= 2:
        length = np.linalg.norm(np.diff(points_xy(axis["points"]), axis=0), axis=1).sum()
        if np.isfinite(length):
            values["axis_length"] = float(length/scale)
    box = row["bbox"]
    if wall is not None:
        center = (box["x"]+box["width"]/2, box["y"]+box["height"]/2)
        values["wall_distance"] = cv.pointPolygonTest(wall, center, True)/scale
    for key, value in (("speed", (row.get("features") or {}).get("speedPxSec")),
                       ("floor_overlap", row.get("floorOverlapFraction"))):
        if isinstance(value, (int, float)) and np.isfinite(value):
            values[key] = value/scale if key == "speed" else value
    return values


def extract_cached(request, output, pose_hash=None, cancelled=lambda: False, progress=lambda phase, count: None):
    from .open_field import read_samples, sha256, video_duration

    if request["config"].get("protocol") != "open_field":
        raise ValueError("A classificação de rearing exige tracking de Campo Aberto")
    started = time.perf_counter()
    samples_path = Path(request["samples"])
    samples_hash = sha256(samples_path, cancelled)
    if sha256(request["video"], cancelled) != request["videoSha256"]:
        raise ValueError("Original-video SHA-256 mismatch")
    samples = list(read_samples(samples_path))
    if len(samples) < 2:
        raise ValueError("Video has insufficient temporal evidence")
    times = np.asarray([r["timestampSec"] for r in samples])
    if times[0] < 0:
        raise ValueError("Invalid source clock")
    duration, duration_source = video_duration(request["video"], request["ffprobe"], times[-1], times[-1]-times[-2])
    ends = np.minimum(np.r_[times[1:], duration], times+MAX_SUPPORT_SEC)
    floor = request["config"].get("arena", {}).get("cornersPx")
    wall = points_xy(floor) if floor and len(floor) == 4 else None
    states, terminated = [], False
    for row in samples:
        terminated |= row.get("reason") == "researcher_intervention"
        states.append(observation(row, terminated))
    sizes = [max(r["bbox"]["width"], r["bbox"]["height"])
             for r, state in zip(samples, states) if state == "OBSERVED"]
    scale = float(np.median(sizes)) if sizes else None
    pose_path = Path(request["pose"]) if pose_hash and request.get("pose") else None
    pose_available = pose_path is not None and pose_path.is_file()
    pose_digest = sha256(pose_path, cancelled) if pose_available else None
    pose_count = 0
    bases = []
    with (pose_path.open(encoding="utf-8") if pose_available else nullcontext()) as stream:
        for i, (row, state) in enumerate(zip(samples, states)):
            if cancelled():
                raise InterruptedError("Classificação cancelada")
            pose = {}
            if stream is not None:
                line = next(stream, None)
                if line is None:
                    raise ValueError("Saved pose ended before tracking")
                pose = json.loads(line)
                pts = pose.get("timestampSec")
                if pose.get("frameIndex") != i or not isinstance(pts, (int, float)) or not np.isfinite(pts) or abs(pts-times[i]) > 1e-6:
                    raise ValueError("Saved pose and tracking frame/PTS differ")
            values = shape_values(row, scale, wall) if state == "OBSERVED" else {}
            if values:
                anatomy = pose_values(pose, pose_hash, scale)
                pose_count += bool(anatomy)
                values.update(anatomy)
            elif state == "OBSERVED":
                states[i] = "UNCERTAIN"
            bases.append(values)
            if i % 128 == 0:
                progress("extracting", i+1)
        if stream is not None and next(stream, None) is not None:
            raise ValueError("Saved pose has more frames than tracking")

    observed = np.asarray([state == "OBSERVED" for state in states])
    segments = np.r_[0, np.cumsum((np.diff(times) > MAX_SUPPORT_SEC) | ~observed[1:] | ~observed[:-1])]
    rows = [dict(frameIndex=i, timestampSec=float(t), endSec=float(ends[i]), gridTimeSec=float(t),
                 observation=states[i], values={}) for i, t in enumerate(times)]
    for offset_ms in CACHED_OFFSETS_MS:
        wanted = times+offset_ms/1000
        right = np.searchsorted(times, wanted).clip(0, len(times)-1)
        left = (right-1).clip(0)
        nearest = np.where(abs(times[left]-wanted) < abs(times[right]-wanted), left, right)
        valid = observed & (segments == segments[nearest]) & (abs(times[nearest]-wanted) <= .075)
        for i in np.flatnonzero(valid):
            rows[i]["values"].update({f"{key}_{offset_ms:+d}ms": value for key, value in bases[nearest[i]].items()})

    if output is not None:
        with (Path(output)/"behavior_features.jsonl").open("w", encoding="utf-8") as stream:
            for row in rows:
                stream.write(json.dumps(row, allow_nan=False)+"\n")
    progress("extracting", len(rows))
    return rows, np.empty((len(rows), 0), np.float32), dict(
        referenceLengthPx=scale, referencePolicy="median_accepted_long_bbox_side_session_v1",
        samplesSha256=samples_hash, poseArtifactSha256=pose_digest, expectedPoseModelSha256=pose_hash,
        poseFeatureFrameCount=pose_count, durationSec=duration, durationSource=duration_source,
        analysisStartSec=next((r["timestampSec"] for r in rows if r["observation"] == "OBSERVED"), None),
        lastFrameSupport="source_pts_support_capped_to_150ms", timings={"saved_feature_extraction_sec": time.perf_counter()-started})

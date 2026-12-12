"""Build paired, observation-aware FST classifier inputs from verified caches."""

from bisect import bisect_left
from collections import defaultdict
import json
from math import ceil, floor

import numpy as np

from fst_review_data import BEHAVIORS, LANDMARKS, read_json, sha256

MOTION_FIELDS = ("centerX", "centerY", "boxAreaFraction", "silhouetteFraction")
TEMPORAL_FIELDS = ("centerHorizontalVelocity", "centerUpwardVelocity", "centerSpeed")
FOREGROUND_FIELDS = ("changedFraction", "meanSpeed", "meanAbsX", "meanAbsY", "upwardFlow", "downwardFlow",
                     "outsideMeanSpeed", "silhouetteChangedFraction")
PRESENCE = {"IN_TANK", "NOT_IN_TANK", "UNCERTAIN"}


def motion_vector(features):
    temporal = features.get("temporal")
    if temporal is None:
        return None
    foreground = temporal.get("foreground") or {}
    anatomy = temporal.get("anatomyVelocity") or {}
    values = [*(features.get(name) for name in MOTION_FIELDS), *(temporal.get(name) for name in TEMPORAL_FIELDS),
              *(foreground.get(name) for name in FOREGROUND_FIELDS)]
    for name in LANDMARKS:
        values.extend(anatomy.get(name, (None, None)))
    return np.asarray([*(0 if value is None else value for value in values), *(value is not None for value in values)], np.float32)


def open_case(recording):
    motion_dir, visual_dir = recording["motionPath"], recording["visualPath"]
    motion_report, visual_report = motion_dir/"report.json", visual_dir/"report.json"
    motion, visual = read_json(motion_report), read_json(visual_report)
    motion_file, visual_file = motion_dir/"features.jsonl", visual_dir/"visual.npz"
    manifest = recording["manifest"]
    pts = manifest["frameTimestampsSec"]
    if (motion.get("schema") != "fst-cylinder-motion-1" or visual.get("schema") != "fst-cylinder-visual-1"
            or visual.get("preview") is not False or visual["recordingSha256"] != recording["manifestSha256"]
            or motion["sourceSha256"] != recording["sourceSha256"] or visual["sourceSha256"] != recording["sourceSha256"]
            or visual["motionSha256"] != motion["featuresSha256"] or motion["featuresSha256"] != sha256(motion_file)
            or visual["featureSha256"] != sha256(visual_file) or visual["processedFrames"] != len(pts)
            or motion["counts"]["decodedFrames"] != len(pts)):
        raise ValueError("Classifier inputs must be complete caches derived from the same authorized source")
    hz = motion["featureHz"]
    if not 1 <= hz <= 30:
        raise ValueError("Invalid motion sample frequency")
    samples, eligible = {ident: {} for ident in recording["subjects"]}, set()
    with motion_file.open(encoding="utf-8") as stream:
        for line in stream:
            event = json.loads(line)
            frame, ident, state = event["frame"], event["animalId"], event["presence"]
            if (type(frame) is not int or not 0 <= frame < len(pts) or ident not in samples
                    or abs(event["timestampSec"]-pts[frame]) > .000001 or state not in PRESENCE):
                raise ValueError("Motion cache conflicts with the verified source clock or cylinder IDs")
            slot = floor((pts[frame]+.000001)*hz)
            if slot in samples[ident]:
                raise ValueError("Duplicate motion sample on the sampling clock")
            values = None
            if state == "IN_TANK" and event["features"] is not None:
                eligible.add((frame, ident))
                values = motion_vector(event["features"])
                if values is not None and not np.isfinite(values).all():
                    raise ValueError("Nonfinite values in the motion cache")
            samples[ident][slot] = frame, state, values
    with np.load(visual_file, allow_pickle=False) as cache:
        if set(cache) != {"features", "frame", "subject"}:
            raise ValueError("Invalid visual cache files")
        raw_features, indices, subject_ids = cache["features"], cache["frame"], cache["subject"]
    if not np.issubdtype(indices.dtype, np.integer) or raw_features.shape != (len(indices), 2048) or not np.isfinite(raw_features).all():
        raise ValueError("Invalid visual cache dimensions")
    keys = list(zip(indices.tolist(), subject_ids.tolist(), strict=True))
    if set(keys) != eligible or len(keys) != len(eligible) or len(keys) != visual["featureRows"]:
        raise ValueError("The two candidates must have identical eligible source frames")
    return dict(recording=recording, motionReport=motion, visualReport=visual, motion=samples,
                visual=dict(zip(keys, raw_features, strict=True)), sourceClock=[*pts, manifest["endSec"]], hz=hz,
                motionReportSha256=sha256(motion_report), visualReportSha256=sha256(visual_report))


def procedure_overlap(procedures, first, end):
    return any(start < end and stop > first for start, stop, _ in procedures)


def frames_for_decision(case, context, stride):
    """Yield all evaluation spans, including those where neither model can issue a prediction."""
    pts, hz = case["sourceClock"], case["hz"]
    procedures = case.get("recording", {}).get("procedures", {})
    for subject, rows in case["motion"].items():
        for index in range(0, ceil(pts[-1]*hz), stride):
            first = bisect_left(pts, index/hz-.000001)
            end = min(len(pts)-1, bisect_left(pts, (index+stride)/hz-.000001))
            if first >= end:
                continue
            history = [rows.get(slot) for slot in range(index-context+1, index+1)]
            # The first motion vector also uses the preceding sample for optical flow.
            context_start = bisect_left(pts, (index-context)/hz-.000001)
            motion = visual = None
            if (all(row is not None and row[2] is not None for row in history)
                    and not procedure_overlap(procedures.get(subject, ()), context_start, history[-1][0]+1)):
                motion = np.stack([row[2] for row in history])
                visual = np.stack([case["visual"][row[0], subject] for row in history])
            # Partition the output by raw presence changes, even during a classifier decision span.
            present = rows.get(index, (first, "UNCERTAIN", None))[1]
            intervals = []
            lo = first
            for slot in range(index+1, index+stride):
                frame, raw_state, _ = rows.get(slot, (bisect_left(pts, slot/hz-.000001), "UNCERTAIN", None))
                if raw_state != present and frame < end:
                    if frame > lo:
                        intervals.append((lo, frame, present))
                    lo, present = frame, raw_state
            intervals.append((lo, end, present))
            yield subject, context_start, end, motion, visual, intervals


def agreed_class(reviews, subject, first, end):
    labels = set()
    for _, intervals, _ in reviews:
        rows = intervals[subject]
        i = bisect_left(rows, first+1, key=lambda row: row["startFrame"])-1
        if i < 0 or end > rows[i]["endFrame"] or rows[i]["state"] not in BEHAVIORS:
            return None
        labels.add(rows[i]["state"])
    return BEHAVIORS.index(labels.pop()) if len(labels) == 1 else None

"""Convert independent frame-level RAM annotations to a source-clock benchmark reference."""

import argparse
from collections import defaultdict
from math import isfinite
from pathlib import Path
import sys

from fst_review_data import read_json, sha256

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src-tauri" / "python"))
from opencv_engine import timestamps, write_json

KINDS = {"investigation", "entry", "exit"}
ARMS = set(range(1, 9))
ZONES = {"CENTER", "UNKNOWN", *(f"ARM_{arm}" for arm in ARMS)}


def prepare(annotations, calibration, pts):
    reviewer = annotations.get("reviewer", "")
    definition = annotations.get("visitDefinition", "")
    kinds = annotations.get("scoredKinds", [])
    if (annotations.get("schema") != "ram-blind-review-1" or annotations.get("sourceSha256") != calibration["sourceSha256"]
            or not isinstance(reviewer, str) or not reviewer.strip() or not isinstance(definition, str) or not definition.strip()
            or not kinds or set(kinds) - KINDS or len(set(kinds)) != len(kinds)):
        raise ValueError("Blind reference needs its reviewer, source, event types and visit criterion")
    if len(pts) < 2 or not isfinite(calibration["endSec"]) or calibration["endSec"] <= pts[-1]:
        raise ValueError("Calibration must specify an end beyond the last source frame")
    clock = [*pts, calibration["endSec"]]
    events, seen = [], set()
    for row in annotations["events"]:
        index, kind, arm = row["frameIndex"], row["kind"], row["armId"]
        key = (index, kind, arm)
        if type(index) is not int or not 0 <= index < len(pts) or kind not in kinds or type(arm) is not int or arm not in ARMS or key in seen:
            raise ValueError("Duplicate or invalid human event")
        seen.add(key)
        events.append(dict(frameIndex=index, timestampSec=pts[index], kind=kind, armId=arm))
    events.sort(key=lambda row: row["frameIndex"])
    occupancy, seconds, cursor = [], defaultdict(float), 0
    for row in sorted(annotations["occupancy"], key=lambda item: item["startFrame"]):
        zone, first, end = row["zone"], row["startFrame"], row["endFrame"]
        if (zone not in ZONES or type(first) is not int or type(end) is not int
                or first != cursor or not 0 <= first < end < len(clock)):
            raise ValueError("Occupancy must be contiguous; explicitly mark unobservable spans as UNKNOWN")
        occupancy.append(dict(zone=zone, startSec=clock[first], endSec=clock[end]))
        seconds[zone] += clock[end]-clock[first]
        cursor = end
    if cursor != len(pts):
        raise ValueError("Occupancy must cover the entire recording")
    visits = annotations["visits"]
    indexes = [row["frameIndex"] for row in visits]
    sequence = [row["armId"] for row in visits]
    if (any(type(index) is not int or not 0 <= index < len(pts) for index in indexes)
            or any(a >= b for a, b in zip(indexes, indexes[1:]))
            or any(type(arm) is not int or arm not in ARMS for arm in sequence)):
        raise ValueError("Known visits require valid arm IDs and increasing source frame indices")
    memory_scorable = annotations.get("memoryCountsScorable")
    if type(memory_scorable) is not bool:
        raise ValueError("Record whether the whole visit sequence can be scored for memory errors")
    return dict(scope="whole recording", sourceSha256=calibration["sourceSha256"], reviewer=reviewer.strip(),
                visitDefinition=definition.strip(), scoredKinds=kinds, events=events, occupancy=occupancy,
                occupancySec=dict(seconds), visitSequence=sequence, memoryCountsScorable=memory_scorable,
                visits=[dict(frameIndex=index, timestampSec=pts[index], armId=arm) for index, arm in zip(indexes, sequence, strict=True)])


def run(args):
    if args.output.exists():
        raise ValueError("Choose a new reference file")
    calibration = read_json(args.calibration)
    if sha256(args.video) != calibration["sourceSha256"]:
        raise ValueError("Calibration belongs to a different source recording")
    reference = prepare(read_json(args.annotations), calibration, list(timestamps(str(args.video), args.ffprobe)))
    reference.update(calibrationSha256=sha256(args.calibration), blindAnnotationSha256=sha256(args.annotations))
    write_json(args.output, reference)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("video", "calibration", "annotations", "output"):
        parser.add_argument("--"+name, type=Path, required=True)
    parser.add_argument("--ffprobe", required=True)
    run(parser.parse_args())

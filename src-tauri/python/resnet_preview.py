"""Presentation-only landmarks. The scientific sidecar is never changed."""
from math import exp, hypot, isfinite

NAMES = ("nose", "head_midpoint", "neck", "mid_back", "tail_base")
# Keep in sync with src/lib/resnet-preview.ts.
MAX_FRAME_SEC = .06
JITTER_PX = 4
BRIDGE_PX = 12
FILTER_TIME_SEC = .024
SPIKE_PX = 24
RELIABLE_SCORE = .68
HIDDEN_REASONS = {"camera_shift", "occluded", "researcher_intervention", "researcher_intervention_pending", "animal_removed"}


def identity(sample):
    return (sample.get("localQuality") or {}).get("identity")


def usable(sample, pose):
    quality = sample.get("localQuality")
    return (pose.get("modelId") == "oft_resnet50_d"
            and pose["frameIndex"] == sample["frameIndex"] and pose["timestampSec"] == sample["timestampSec"]
            and sample.get("source") == "segmented" and sample.get("status") not in {"missing", "jump"}
            and sample.get("reason") not in HIDDEN_REASONS
            and sample.get("trackingAccepted") is not False
            and (not quality or (quality.get("tracking") == "observed" and identity(sample) != "unverified")))


def adjacent(a, b):
    return (b["frameIndex"] == a["frameIndex"] + 1
            and 0 < b["timestampSec"] - a["timestampSec"] <= MAX_FRAME_SEC and identity(a) == identity(b))


def accepted(sample, pose, name):
    landmark = pose["landmarks"].get(name, {})
    point = landmark.get("point")
    if landmark.get("state") != "observed" or not point or not all(isfinite(point[k]) for k in ("x", "y")):
        return None
    x, y = point["x"], point["y"]
    if motion := sample.get("arenaToVideo"):
        a, b, c, d, e, f = motion
        x, y = a*x + b*y + c, d*x + e*y + f
    return dict(x=x, y=y)


def distance(a, b):
    return hypot(a["x"]-b["x"], a["y"]-b["y"])


def blend(a, b, weight):
    return {key: a[key] + (b[key]-a[key])*weight for key in ("x", "y")}


def has_support(before, current, after, name):
    support = 0
    for other in NAMES:
        if other == name:
            continue
        a, b, c = (accepted(*frame, other) for frame in (before, current, after))
        if a and b and c and distance(a, b) <= BRIDGE_PX and distance(b, c) <= BRIDGE_PX:
            support += 1
    return support >= 2


def reliable_neighbor(frames, index, direction, name):
    for offset in range(1, 4):
        target = index + direction * offset
        if not 0 <= target < len(frames):
            return None
        sample, pose = frames[target]
        prior = frames[target-direction][0]
        if not usable(sample, pose) or not (adjacent(sample, prior) if direction < 0 else adjacent(prior, sample)):
            return None
        landmark = pose["landmarks"].get(name, {})
        if point := accepted(sample, pose, name):
            return (sample, point, offset) if (landmark.get("score") or 0) >= RELIABLE_SCORE else None
        if landmark.get("reason") != "below_threshold":
            return None
    return None


def near_crop_edge(pose, name):
    box, point = pose.get("anatomicalSearchBox"), pose["landmarks"].get(name, {}).get("point")
    if not box or not point or box["width"] <= 0 or box["height"] <= 0:
        return False
    x, y = (point["x"]-box["x"])/box["width"], (point["y"]-box["y"])/box["height"]
    return min(x, 1-x, y, 1-y) <= .05


def isolated_spike(frames, index, name):
    sample, pose = frames[index]
    point = accepted(sample, pose, name)
    if (not point or not 0 < index < len(frames)-1 or identity(sample) != "consistent"
            or not usable(sample, pose) or not usable(*frames[index-1]) or not usable(*frames[index+1])):
        return None
    left, right = reliable_neighbor(frames, index, -1, name), reliable_neighbor(frames, index, 1, name)
    if (not left or not right or distance(left[1], right[1]) > BRIDGE_PX
            or min(distance(left[1], point), distance(point, right[1])) < SPIKE_PX
            or not has_support(frames[index-1], frames[index], frames[index+1], name)):
        return None
    if left[2] == right[2] == 1:
        return {"point": blend(left[1], right[1], (sample["timestampSec"]-left[0]["timestampSec"])
                               / (right[0]["timestampSec"]-left[0]["timestampSec"]))}
    # Do not bridge a longer span where a crop-edge spike sits among rejections.
    return {} if near_crop_edge(pose, name) else None


def bridge(before, current, after, name):
    sample, pose = current
    missing = pose["landmarks"].get(name, {})
    if (before is None or after is None or missing.get("reason") != "below_threshold"
            or identity(sample) != "consistent" or not usable(*before) or not usable(*after)
            or not adjacent(before[0], sample) or not adjacent(sample, after[0])):
        return None
    left, right = accepted(*before, name), accepted(*after, name)
    if not left or not right or distance(left, right) > BRIDGE_PX:
        return None
    if not has_support(before, current, after, name):
        return None
    return blend(left, right, (sample["timestampSec"]-before[0]["timestampSec"])
                 / (after[0]["timestampSec"]-before[0]["timestampSec"]))


def prepare_preview(samples, poses):
    ordered = sorted(((sample, poses[sample["frameIndex"]]) for sample in samples
                      if poses.get(sample["frameIndex"], {}).get("modelId") == "oft_resnet50_d"),
                     key=lambda frame: frame[0]["frameIndex"])
    result = {}
    for index, (sample, pose) in enumerate(ordered):
        points = result[sample["frameIndex"]] = {}
        if not usable(sample, pose):
            continue
        previous = ordered[index-1] if index else None
        following = ordered[index+1] if index+1 < len(ordered) else None
        prior = result[previous[0]["frameIndex"]] if previous and usable(*previous) and adjacent(previous[0], sample) else {}
        dt = sample["timestampSec"] - previous[0]["timestampSec"] if previous else 0
        for name in NAMES:
            spike = isolated_spike(ordered, index, name)
            if spike is not None:
                if spike:
                    points[name] = dict(point=spike["point"], state="interpolated")
                continue
            point = accepted(sample, pose, name)
            if point:
                last = prior.get(name)
                raw_previous = accepted(*previous, name) if last and last["state"] == "observed" else None
                shift = distance(raw_previous, point) if raw_previous else JITTER_PX
                if last and shift < JITTER_PX:
                    weight = 1 - exp(-dt/FILTER_TIME_SEC) * max(0, 1 - (shift/JITTER_PX)**2)
                    point = blend(last["point"], point, weight)
                points[name] = dict(point=point, state="observed")
            elif previous and following and isolated_spike(ordered, index-1, name) is None and isolated_spike(ordered, index+1, name) is None:
                if interpolated := bridge(previous, (sample, pose), following, name):
                    points[name] = dict(point=interpolated, state="interpolated")
    return result

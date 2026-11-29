"""Shared offline display refinement for local and Colab Open Field runs.

Only oftLayers.visualization changes. Raw poses, floor references, behavior
labels and metric eligibility retain their original values.
"""
import math
import cv2 as cv
import numpy as np
from oft_continuity import MAX_HOLD_SEC
from .orientation_viterbi import decode
from .kalman_smoother import smooth

VERSION = "offline_pose_v4"


def _array(values):
    return np.array([[p["x"], p["y"]] for p in values], float)


def _point(value):
    return dict(x=float(value[0]), y=float(value[1]))


def _evidence(row, path, reference_length=None):
    layers = row["oftLayers"]
    item = layers.get("orientationEvidence") or layers.get("orientation", {})
    if item.get("source") != "tail_silhouette" or not all(item.get(key) for key in ("head", "tailBase", "tailTip")):
        return None
    head, tail, tip = _array([item["head"], item["tailBase"], item["tailTip"]])
    length = max(5., np.linalg.norm(path[-1]-path[0]))
    if item.get("tailAttachment"):
        root = _array([item["tailAttachment"]])[0]
        ratio = np.linalg.norm(tip-root)/max(length, (reference_length or length)*.85)
        if ratio < .36:
            return None
        return head-tail, float(np.clip(ratio, .1, 1.5)**1.5 * 2.)
    ratio = np.linalg.norm(tip-tail)/length
    # Long connected tails carry more evidence than short paw/whisker-like
    # appendages. Repeated weak evidence can still be contradicted by future.
    return head-tail, float(np.clip(ratio, .1, 1.5) * 2.)


def _tail_offset(row, path, evidence):
    item = row["oftLayers"].get("orientationEvidence") or {}
    attachment = item.get("tailAttachment")
    tail, head = path[0], path[-1]
    axis = head-tail
    if attachment is None or evidence is None or np.dot(evidence[0], axis) <= 0:
        return None
    offset = _array([attachment])[0]-tail
    length_squared = np.dot(axis, axis)
    if np.dot(offset, offset) > .09*length_squared or np.dot(offset, axis) > .1*length_squared:
        return None
    across = np.array([-axis[1], axis[0]])
    return np.array([np.dot(offset, axis), np.dot(offset, across)])/length_squared


def _tail_offsets(rows, paths, times, states, evidence):
    """Blend nearby attachment detections relative to the moving torso."""
    observed = []
    for j, (row, path, state, item) in enumerate(zip(rows, paths, states, evidence)):
        offset = _tail_offset(row, path, item) if state != 2 else None
        if offset is not None:
            observed.append((j, offset))
    offsets = np.zeros((len(paths), 2))
    if not observed:
        return offsets
    indices = [j for j, _ in observed]
    anchors = times[indices]
    radius = .12
    starts = np.searchsorted(anchors, times-radius)
    ends = np.searchsorted(anchors, times+radius, side="right")
    for j, (start, end) in enumerate(zip(starts, ends)):
        total = 0.
        for k, offset in observed[start:end]:
            if np.dot(paths[j][-1]-paths[j][0], paths[k][-1]-paths[k][0]) > 0:
                weight = max(0., 1.-abs(times[j]-times[k])/radius)
                offsets[j] += weight*offset
                total += weight
        offsets[j] /= max(1., total)
    return offsets


def _locomotion_evidence(rows, paths, times, evidence):
    """Find sustained, body-aligned motion, with or without visible tail support."""
    if len(rows) < 3:
        return None, {}, set()
    has_clear_tail = any(item is not None and item[1] >= 1.35 for item in evidence)
    centers = np.full((len(rows), 2), np.nan)
    axes = np.array([path[-1]-path[0] for path in paths])
    lengths = np.linalg.norm(axes, axis=1)
    for i, row in enumerate(rows):
        visual = row["oftLayers"]["visualization"]
        if (row.get("trackingAccepted") is True and row.get("source") == "segmented"
                and visual["source"] in {"observed_geometry", "current_silhouette"}
                and (row.get("localQuality") or {}).get("geometry") != "wall_projection"):
            box = row.get("bbox")
            centers[i] = (box["x"]+box["width"]/2, box["y"]+box["height"]/2) if box else (row.get("xPx"), row.get("yPx"))
    steps = np.linalg.norm(np.diff(centers, axis=0), axis=1)
    plausible_steps = np.isfinite(steps) & (steps <= 10.*np.minimum(lengths[:-1], lengths[1:])*np.diff(times))
    bad_steps = np.r_[0, np.cumsum(~plausible_steps)]
    travel = np.r_[0., np.cumsum(np.where(plausible_steps, steps, 0.))]
    starts = np.searchsorted(times, times-.27)
    seed = None
    corrections = {}
    corroborated = set()
    for end, start in enumerate(starts):
        if end-start < 2 or times[end]-times[start] < .18 or bad_steps[end] != bad_steps[start]:
            continue
        direction = centers[end]-centers[start]
        distance = np.linalg.norm(direction)
        if distance < max(3., .25*max(lengths[start], lengths[end]), .82*(travel[end]-travel[start])):
            continue
        if all(abs(np.dot(axes[j], direction)) >= .82*lengths[j]*distance and lengths[j] >= 5.
               for j in (start, (start+end)//2, end)):
            if seed is None and not has_clear_tail and evidence[end] is None:
                # A weak prior. Movement alone may initialize identity once.
                seed = (end, (direction, .9))
            nearby = np.searchsorted(times, [times[start]-.20, times[end]+.20])
            support = [(j, item[1]) for j in range(*nearby)
                       if (item := evidence[j]) is not None and item[1] >= .45
                       and np.dot(item[0], direction) >= .82*np.linalg.norm(item[0])*distance]
            if len(support) >= 2 and sum(weight for _, weight in support) >= 1.6:
                # A misassignment can be corrected only where multiple
                # silhouettes corroborate this direction of travel.
                corrections[support[0][0]] = direction
                corroborated.update(j for j, _ in support)
    return seed, corrections, corroborated


def _tail_consensus(rows, times, evidence):
    """Several long, visible tail attachments can resolve identity even at rest."""
    strong = [j for j, (row, item) in enumerate(zip(rows, evidence))
              if item is not None and item[1] >= 1.6
              and (row["oftLayers"].get("orientationEvidence") or {}).get("tailAttachment")]
    if not strong:
        return {}, set()
    corrections, corroborated = {}, set()
    for start, stop in enumerate(np.searchsorted(times[strong], times[strong]+.25, side="right")):
        j = strong[start]
        direction = evidence[j][0]
        neighbors = [i for i in strong[start:stop]
                     if np.dot(direction, evidence[i][0]) >= .86*np.linalg.norm(direction)*np.linalg.norm(evidence[i][0])]
        if len(neighbors) >= 3 and 3*len(neighbors) > 2*(stop-start) and times[neighbors[-1]]-times[j] >= .10:
            corrections[j] = direction
            corroborated.update(neighbors)
    return corrections, corroborated


def _bridge_geometry(rows):
    """Interpolate a brief gap only between geometrically compatible sightings."""
    sources = {"observed_geometry", "current_silhouette"}
    forbidden = {"researcher_intervention_pending", "researcher_intervention", "animal_removed", "camera_shift", "occluded"}
    start = None
    for i, row in enumerate(rows):
        v = row.get("oftLayers", {}).get("visualization") or {}
        if v and row.get("reason") not in forbidden and (v.get("state") == "unavailable" or v.get("source") == "held_estimate"):
            if start is None:
                start = i
            continue
        left = start-1 if start is not None else -1
        start = None
        if left < 0 or v.get("source") not in sources:
            continue
        preceding = rows[left]
        before = preceding.get("oftLayers", {}).get("visualization") or {}
        duration = row["timestampSec"]-preceding["timestampSec"]
        if before.get("source") not in sources or not 0 < duration <= .45:
            continue
        if any(not 0 < rows[k+1]["timestampSec"]-rows[k]["timestampSec"] <= .25 for k in range(left, i)):
            continue
        a, b = _array(before["points"]), _array(v["points"])
        ax, bx = a[-1]-a[0], b[-1]-b[0]
        la, lb = np.linalg.norm(ax), np.linalg.norm(bx)
        cosine = np.dot(ax, bx)/max(1e-9, la*lb)
        if (min(la, lb) < 5. or max(la, lb) > 1.7*min(la, lb) or abs(cosine) < .7
                or np.linalg.norm(a.mean(0)-b.mean(0)) > min(la, lb)*(1.+3.*duration)):
            continue
        if cosine < 0:
            b = b[::-1]
        boxes = [before.get("box"), v.get("box")]
        for gap in rows[left+1:i]:
            fraction = (gap["timestampSec"]-preceding["timestampSec"])/duration
            if not 0 < fraction < 1:
                continue
            box = {key: boxes[0][key]*(1-fraction)+boxes[1][key]*fraction
                   for key in ("x", "y", "width", "height")} if all(boxes) else None
            visual = gap["oftLayers"]["visualization"]
            visual.update(state="estimated", source="interpolated_geometry", box=box,
                          points=[_point(p) for p in a*(1-fraction)+b*fraction])


def _bridge_orientation(states, directions, paths, times, evidence, corroborated):
    """Carry a label through a short ambiguity bounded by consistent headings."""
    bridged = np.zeros(len(states), dtype=bool)
    start = None
    for j, state in enumerate(states):
        if state == 2:
            if start is None:
                start = j
            continue
        first = start
        start = None
        if first is None or first == 0 or times[j]-times[first-1] > .40:
            continue
        axes = np.array([p[-1]-p[0] for p in paths[first-1:j+1]])
        axes /= np.maximum(1e-9, np.linalg.norm(axes, axis=1))[:, None]
        if np.dot(axes[0], axes[-1]) < .75 or np.any(np.sum(axes[:-1]*axes[1:], axis=1) < .65):
            continue
        if any(k in corroborated and evidence[k][1] >= 1.8 and np.dot(axes[k-first+1], evidence[k][0]) < 0
               for k in range(first, j)):
            continue
        states[first:j] = directions[first:j]
        bridged[first:j] = True
    return bridged


def _include_visible_tail(row, visual, axis, evidence):
    raw = row["oftLayers"].get("orientationEvidence") or {}
    bounds, box = raw.get("tailBounds"), visual.get("box")
    if not bounds or not box or evidence is None or evidence[1] < .7 or np.dot(axis, evidence[0]) <= 0:
        return
    x, y = min(box["x"], bounds["x"]), min(box["y"], bounds["y"])
    right = max(box["x"]+box["width"], bounds["x"]+bounds["width"])
    bottom = max(box["y"]+box["height"], bounds["y"]+bounds["height"])
    visual["box"] = dict(x=x, y=y, width=right-x, height=bottom-y)


def _segments(rows):
    current = []
    for i, row in enumerate(rows):
        v = row.get("oftLayers", {}).get("visualization") or {}
        valid = v.get("state") == "estimated" and len(v.get("points", [])) == 7
        if current and (not valid or not 0 < row["timestampSec"]-rows[current[-1]]["timestampSec"] <= .25):
            yield current; current = []
        if valid:
            current.append(i)
    if current:
        yield current


def refine(rows, cancelled=lambda: False):
    """Viterbi + bounded RTS smoothing with silhouette projection and auditing."""
    changed = 0
    # Never carry a frozen skeleton indefinitely through an absent image.
    last_supported = None
    unobserved_since = None
    stopped = False
    for row in rows:
        v = row.get("oftLayers", {}).get("visualization")
        if not v:
            continue
        reason = row.get("reason")
        stopped |= reason in {"researcher_intervention", "animal_removed"}
        if stopped or reason in {"researcher_intervention_pending", "occluded", "camera_shift"}:
            state = "stopped" if stopped else "suspended" if reason == "researcher_intervention_pending" else "unavailable"
            v.update(state=state, source=None, points=[], head=None, tailBase=None,
                     box=None, orientationSource="unknown", ageSec=None, supportScore=0.)
        if v.get("source") in {"held_estimate", "optical_flow"}:
            if unobserved_since is None:
                unobserved_since = row["timestampSec"]
            # The backwards recovery pass can supply real image flow before
            # the first segmented frame. Only an unsupported hold needs an
            # earlier observation to justify its geometry.
            held_too_long = v["source"] == "held_estimate" and (last_supported is None
                or not 0 < row["timestampSec"]-last_supported <= MAX_HOLD_SEC)
            flow_too_long = row["timestampSec"]-unobserved_since > 2.
            if held_too_long or flow_too_long:
                v.update(state="unavailable", source=None, points=[], head=None, tailBase=None,
                         box=None, orientationSource="unknown", ageSec=None, supportScore=0.)
        else:
            unobserved_since = None
        if v.get("source") in {"observed_geometry", "current_silhouette", "optical_flow"}:
            last_supported = row["timestampSec"]
        elif v.get("source") != "held_estimate":
            last_supported = None
        v["temporal"] = dict(version=VERSION, orientationState="unknown", margin=0., uncertaintyPx=None,
                             metricEligible=False)
        v["metricEligible"] = False
    _bridge_geometry(rows)
    for indices in _segments(rows):
        if cancelled():
            raise InterruptedError("Refinamento temporal cancelado")
        subset = [rows[i] for i in indices]
        visuals = [r["oftLayers"]["visualization"] for r in subset]
        paths = [_array(v["points"]) for v in visuals]
        times = np.array([r["timestampSec"] for r in subset])
        lengths = np.array([np.linalg.norm(p[-1]-p[0]) for p in paths])
        reference = float(np.median(lengths))
        evidence = [_evidence(r, p, reference) if v["source"] in {"observed_geometry", "current_silhouette"} else None
                    for r, p, v in zip(subset, paths, visuals)]
        locomotion, corrections, corroborated = _locomotion_evidence(subset, paths, times, evidence)
        tail_corrections, tail_corroborated = _tail_consensus(subset, times, evidence)
        corrections.update(tail_corrections)
        corroborated.update(tail_corroborated)
        for j in corroborated:
            direction, weight = evidence[j]
            evidence[j] = direction, weight*2.
        locomotion_index = -1
        if locomotion is not None:
            locomotion_index, item = locomotion
            evidence[locomotion_index] = item
        motions = []
        for row in subset:
            matrix = (row["oftLayers"].get("temporalEvidence") or {}).get("flowMatrix")
            motions.append(np.array(matrix, float) if matrix is not None else None)
        states, margins, directions = decode(paths, times, evidence, motions,
                                             corrections=corrections, return_direction=True)
        # Geometric point order has no anatomical identity. Align it before
        # smoothing even on unknown frames; do not reverse raw bodyAxis.
        aligned = []
        for j, path in enumerate(paths):
            if directions[j] == 0:
                path = path[::-1].copy()
            aligned.append(path)
        bridged = _bridge_orientation(states, directions, aligned, times, evidence, corroborated)
        lengths = [np.linalg.norm(p[-1]-p[0]) for p in aligned]
        length = max(5., float(np.median(lengths)))
        variances = [(length*(.015 if v["source"] == "observed_geometry" else .05 if v["source"] == "current_silhouette" else .15))**2 for v in visuals]
        smoothed, uncertainty = smooth(aligned, times, variances, length)
        tail_offsets = _tail_offsets(subset, aligned, times, states, evidence)
        anchors = [j for j, (state, item) in enumerate(zip(states, evidence)) if state != 2 and item is not None
                   and np.dot(aligned[j][-1]-aligned[j][0], item[0]) > 0]
        nearest = np.full(len(indices), -1, int)
        if anchors:
            # Linear forward/backward nearest anchor pass, bounded memory.
            anchors = np.array(anchors); insertion = np.searchsorted(times[anchors], times)
            before = anchors[np.maximum(0, insertion-1)]
            after = anchors[np.minimum(len(anchors)-1, insertion)]
            nearest = np.where(np.abs(times-times[before]) <= np.abs(times-times[after]), before, after)
        for j, (row, v) in enumerate(zip(subset, visuals)):
            if j % 128 == 0 and cancelled():
                raise InterruptedError("Refinamento temporal cancelado")
            path = smoothed[j]
            # Bound displacement relative to this frame; smoothing cannot move
            # a point outside the animal's currently observed foreground.
            displacement = path-aligned[j]
            maximum = max(1., lengths[j]*.08)
            path = aligned[j] + displacement * np.minimum(1., maximum/np.maximum(1e-9, np.linalg.norm(displacement, axis=1)))[:, None]
            contour = row.get("bodyAxisContour") or row.get("contour")
            polygon = None
            if contour and row.get("source") == "segmented":
                polygon = _array(contour).astype(np.float32)
                for k, point in enumerate(path):
                    if cv.pointPolygonTest(polygon, tuple(map(float, point)), False) < 0:
                        path[k] = aligned[j][k]
            v["points"] = [_point(p) for p in path]
            anchor = int(nearest[j])
            if states[j] != 2 and anchor >= 0 and v["source"] != "held_estimate":
                from oft_layers import head_location
                head, tail = path[-1], path[0]
                if row.get("contour") and row.get("source") == "segmented":
                    head = head_location(row["contour"], head, tail)
                    if polygon is not None and tail_offsets[j].any():
                        axis = path[-1]-tail
                        along, across = tail_offsets[j]
                        attachment = tail + along*axis + across*np.array([-axis[1], axis[0]])
                        full_polygon = polygon if contour is row["contour"] else _array(row["contour"]).astype(np.float32)
                        if cv.pointPolygonTest(full_polygon, tuple(map(float, attachment)), False) >= 0:
                            tail = attachment
                v.update(head=_point(head), tailBase=_point(tail), orientationSource="bidirectional_recovery",
                         ageSec=float(abs(times[j]-times[anchor])))
                v["temporal"].update(orientationState="estimated", anchorFrameIndex=subset[anchor]["frameIndex"],
                                     anchorKind="locomotion" if anchor == locomotion_index else "tail_silhouette")
                v.pop("directionAnchorFrameIndex", None)
                v["supportScore"] = float(min(1., margins[j]/6)*math.exp(-v["ageSec"]/5))
                if bridged[j] or v["source"] == "interpolated_geometry":
                    v["supportScore"] = min(.25, v["supportScore"])
                    v["temporal"]["occlusionBridge"] = True
                else:
                    _include_visible_tail(row, v, path[-1]-path[0], evidence[j])
            else:
                v.update(head=None, tailBase=None, orientationSource="unknown", supportScore=0.)
            v["temporal"].update(margin=float(margins[j]), uncertaintyPx=float(uncertainty[j]))
            changed += 1
    return changed

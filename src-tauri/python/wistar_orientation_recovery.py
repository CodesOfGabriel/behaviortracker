"""Opt-in orientation recovery from native OFT imagery and frozen Wistar pose.

Coordinates and definitions follow the first pass. Experimental estimates are
stored in a separate sidecar and are ineligible for locomotion metrics.
"""

import bisect
import json
from collections import Counter
from time import perf_counter

import cv2 as cv
import numpy as np

from arena import contains, open_field_tracking_mask, open_field_tracking_polygon
from body_axis import measure
from oft_continuity import curve
from oft_layers import silhouette
from wistar_lab import body_is_usable, decode, extract, search


SCHEMA = 'wistar-orientation-recovery-1'
POLICY = 'conservative_v2'
BARRIERS = ('camera_shift', 'intervention', 'animal_removed', 'identity_pending', 'ambiguous_identity')
TARGET_STATES = {'unknown', 'unoriented'}


def points(path):
    return np.array([(p["x"], p["y"]) for p in path], dtype=float)


def angle(vector):
    return float(np.degrees(np.arctan2(vector[1], vector[0])))


def separation(first, second, period=360):
    return abs((first - second + period / 2) % period - period / 2)


def image_path(pose):
    coords = (pose.get("skeleton") or {}).get("points") or []
    return points(coords) if len(coords) >= 2 else None


def partial_anchor(pose):
    skeleton = pose.get("skeleton") or {}
    if skeleton.get("state") != "geometry":
        return None, None
    path = image_path(pose)
    if path is None:
        return None, None
    chord = path[-1] - path[0]
    length = np.linalg.norm(chord)
    if length <= 0:
        return None, None
    landmarks = pose["landmarks"]
    anchors = [(name, landmarks[name]["point"], sign)
               for name, sign in (("head_midpoint", 1), ("tail_base", -1))
               if landmarks[name]["state"] == "observed" and landmarks[name]["point"]]
    if len(anchors) != 1:
        return None, None
    name, anchor, sign = anchors[0]
    along = chord / length
    displacement = points([anchor])[0] - (path[-1] + path[0]) / 2
    projection = displacement @ along
    offset = np.linalg.norm(displacement - projection * along)
    if not .22 * length <= abs(projection) <= .85 * length or offset > .4 * length:
        return None, None
    bearing = angle(chord * np.sign(projection) * sign)
    for other, head_side in (("nose", 1), ("neck", 1)):
        point = landmarks[other].get("point")
        if point:
            delta = (points([point])[0] - (path[-1] + path[0]) / 2) @ along
            if abs(delta) >= .22 * length and delta * projection * sign * head_side < 0:
                return None, None
    return bearing, name


def trunk_axis(contour):
    """Screen for an elongated principal axis stable at two trunk thicknesses."""
    if not contour or len(contour) < 3:
        return None
    polygon = points(contour)
    extent = np.ptp(polygon, axis=0)
    if min(extent) < 3:
        return None
    scale = min(1., 62 / max(extent))
    width, height = np.ceil(extent * scale).astype(int) + 5
    mask = np.zeros((height, width), dtype=np.uint8)
    scaled = np.rint((polygon - polygon.min(0)) * scale + 2).astype(np.int32)
    cv.fillPoly(mask, [scaled], 1)
    distance = cv.distanceTransform(mask, cv.DIST_L2, cv.DIST_MASK_PRECISE)
    maximum = distance.max()
    if maximum < 3:
        return None
    bearings, endpoints = [], None
    for fraction in (.38, .52):
        core = (distance >= fraction * maximum).astype(np.uint8)
        count, labels, stats, _ = cv.connectedComponentsWithStats(core, connectivity=8)
        if count < 2:
            return None
        component = 1 + np.argmax(stats[1:, cv.CC_STAT_AREA])
        if stats[component, cv.CC_STAT_AREA] < max(24, .85 * np.count_nonzero(core)):
            return None
        include = labels == component
        coords = np.column_stack(np.where(include)[::-1]).astype(float)
        covariance = np.cov(coords, rowvar=False, aweights=distance[include] ** 2)
        values, vectors = np.linalg.eigh(covariance)
        if values[1] / max(1., values[0]) < 2.5:
            return None
        axis = vectors[:, 1]
        bearings.append(angle(axis) % 180)
        if endpoints is None:
            center = np.average(coords, axis=0, weights=distance[include] ** 2)
            low, high = np.percentile((coords - center) @ axis, [2, 98])
            endpoints = (center + np.array([[low], [high]]) * axis - 2) / scale + polygon.min(0)
    return endpoints if separation(*bearings, 180) <= 12 else None


def signed_trunk(endpoints, landmarks):
    chord = endpoints[1] - endpoints[0]
    length = np.linalg.norm(chord)
    if length <= 0:
        return None, None
    axis = chord / length
    center = endpoints.mean(0)

    def projected(name):
        entry = landmarks[name]
        if entry["state"] != "observed" or not entry["point"]:
            return None
        offset = (points([entry["point"]])[0] - center) / length
        projection = offset @ axis
        if .18 <= abs(projection) <= 1.0 and np.linalg.norm(offset - projection * axis) <= .40:
            return projection
        return None

    tail = projected("tail_base")
    if tail is None:
        return None, None
    front = [(name, projected(name)) for name in ("head_midpoint", "nose", "neck")]
    front = [(name, projection) for name, projection in front if projection is not None]
    if not front or any(projection * tail >= 0 for _, projection in front):
        return None, None
    return angle(axis * -np.sign(tail)), "tail_base+" + "+".join(name for name, _ in front)


def box_array(box):
    return np.array([box[key] for key in ('x', 'y', 'width', 'height')], dtype=float)


def box_dict(bounds):
    return dict(zip(('x', 'y', 'width', 'height'), map(float, bounds)))


def point_dicts(values):
    return [{'x': float(x), 'y': float(y)} for x, y in values]


def detect_prior(index, samples, valid, base_contiguous=True):
    cursor = bisect.bisect_left(valid, index)
    if cursor == 0 or cursor == len(valid):
        return None
    left, right = valid[cursor - 1], valid[cursor]
    start, end, current = (samples[i]['timestampSec'] for i in (left, right, index))
    if not start < current < end or max(current - start, end - current) > .40:
        return None
    if base_contiguous and any(any(tag in (samples[i].get('reason') or '') for tag in BARRIERS)
                               for i in range(left + 1, right)):
        return None
    before, after = (box_array(samples[i]['bbox']) for i in (left, right))
    centers = np.array([b[:2] + .5 * b[2:] for b in (before, after)])
    size = np.maximum(before[2:], after[2:])
    if np.linalg.norm(centers[0] - centers[1]) > 1.3 * max(size):
        return None
    center = np.average(centers, axis=0, weights=(end - current, current - start))
    hint = np.r_[center - size * .65, size * 1.30]
    return hint, center, size, (left, right)


def expanded_component(frame, background, center, size, seed):
    span = max(size)
    low = np.maximum(0, (center - np.maximum(.95 * size, [.95 * span, .40 * span])).astype(int))
    high = np.minimum(frame.shape[1::-1], (center + np.maximum(.95 * size, [.95 * span, .40 * span])).astype(int))
    x, y = low
    right, bottom = high
    lab = cv.cvtColor(frame[y:bottom, x:right], cv.COLOR_BGR2LAB).astype(np.float32)
    ref = cv.cvtColor(background[y:bottom, x:right], cv.COLOR_BGR2LAB).astype(np.float32)
    delta = lab - ref
    delta -= np.median(delta.reshape(-1, 3), axis=0)
    changed = np.linalg.norm(delta * [.55, 1.4, 1.4], axis=2)
    color = None
    if seed and len(seed) >= 3:
        seed_mask = np.zeros(lab.shape[:2], np.uint8)
        cv.fillPoly(seed_mask, [np.rint(points(seed) - low).astype(np.int32)], 1)
        distance = cv.distanceTransform(seed_mask, cv.DIST_L2, 3)
        pixels = lab[distance >= max(2, .45 * distance.max())]
        if len(pixels) >= 20:
            seed_pixels = pixels[np.linalg.norm((pixels - np.median(pixels, axis=0)) * [.55, 1, 1], axis=1) < 11]
            if len(seed_pixels) >= .45 * len(pixels):
                color = np.linalg.norm((lab - np.median(seed_pixels, axis=0)) * [.45, 1, 1], axis=2)
    if color is None:
        return None
    radius = max(2, min(7, round(.04 * min(size))))
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (2 * radius + 1, 2 * radius + 1))
    candidates = []
    for cutoff in (10, 12):
        mask = np.uint8((changed >= cutoff) & (color <= 18))
        mask = cv.morphologyEx(cv.morphologyEx(mask, cv.MORPH_CLOSE, kernel), cv.MORPH_OPEN, kernel)
        variants = []
        for contour in cv.findContours(mask, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)[0]:
            a, b, w, h = cv.boundingRect(contour)
            area = cv.contourArea(contour)
            if a <= 2 or b <= 2 or a+w >= right-x-2 or b+h >= bottom-y-2:
                continue
            if not .20 <= area / np.prod(size) <= 2.4 or area / (w*h) < .35 or max(w,h) < .65 * span:
                continue
            shift = np.linalg.norm(np.array([a + .5*w, b + .5*h]) + low - center) / span
            if shift > .45:
                continue
            polygon = cv.approxPolyDP(contour, 1.5, True).reshape(-1, 2)
            coverage = np.zeros_like(mask)
            cv.fillPoly(coverage, [polygon], 1)
            seed_overlap = float(np.count_nonzero(coverage & seed_mask)) / max(1, np.count_nonzero(seed_mask))
            if seed_overlap < .43:
                continue
            variants.append((area / np.prod(size) + seed_overlap - shift,
                             {'bbox': box_dict([a+x, b+y, w, h]), 'contour': point_dicts(polygon + low),
                              'seedOverlap': seed_overlap, 'method': 'colour_and_background_multithreshold'}))
        variants.sort(key=lambda item: item[0], reverse=True)
        if not variants or len(variants) > 1 and variants[0][0] - variants[1][0] < .17:
            return None
        candidates.append(variants[0][1])
    one, two = [box_array(proposal['bbox']) for proposal in candidates]
    overlap = np.maximum(0, np.minimum(one[:2] + one[2:], two[:2] + two[2:]) - np.maximum(one[:2], two[:2]))
    intersection = np.prod(overlap)
    return candidates[0] if intersection / (np.prod(one[2:]) + np.prod(two[2:]) - intersection) >= .62 else None


def retry_crop(frame, background, floor_mask, prior, sample, tracking_mask, enclosure):
    frame = cv.bitwise_and(frame, frame, mask=tracking_mask)
    hint, center, size, _ = prior
    proposal = expanded_component(frame, background, center, size, sample.get('bodyAxisContour') or sample.get('contour'))
    if proposal is None:
        proposal = silhouette(frame, box_dict(hint), background, floor_mask)
        if proposal is not None:
            proposal['method'] = 'archived_silhouette_with_two_sided_search'
    if proposal is None:
        return None, 'no_unambiguous_image_component'
    box = box_array(proposal['bbox'])
    detected_center = box[:2] + .5 * box[2:]
    cx, cy = detected_center.astype(int)
    if not contains(detected_center, enclosure) or not tracking_mask[cy, cx]:
        return None, 'component_outside_tracking_area'
    displacement = np.linalg.norm(detected_center - center) / max(size)
    if displacement > .43 or not .27 <= np.prod(box[2:]) / np.prod(size) <= 2.2:
        return None, 'component_inconsistent_with_neighbours'
    if max(box[2:]) < .42 * max(size):
        return None, 'component_too_short'
    xy = points(proposal['contour']).round().astype(np.int32)
    if not tracking_mask[xy[:, 1], xy[:, 0]].all():
        return None, 'component_outside_tracking_area'
    low = xy.min(0)
    width, height = xy.max(0) - low + 1
    mask = np.zeros((height, width), dtype=np.uint8)
    cv.fillPoly(mask, [xy - low], 1)
    core = cv.distanceTransform(mask, cv.DIST_L2, 3)
    core = core >= max(2, .40 * core.max())
    if np.count_nonzero(core) < 28:
        return None, 'component_without_trunk_core'
    x, y = low
    found = frame[y:y+height, x:x+width][core].astype(np.float32)
    reference = background[y:y+height, x:x+width][core].astype(np.float32)
    change = np.linalg.norm(found - reference, axis=1)
    threshold, minimum = (14, .55) if proposal['method'] == 'colour_and_background_multithreshold' else (20, .65)
    foreground = float(np.mean(change >= threshold))
    if foreground < minimum:
        return None, 'static_or_low_contrast_component'
    proposal.update(foregroundFraction=foreground, centerDisplacement=float(displacement))
    return proposal, proposal['method']


def geometry(contour):
    base = measure(contour)
    straight = trunk_axis(contour)
    medial = curve(contour, straight[-1] - straight[0] if straight is not None else None)
    reasons = {'pcaReason': base['reason']}
    variants = {'pca': points(base['points']) if base['points'] else None, 'distanceCore': straight, 'medial': medial}
    if medial is not None:
        chord = float(np.linalg.norm(medial[-1] - medial[0]))
        length = float(np.linalg.norm(np.diff(medial, axis=0), axis=1).sum())
        reasons.update(curveToChord=length / max(chord, 1), chordPx=chord)
    if variants['pca'] is not None:
        return variants['pca'], 'pca', variants, reasons
    if base['reason'] in {'thin_mask', 'fragmented_body', 'invalid_contour'}:
        return None, None, variants, reasons
    if straight is not None and medial is not None:
        disagreement = separation(angle(straight[-1] - straight[0]), angle(medial[-1] - medial[0]), 180)
        reasons['coreMedialDisagreementDeg'] = disagreement
        if disagreement <= 20 and 1.04 <= reasons['curveToChord'] <= 1.60 and reasons['chordPx'] >= .60 * np.linalg.norm(straight[-1] - straight[0]):
            return medial, 'medial_core_agreement', variants, reasons
    if straight is not None:
        return straight, 'distance_core_stable_two_thicknesses', variants, reasons
    return None, None, variants, reasons


def pose_recrop(frame, prior):
    _, center, size, _ = prior
    windows = [search(box_dict(np.r_[center - size * factor / 2, size * factor])) for factor in (1.30, 1.52)]
    return [(window, extract(frame, window)) for window in windows]


def confirm_head(first, second, prior):
    _, center, size, _ = prior
    span = max(size)
    names = ('nose', 'head_midpoint', 'neck')
    if any(pose[name]['state'] != 'observed' for pose in (first, second) for name in names):
        return None
    a, b = (points([pose[name]['point'] for name in names]) for pose in (first, second))
    deviation = float(np.linalg.norm(a - b, axis=1).max())
    if deviation > max(6, .065 * span) or np.linalg.norm(b[1] - center) > .75 * span:
        return None
    front, back = b[0] - b[1], b[1] - b[2]
    if min(np.linalg.norm(front), np.linalg.norm(back)) < .045 * span:
        return None
    if np.linalg.norm(b[0] - b[2]) > .65 * span or separation(angle(front), angle(back)) > 40:
        return None
    return {'angleDeg': angle(b[0] - b[2]), 'maxLandmarkDeviationPx': deviation,
            'source': 'frozen_wistar_nose_and_neck_confirmed_in_two_crops'}


def wide_landmarks(first, second, head):
    combined = {name: dict(item) for name, item in second.items()}
    tail_a, tail_b = first['tail_base']['point'], second['tail_base']['point']
    if tail_b is not None and (tail_a is None or np.linalg.norm(np.diff(points([tail_a, tail_b]), axis=0)) > max(6, 2 * head['maxLandmarkDeviationPx'])):
        combined['tail_base'].update(point=None, state='unknown', reason='not_repeatable_in_two_wide_crops')
    return combined


def read_series(path):
    with path.open(encoding='utf-8') as stream:
        return [json.loads(line) for line in stream]


def native_frames(request, size, selected, samples, reader, cancelled):
    width, height = size
    config = request['config']
    cap = cv.VideoCapture(request['video'], cv.CAP_FFMPEG)
    last = -1
    if cap.isOpened():
        cap.set(cv.CAP_PROP_ORIENTATION_AUTO, int(config.get('autorotate', False)))
        try:
            for index in range(max(selected) + 1):
                if cancelled():
                    raise InterruptedError('Recuperação de orientação cancelada.')
                if not cap.grab():
                    break
                if index in selected:
                    ok, frame = cap.retrieve()
                    pts = cap.get(cv.CAP_PROP_POS_MSEC) / 1000
                    if not ok or frame.shape[:2] != (height, width) or abs(pts - samples[index]['timestampSec']) > .002:
                        break
                    last = index
                    if samples[index].get('arenaToVideo'):
                        from arena_motion import align_frame
                        frame = align_frame(frame, samples[index]['arenaToVideo'], size)
                    yield index, frame
            else:
                return
        finally:
            cap.release()
    else:
        cap.release()
    stream = reader(request['video'], request['ffmpeg'], width, height, autorotate=config.get('autorotate', False))
    try:
        for index in range(max(selected) + 1):
            if cancelled():
                raise InterruptedError('Recuperação de orientação cancelada.')
            frame = next(stream, None)
            if frame is None:
                raise ValueError('Vídeo interrompido na recuperação anatômica.')
            if index > last and index in selected:
                if samples[index].get('arenaToVideo'):
                    from arena_motion import align_frame
                    frame = align_frame(frame, samples[index]['arenaToVideo'], size)
                yield index, frame
    finally:
        stream.close()


def evidence(item, path, source, bearing=None, anchor=None):
    item['bodyAxisDeg'] = angle(path[-1] - path[0]) % 180
    item['orientation'] = {'level': 2 if bearing is not None else 3,
                           'state': 'estimated' if bearing is not None else 'unoriented',
                           'angleDeg': bearing if bearing is not None else item['bodyAxisDeg'],
                           'source': f'{source}:{anchor}' if anchor else source, 'uncertainty': 'uncalibrated'}
    item['skeleton'] = {'points': point_dicts(path), 'state': 'estimated' if bearing is not None else 'geometry',
                        'source': source, 'anatomicalLandmarks': False}


def from_contour(item, contour, landmarks):
    path, source, _, _ = geometry(contour)
    if path is not None:
        direction, anchor = signed_trunk(path[[0, -1]], landmarks)
        evidence(item, path, source, direction, anchor)


def recover_native(frame, background, floor, prior, sample, infer, size, item, tracking_mask, enclosure):
    proposal, reason = retry_crop(frame, background, floor, prior, sample, tracking_mask, enclosure)
    item['cropReason'] = reason
    if proposal is not None:
        crop = search(proposal['bbox'])
        landmarks = decode(infer([extract(frame, crop)])[0], crop, *size)
        item.update(recoveredTrackingBox=proposal['bbox'], anatomicalSearchBox=crop, landmarks=landmarks)
        from_contour(item, proposal['contour'], landmarks)
        return
    crops, patches = zip(*pose_recrop(frame, prior))
    poses = [decode(values, crop, *size) for values, crop in zip(infer(patches), crops, strict=True)]
    head = confirm_head(*poses, prior)
    item['wideCropCandidates'] = [{'box': crop, 'landmarks': pose} for crop, pose in zip(crops, poses, strict=True)]
    if head is not None:
        item.update(anatomicalSearchBox=crops[-1], landmarks=wide_landmarks(*poses, head), headDirection=head,
                    cropReason='wide_crop_with_repeatable_head')


def run(request, root, size, infer, digest, reader, cancelled, progress):
    started = perf_counter()
    progress(0, 0)
    samples = read_series(root / 'samples.jsonl')
    poses = read_series(root / 'wistar-lab.jsonl')
    prior_indices = [i for i, (sample, pose) in enumerate(zip(samples, poses, strict=True))
                     if pose['anatomicalSearchBox'] is not None and body_is_usable(sample)]
    selected, results = {}, {}
    for i, (sample, pose) in enumerate(zip(samples, poses, strict=True)):
        if cancelled():
            raise InterruptedError('Recuperação de orientação cancelada.')
        if (sample['frameIndex'], pose['frameIndex'], pose['timestampSec'], pose['modelSha256']) != (i, i, sample['timestampSec'], digest):
            raise ValueError('Relógio ou modelo divergente na recuperação da orientação.')
        if pose['orientation']['state'] not in TARGET_STATES:
            continue
        item = {'schemaVersion': SCHEMA, 'frameIndex': i, 'timestampSec': pose['timestampSec'], 'metricEligible': False}
        if pose['anatomicalSearchBox'] is None:
            prior = detect_prior(i, samples, prior_indices)
            if prior is not None:
                selected[i] = prior
                results[i] = item
            continue
        if pose['orientation']['state'] == 'unoriented':
            bearing, anchor = partial_anchor(pose)
            if bearing is not None:
                evidence(item, image_path(pose), 'body_contour', bearing, anchor)
        elif (sample.get('bodyAxis') or {}).get('reason') == 'concave_body':
            contour = sample.get('bodyAxisContour') or sample.get('contour')
            if contour:
                from_contour(item, contour, pose['landmarks'])
        if 'orientation' in item:
            results[i] = item

    progress(0, len(selected))
    if selected:
        background = cv.imdecode(np.fromfile(root / 'background-reference.png', dtype=np.uint8), cv.IMREAD_COLOR)
        if background is None:
            raise ValueError('Fundo original indisponível para recuperar recortes.')
        background = cv.resize(background, size, interpolation=cv.INTER_LINEAR)
        arena = request['config']['arena']
        tracking_mask = open_field_tracking_mask(arena, *size)
        enclosure = open_field_tracking_polygon(arena, *size)
        background = cv.bitwise_and(background, background, mask=tracking_mask)
        floor = np.zeros(background.shape[:2], np.uint8)
        cv.fillPoly(floor, [np.rint(points(arena['cornersPx'])).astype(np.int32)], 255)
        frames = native_frames(request, size, selected, samples, reader, cancelled)
        try:
            for done, (i, frame) in enumerate(frames, 1):
                recover_native(frame, background, floor, selected[i], samples[i], infer, size, results[i],
                               tracking_mask, enclosure)
                if done % 8 == 0 or done == len(selected):
                    progress(done, len(selected))
        finally:
            frames.close()
    counts = Counter((item.get('orientation') or {}).get('state', 'unknown') for item in results.values())
    target = root / 'wistar-orientation-recovery.jsonl'
    temporary = target.with_suffix('.tmp')
    try:
        with temporary.open('w', encoding='utf-8') as output:
            for i in sorted(results):
                output.write(json.dumps(results[i], allow_nan=False, separators=(',', ':')) + '\n')
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    return {'policy': POLICY, 'records': len(results), 'newSigned': counts['estimated'],
            'newUnsigned': sum((item.get('orientation') or {}).get('state') == 'unoriented' and
                               poses[i]['orientation']['state'] == 'unknown' for i, item in results.items()),
            'newCrops': sum('anatomicalSearchBox' in item for item in results.values()),
            'headDirectionOnly': sum('headDirection' in item for item in results.values()), 'elapsedSec': perf_counter() - started}

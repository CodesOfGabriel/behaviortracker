import type { Point, PoseSample } from "../types";

const names = ["nose", "head_midpoint", "neck", "mid_back", "tail_base"] as const;
type Landmark = typeof names[number];
export type PreviewLandmarks = Partial<Record<Landmark, { point: Point; state: "observed" | "interpolated" }>>;

// Keep the preview rules in sync with src-tauri/python/resnet_preview.py.
const maxFrameSec = .06;
const jitterPx = 4;
const bridgePx = 12;
const filterTimeSec = .024;
const spikePx = 24;
const reliableScore = .68;
const hiddenReasons = new Set(["camera_shift", "occluded", "researcher_intervention", "researcher_intervention_pending", "animal_removed"]);

export function toSourcePoint(point: Point, matrix: PoseSample["arenaToVideo"]): Point {
  if (!matrix) return point;
  const [a, b, c, d, e, f] = matrix;
  return { x: a * point.x + b * point.y + c, y: d * point.x + e * point.y + f };
}

function usable(sample: PoseSample) {
  const { wistarLab: pose, localQuality } = sample;
  return pose?.modelId === "oft_resnet50_d" && pose.timestampSec === sample.timestampSec
    && pose.frameIndex === sample.frameIndex && sample.source === "segmented"
    && sample.status !== "missing" && sample.status !== "jump" && sample.trackingAccepted !== false
    && !hiddenReasons.has(sample.reason ?? "")
    && (!localQuality || (localQuality.tracking === "observed" && localQuality.identity !== "unverified"));
}

function adjacent(a: PoseSample, b: PoseSample) {
  const dt = b.timestampSec - a.timestampSec;
  return b.frameIndex === a.frameIndex + 1 && dt > 0 && dt <= maxFrameSec
    && a.localQuality?.identity === b.localQuality?.identity;
}

function accepted(sample: PoseSample, name: Landmark) {
  const landmark = sample.wistarLab?.landmarks[name];
  const point = landmark?.point;
  return landmark?.state === "observed" && point && Number.isFinite(point.x) && Number.isFinite(point.y)
    ? toSourcePoint(point, sample.arenaToVideo) : undefined;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const blend = (a: Point, b: Point, weight: number): Point => ({
  x: a.x + (b.x - a.x) * weight,
  y: a.y + (b.y - a.y) * weight,
});

function hasSupportingLandmarks(before: PoseSample, current: PoseSample, after: PoseSample, name: Landmark) {
  return names.filter(other => {
    if (other === name) return false;
    const a = accepted(before, other), b = accepted(current, other), c = accepted(after, other);
    return a && b && c && distance(a, b) <= bridgePx && distance(b, c) <= bridgePx;
  }).length >= 2;
}

function reliableNeighbor(samples: readonly PoseSample[], index: number, direction: -1 | 1, name: Landmark) {
  for (let offset = 1; offset <= 3; offset++) {
    const next = samples[index + direction * offset], prior = samples[index + direction * (offset - 1)];
    if (!next || !usable(next) || !(direction < 0 ? adjacent(next, prior) : adjacent(prior, next))) return;
    const point = accepted(next, name);
    if (point) return (next.wistarLab?.landmarks[name]?.score ?? 0) >= reliableScore ? { sample: next, point, offset } : undefined;
    if (next.wistarLab?.landmarks[name]?.reason !== "below_threshold") return;
  }
}

function nearCropEdge(sample: PoseSample, name: Landmark) {
  const box = sample.wistarLab?.anatomicalSearchBox, point = sample.wistarLab?.landmarks[name]?.point;
  if (!box || !point || box.width <= 0 || box.height <= 0) return false;
  const x = (point.x - box.x) / box.width, y = (point.y - box.y) / box.height;
  return Math.min(x, 1 - x, y, 1 - y) <= .05;
}

function isolatedSpike(samples: readonly PoseSample[], index: number, name: Landmark) {
  const sample = samples[index], previous = samples[index - 1], next = samples[index + 1];
  const point = accepted(sample, name);
  if (!point || !previous || !next || sample.localQuality?.identity !== "consistent"
      || !usable(sample) || !usable(previous) || !usable(next)) return;
  const left = reliableNeighbor(samples, index, -1, name), right = reliableNeighbor(samples, index, 1, name);
  if (!left || !right || distance(left.point, right.point) > bridgePx
      || Math.min(distance(left.point, point), distance(point, right.point)) < spikePx
      || !hasSupportingLandmarks(previous, sample, next, name)) return;
  if (left.offset === 1 && right.offset === 1) {
    return { point: blend(left.point, right.point, (sample.timestampSec - left.sample.timestampSec)
      / (right.sample.timestampSec - left.sample.timestampSec)) };
  }
  // A high-scoring jump against the edge of a clipped crop can sit between
  // rejected frames. Suppress it without bridging that longer missing span.
  if (nearCropEdge(sample, name)) return {};
}

function bridgesDropout(before: PoseSample | undefined, current: PoseSample, after: PoseSample | undefined, name: Landmark) {
  const missing = current.wistarLab?.landmarks[name];
  if (!before || !after || missing?.reason !== "below_threshold" || !usable(before) || !usable(after)
      || current.localQuality?.identity !== "consistent" || !adjacent(before, current) || !adjacent(current, after)) return;
  const left = accepted(before, name), right = accepted(after, name);
  if (!left || !right || distance(left, right) > bridgePx) return;
  if (!hasSupportingLandmarks(before, current, after, name)) return;
  return blend(left, right, (current.timestampSec - before.timestampSec) / (after.timestampSec - before.timestampSec));
}

/** Presentation-only coordinates keyed by saved frame. Seeking needs no filter history. */
export function prepareResnetPreview(samples: readonly PoseSample[]) {
  const ordered = samples.filter(sample => sample.wistarLab?.modelId === "oft_resnet50_d").sort((a, b) => a.frameIndex - b.frameIndex);
  const result = new Map<number, PreviewLandmarks>();
  for (const [index, sample] of ordered.entries()) {
    const points: PreviewLandmarks = {};
    result.set(sample.frameIndex, points);
    if (!usable(sample)) continue;
    const previous = ordered[index - 1];
    const prior = previous && usable(previous) && adjacent(previous, sample) ? result.get(previous.frameIndex) : undefined;
    const dt = previous ? sample.timestampSec - previous.timestampSec : 0;
    for (const name of names) {
      const spike = isolatedSpike(ordered, index, name);
      if (spike) {
        if (spike.point) points[name] = { point: spike.point, state: "interpolated" };
        continue;
      }
      const point = accepted(sample, name);
      if (point) {
        const last = prior?.[name];
        const rawPrevious = last?.state === "observed" && accepted(previous, name);
        const shift = rawPrevious ? distance(rawPrevious, point) : jitterPx;
        const weight = 1 - Math.exp(-dt / filterTimeSec) * Math.max(0, 1 - (shift / jitterPx) ** 2);
        points[name] = { point: last && shift < jitterPx ? blend(last.point, point, weight) : point, state: "observed" };
      } else if (previous && ordered[index + 1] &&
                 !isolatedSpike(ordered, index - 1, name) && !isolatedSpike(ordered, index + 1, name)) {
        const interpolated = bridgesDropout(previous, sample, ordered[index + 1], name);
        if (interpolated) points[name] = { point: interpolated, state: "interpolated" };
      }
    }
  }
  return result;
}

import { t } from "../i18n";
import type { Point, PoseSample, PoseStatus } from "../types";

export const LAYERED_SKELETON_EDGES: [string,string][] = [
  ...Array.from({length:6},(_,i)=>[`body_axis_${i}`,`body_axis_${i+1}`] as [string,string]),
  ["head_midpoint","mouse_center"],["mouse_center","tail_base"],
];

export function visiblePose(sample: PoseSample | undefined): sample is PoseSample & {xPx:number;yPx:number} {
  return drawablePose(sample) && (sample.source === "manual" || sample.likelihood >= .5
    || sample.source === "recovered" && sample.processingVersion === "oft-layers-1");
}

/** Somente evidência observada confiável ou confirmação humana entra nas métricas. */
export function metricEligible(sample: PoseSample | undefined) {
  return drawablePose(sample) && sample.status === "valid"
    && sample.spatialRegion !== "outside"
    && sample.source !== "predicted" && sample.source !== "recovered"
    && (sample.source === "manual" || sample.trackingAccepted !== false
      && (!sample.localQuality || sample.localQuality.tracking === "observed" && sample.localQuality.geometry === "floor"))
    && (sample.source === "manual"
      || (sample.source !== "segmented" && sample.metricReference === "box_center" && sample.bbox != null)
      || (sample.source === "segmented" ? ["silhouette_centroid", "box_center"].includes(sample.metricReference ?? "")
        && sample.referenceApproved === true && sample.spatialRegion === "floor"
        : sample.likelihood >= .6));
}

function hasObservedPresence(sample: PoseSample) {
  if (sample.spatialRegion === "outside" || sample.reason === "camera_shift"
    || sample.status === "out_of_arena" || sample.status === "jump"
    || sample.source === "predicted" || sample.source === "recovered") return false;
  if (sample.source === "manual") return metricEligible(sample);
  if (sample.trackingAccepted === false || sample.localQuality && sample.localQuality.tracking !== "observed") return false;
  if (sample.source === "segmented") return drawablePose(sample) && (sample.trackingAccepted === true || metricEligible(sample));
  // Algumas execuções guardam a caixa observada mesmo quando falta a pose.
  const box = sample.bbox;
  return Boolean(box && [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.width > 0 && box.height > 0)
    || sample.status === "valid" && drawablePose(sample) && sample.likelihood >= .6;
}

/** Usa presença observada mesmo se a geometria ainda não permitir medir o deslocamento. */
export function observedPresenceStart(samples: readonly PoseSample[]): number | null {
  let start: number | null = null;
  for (const sample of samples) {
    if (Number.isFinite(sample.timestampSec) && sample.timestampSec >= 0 && hasObservedPresence(sample)) {
      start = Math.min(start ?? sample.timestampSec, sample.timestampSec);
    }
  }
  return start;
}

export function originalPose(sample: PoseSample): PoseSample {
  if (!sample.original) return sample;
  const { original, ...rest } = sample;
  return { ...rest, ...original, supportCount: original.supportCount, supportTotal: original.supportTotal,
    bbox: original.bbox, contour: original.contour, metricReference: original.metricReference, referenceApproved: original.referenceApproved,
    source: original.source ?? "detected" };
}

export function poseSourceLabel(sample: PoseSample | undefined) {
  return sample?.source === "segmented" ? sample.metricReference === "box_center" ? t("Caixa segmentada · referência 2D") : t("Silhueta segmentada · referência 2D") : sample?.source === "manual" ? t("Confirmado manualmente") : sample?.source === "recovered"
    ? t("Recuperado · revisar") : sample?.source === "predicted" ? t("Previsão · fora das métricas") : t("Detecção original");
}

export function inferredFps(samples: PoseSample[], fallback: number | null = null) {
  const first = samples[0];
  const last = samples.find((sample) => first && sample.frameIndex > first.frameIndex && sample.timestampSec > first.timestampSec);
  const fps = first && last ? (last.frameIndex - first.frameIndex) / (last.timestampSec - first.timestampSec) : fallback;
  return fps && Number.isFinite(fps) && fps > 0 ? fps : 30;
}

/** Mantém o relógio dos frames mesmo quando o modelo omite a parte de referência. */
export function referencePoseSamples(samples: PoseSample[], keypoint: string): PoseSample[] {
  const frames = new Map<number, PoseSample>();
  const points = new Map<number, PoseSample>();
  const frameSamples = new Map<number, PoseSample[]>();
  for (const sample of samples) {
    if (!frames.has(sample.frameIndex)) frames.set(sample.frameIndex, sample);
    frameSamples.set(sample.frameIndex, [...(frameSamples.get(sample.frameIndex) ?? []), sample]);
    if (sample.keypoint === keypoint) points.set(sample.frameIndex, sample);
  }
  return [...frames.values()].map((frame) => {
    const point = points.get(frame.frameIndex);
    if (point && metricEligible(point)) return point;
    // A caixa do detector existe independentemente da confiança na pose.
    // Previsões e recuperações conservam sua origem e nunca viram detecção.
    const boxSample = frameSamples.get(frame.frameIndex)?.find((sample) => sample.bbox
      && (sample.source === "detected" || sample.source === undefined) && sample.trackingAccepted !== false
      && sample.spatialRegion !== "wall_projection" && sample.spatialRegion !== "outside"
      && (!sample.localQuality || sample.localQuality.tracking === "observed" && sample.localQuality.geometry === "floor"));
    const box = boxSample?.bbox;
    if (box) {
      return {
        ...boxSample,
        keypoint,
        xPx: box.x + box.width / 2,
        yPx: box.y + box.height / 2,
        bbox: box,
        likelihood: boxSample.likelihood,
        status: "valid" as const,
        source: "detected" as const,
        metricReference: "box_center" as const,
        spatialRegion: "unknown" as const,
      };
    }
    const layered=frameSamples.get(frame.frameIndex)?.find(sample=>sample.oftLayers);
    return {
      frameIndex: frame.frameIndex, timestampSec: frame.timestampSec, keypoint,
      xPx: null, yPx: null, likelihood: 0, status: "missing" as const, source: "detected" as const,
      ...(layered ? {bodyAxis: layered.bodyAxis, oftLayers: layered.oftLayers, reason: layered.reason} : {}),
    };
  }).sort((a, b) => a.timestampSec - b.timestampSec || a.frameIndex - b.frameIndex);
}

export function qualityTimelineBins(samples: PoseSample[], duration: number, count = 120): PoseStatus[] {
  if (!samples.length || !(duration > 0) || count < 1) return [];
  const severity: Record<PoseStatus, number> = { valid: 0, low_confidence: 1, jump: 2, missing: 3, out_of_arena: 3 };
  const tolerance = 1.1 / inferredFps(samples);
  return Array.from({ length: count }, (_, index) => {
    const start = index / count * duration, end = (index + 1) / count * duration;
    const middle = (start + end) / 2;
    const nearest = samples.reduce((a, b) => Math.abs(a.timestampSec - middle) < Math.abs(b.timestampSec - middle) ? a : b);
    const nearby = Math.abs(nearest.timestampSec - middle) <= tolerance;
    const inBin = samples.filter((sample) => sample.timestampSec >= start && sample.timestampSec < end);
    if (nearby) inBin.push(nearest);
    return inBin.reduce<PoseStatus>((worst, sample) => {
      const status = sample.source === "recovered" && sample.status === "valid" ? "low_confidence" : sample.status;
      return severity[status] > severity[worst] ? status : worst;
    }, nearby ? "valid" : "missing");
  });
}

export function drawablePose(sample: PoseSample | undefined): sample is PoseSample & { xPx: number; yPx: number } {
  return Boolean(sample && sample.status !== "missing" && sample.status !== "out_of_arena"
    && (sample.source === "manual" || sample.trackingAccepted !== false)
    && sample.xPx != null && sample.yPx != null && Number.isFinite(sample.xPx) && Number.isFinite(sample.yPx)
    && sample.xPx >= 0 && sample.yPx >= 0);
}

export function confidenceLabel(sample: PoseSample | undefined) {
  if (sample?.source === "segmented") return sample.metricReference === "box_center" ? t("Caixa") : t("Silhueta");
  if (sample?.source === "manual") return "Manual";
  if (sample?.source === "predicted") return t("Previsto");
  if (sample?.source === "recovered") return t("Revisar");
  return sample && sample.status !== "missing" && Number.isFinite(sample.likelihood) && sample.likelihood > 0 && sample.likelihood <= 1
    ? `${Math.round(sample.likelihood * 100)}%` : "—";
}

export function trajectorySegments(samples: PoseSample[]): Point[][] {
  const segments: Point[][] = [];
  let current: Point[] = [];
  let previous: PoseSample | undefined;
  const family = (sample: PoseSample) => sample.source === "recovered" || sample.source === "predicted" ? sample.source : "observed";
  for (const sample of samples) {
    const usable = drawablePose(sample) && sample.status !== "jump";
    if (!usable || (previous && (sample.frameIndex !== previous.frameIndex + 1 || family(sample) !== family(previous)))) {
      if (current.length > 1) segments.push(current);
      current = [];
    }
    if (usable) current.push({ x: sample.xPx, y: sample.yPx });
    previous = usable ? sample : undefined;
  }
  if (current.length > 1) segments.push(current);
  return segments;
}

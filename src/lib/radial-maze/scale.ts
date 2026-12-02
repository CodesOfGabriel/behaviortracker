import type { Point, PoseSample, RadialMazeExperiment } from "../../types";
import { pointInPolygon } from "./geometry";

// Botero-González, Growth chart for male Wistar rat: nose tip to tail base at 77 days.
export const WISTAR_REFERENCE_LENGTH_CM = 19.09;
export const WISTAR_REFERENCE_SOURCE = "https://vetpract.in/contents/growth-chart-for-male-wistar-rat";

export function ramSpatialScale(samples: readonly PoseSample[], experiment: RadialMazeExperiment) {
  const measured = experiment.spatialCalibration?.pixelsPerCm;
  if (measured != null && Number.isFinite(measured) && measured > 0) return { method: "planar_uniform" as const, pixelsPerCm: measured };

  const contour = experiment.geometry.walkablePolygonPx;
  const inside = (point: Point) => Number.isFinite(point.x) && Number.isFinite(point.y)
    && (!contour || pointInPolygon(point, contour));
  const lengths: number[] = [];
  for (const sample of samples) {
    if (sample.status !== "valid" || sample.source === "predicted" || sample.source === "recovered" || sample.source === "manual") continue;
    let length = sample.ramBodyLengthPx;
    const anchors = sample.wistarLab?.landmarks;
    if (anchors?.nose.state === "observed" && anchors.tail_base.state === "observed") {
      const nose = anchors.nose.point, tail = anchors.tail_base.point;
      if (nose && tail && inside(nose) && inside(tail)) length = Math.hypot(nose.x - tail.x, nose.y - tail.y);
    }
    if (length != null && Number.isFinite(length) && length >= 8 && length <= Math.hypot(experiment.video.width, experiment.video.height)) lengths.push(length);
  }
  if (lengths.length < 8) return null;
  lengths.sort((a, b) => a - b);
  // A high quantile reduces the effect of foreshortened postures without choosing a single maximum.
  const bodyLengthPx = lengths[Math.floor((lengths.length - 1) * .8)];
  const referenceLengthCm = experiment.wistarReferenceLengthCm ?? WISTAR_REFERENCE_LENGTH_CM;
  if (!Number.isFinite(referenceLengthCm) || referenceLengthCm <= 0) return null;
  return { method: "wistar_body_reference" as const, pixelsPerCm: bodyLengthPx / referenceLengthCm,
    bodyLengthPx, referenceLengthCm, source: experiment.wistarReferenceLengthCm == null ? WISTAR_REFERENCE_SOURCE : null, framesUsed: lengths.length };
}

import type { PoseSample } from "../types";

/** Apply the current camera view to coordinates measured against the calibrated arena. */
export function arenaVideoTransform(sample?: PoseSample) {
  const matrix = sample?.arenaToVideo;
  if (!matrix) return undefined;
  const [a, b, c, d, e, f] = matrix;
  return `matrix(${a} ${d} ${b} ${e} ${c} ${f})`;
}

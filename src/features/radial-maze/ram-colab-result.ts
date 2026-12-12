import { t } from "../../i18n";
import type { PoseSample, RadialMazeExperiment } from "../../types";
import type { RamRewardAssessment } from "../../lib/radial-maze/rewards";

type RamFrame = { frame: number; timestampSec: number; mouseCenter: { x: number; y: number } | null; likelihood: number | null; qualityFlags: string[]; bodyLengthPx?: number };
export type RamTrackingResult = { schemaVersion: "ram-tracking-1"; protocol: "radial_arm_maze";
  engineId: "wistar_ram_hybrid_v1"; analysisStatus: "EXPERIMENTAL_NOT_FOR_METRICS";
  jobId: string; modelBundleId: string; geometry: { revision: number; walkableMaskVersion: string; walkablePolygonPx: { x: number; y: number }[]; sourceWidth: number; sourceHeight: number };
  video: { sha256: string; originalSha256: string; width: number; height: number };
  frameCount: number; fps: number; observedFrames: number; frames: RamFrame[]; behaviorMetrics: null; rewardAssessment?: RamRewardAssessment };

export function parseRamResult(text: string): RamTrackingResult {
  const value = JSON.parse(text) as RamTrackingResult;
  if (value.schemaVersion !== "ram-tracking-1" || value.protocol !== "radial_arm_maze"
    || value.engineId !== "wistar_ram_hybrid_v1" || value.analysisStatus !== "EXPERIMENTAL_NOT_FOR_METRICS"
    || value.behaviorMetrics !== null || !Array.isArray(value.frames) || value.frames.length !== value.frameCount
    || !Number.isFinite(value.fps) || value.fps <= 0 || !Array.isArray(value.geometry?.walkablePolygonPx)) {
    throw new Error(t("O resultado RAM não corresponde ao contrato de tracking experimental."));
  }
  return value;
}

export function ramColabSamples(result: RamTrackingResult): PoseSample[] {
  return result.frames.map(row => ({ frameIndex: row.frame, timestampSec: row.timestampSec, keypoint: "mouse_center",
    xPx: row.mouseCenter?.x ?? null, yPx: row.mouseCenter?.y ?? null, likelihood: row.likelihood ?? 0,
    source: "detected", status: row.mouseCenter ? "valid" : "missing", ramBodyLengthPx: row.bodyLengthPx }));
}

export function ramColabSourceSamples(result: RamTrackingResult, experiment: RadialMazeExperiment, samples = ramColabSamples(result)) {
  const { sourceWidth, sourceHeight } = result.geometry;
  const { width, height } = result.video;
  if (sourceWidth !== experiment.video.width || sourceHeight !== experiment.video.height
    || !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return null;
  return samples.map(row => ({ ...row, xPx: row.xPx == null ? null : row.xPx * sourceWidth / width,
    yPx: row.yPx == null ? null : row.yPx * sourceHeight / height }));
}

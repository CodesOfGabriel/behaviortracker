import { t } from "../../i18n";
import { FST_ENGINE, FST_VERSION, type FstResult } from "../../lib/fst";

export function parseFstResult(text: string): FstResult {
  const value = JSON.parse(text) as FstResult;
  if (value.schemaVersion !== "fst-result-1" || value.protocol !== "forced_swim" || value.engineId !== FST_ENGINE ||
      value.analysisVersion !== FST_VERSION || !Array.isArray(value.frames) || !Array.isArray(value.keypointNames) || !value.poseArrays || !Array.isArray(value.tanks) ||
      !Array.isArray(value.subjects) || !Array.isArray(value.reviewShortlist) || !value.insufficientIntervals || !Number.isFinite(value.video?.fps) || value.video.fps <= 0 ||
      !Number.isInteger(value.video.frameCount) || value.video.frameCount < 1 ||
      value.frames.some(frame => !["IN_TANK","NOT_IN_TANK","UNCERTAIN"].includes(frame.presence) || frame.classification !== "NOT_CLASSIFIED" || (frame.presence !== "IN_TANK" && frame.bbox !== null))) {
    throw new Error(t("Contrato do resultado FST incompatível."));
  }
  return value;
}

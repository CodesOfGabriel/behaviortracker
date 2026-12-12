import { getAppLanguage, t } from "../../i18n";
import type { LocalJob } from "./api";

export const noTrackingMessage = "A execução terminou sem localizar o animal. Execute a análise novamente e confira a calibração da arena.";

export function hasNoTracking(job: LocalJob) {
  const frames = job.report.framesProcessed ?? 0;
  return job.state === "succeeded" && frames > 0 && job.report.counts?.missing === frames;
}

export function hasLearnedCrops(job: LocalJob) {
  const anatomy = job.report.wistarLab;
  return anatomy?.cropSource === "learned_landmark_region_v1" && (anatomy.counts.inferredCrops ?? 0) > 0;
}

export function localTrackingWarning(job?: LocalJob | null) {
  if (job?.state !== "succeeded") return null;
  if (hasNoTracking(job)) return hasLearnedCrops(job)
    ? { label: t("Sem trajetória OpenCV"), heading: t("Trajetória indisponível"), message: t("Os recortes do localizador experimental estão disponíveis. A trajetória OpenCV está indisponível nesta execução.") }
    : { label: t("Sem rastreamento"), heading: t("Animal não localizado"), message: t(noTrackingMessage) };
  const { trackingTermination, cameraUncertainFrames, cameraMotionState, reasonCounts } = job.report;
  if (trackingTermination?.reason === "researcher_intervention") {
    const seconds = trackingTermination.timestampSec;
    const time = seconds != null && Number.isFinite(seconds) ? t(" aos {0} s", seconds.toLocaleString(getAppLanguage(), { maximumFractionDigits: 2 })) : "";
    return { label: t("Rastreamento interrompido"), heading: t("Rastreamento parcial"),
      message: t("O detector sinalizou uma possível intervenção{0} e interrompeu o rastreamento. Revise esse trecho no vídeo.", time) };
  }
  const affected = Math.max(cameraUncertainFrames ?? 0, reasonCounts?.camera_shift ?? 0);
  if (affected > 0 || cameraMotionState === "drift") return { label: t("Movimento da câmera"), heading: t("Rastreamento parcial"),
    message: affected > 0 ? t("A posição da arena ficou incerta em {0} quadros, que ficaram fora das métricas.", affected.toLocaleString(getAppLanguage()))
      : t("O detector registrou movimento da câmera em relação à calibração.") };
  return null;
}

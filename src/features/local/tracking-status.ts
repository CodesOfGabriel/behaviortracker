import type { LocalJob } from "./api";

export const noTrackingMessage = "A execução terminou sem localizar o animal. Execute a análise novamente e confira a calibração da arena.";

export function hasNoTracking(job: LocalJob) {
  const frames = job.report.framesProcessed ?? 0;
  return job.state === "succeeded" && frames > 0 && job.report.counts?.missing === frames;
}

export function localTrackingWarning(job?: LocalJob | null) {
  if (job?.state !== "succeeded") return null;
  if (hasNoTracking(job)) return { label: "Sem rastreamento", heading: "Animal não localizado", message: noTrackingMessage };
  const { trackingTermination, cameraUncertainFrames, cameraMotionState, reasonCounts } = job.report;
  if (trackingTermination?.reason === "researcher_intervention") {
    const seconds = trackingTermination.timestampSec;
    const time = seconds != null && Number.isFinite(seconds) ? ` aos ${seconds.toLocaleString("pt-BR", { maximumFractionDigits: 2 })} s` : "";
    return { label: "Rastreamento interrompido", heading: "Rastreamento parcial",
      message: `O detector sinalizou uma possível intervenção${time} e interrompeu o rastreamento. Revise esse trecho no vídeo.` };
  }
  const affected = Math.max(cameraUncertainFrames ?? 0, reasonCounts?.camera_shift ?? 0);
  if (affected > 0 || cameraMotionState === "drift") return { label: "Movimento da câmera", heading: "Rastreamento parcial",
    message: affected > 0 ? `A posição da arena ficou incerta em ${affected.toLocaleString("pt-BR")} quadros, que ficaram fora das métricas.`
      : "O detector registrou movimento da câmera em relação à calibração." };
  return null;
}

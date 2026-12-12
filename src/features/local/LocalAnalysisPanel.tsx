import { getAppLanguage, t } from "../../i18n";
import type { LocalAnalysisControls } from "../results/AnalysisWorkspace";
import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Info } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { formatBytes } from "../../lib/format";
import { useAppStore } from "../../store/AppStore";
import type { OpenFieldExperiment, TrackingSelection } from "../../types";
import { loadStagedVideo, videoPreparationMessage, type VideoPreparationProgress } from "../colab/analysis";
import { isTauriRuntime } from "../colab/connection";
import { cancelLocalJob, listLocalJobs, stageLocalOriginal, startLocalJob, type LocalJob } from "./api";
import { localTrackingWarning } from "./tracking-status";

const stateLabel: Record<LocalJob["state"], string> = {
  queued: "Na fila", running: "Em andamento", succeeded: "Concluída",
  failed: "Falhou", cancelled: "Cancelada",
};

function message(reason: unknown) {
  return typeof reason === "string" ? reason : reason instanceof Error ? reason.message : String(reason);
}

function acceptedCoverage(job: LocalJob) {
  return job.report.sessionObservationCoveragePct ?? job.report.trackingObservedCoveragePct;
}

export function LocalAnalysisPanel({ experiment, selectSource, colabBusy, children }: {
  experiment: OpenFieldExperiment;
  selectSource: (selection: TrackingSelection) => Promise<boolean>;
  colabBusy: boolean;
  children: (controls: LocalAnalysisControls) => ReactNode;
}) {
  const { assets, setAsset, watchLocalJob, setAnalysisActivity, analysisActivity } = useAppStore();
  const asset = assets[experiment.id];
  const [jobs, setJobs] = useState<LocalJob[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const active = jobs.find(job => job.state === "queued" || job.state === "running");
  const busy = running || Boolean(active || experiment.localAnalysisSubmission) || colabBusy;
  const selected = jobs.find(job => experiment.trackingSelection?.engine === "opencv" && job.jobId === experiment.trackingSelection.jobId);
  const preparation = (active ?? selected)?.config.videoPreparation;
  const latest = active ?? jobs[0] ?? null;
  const failure = error ?? analysisActivity?.[experiment.id]?.error ?? (latest?.state === "failed" ? latest.error : null);
  const selectedWarning = localTrackingWarning(selected);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let live = true;
    const refresh = () => { void listLocalJobs(experiment.id).then(value => { if (live) setJobs(value); }).catch(reason => { if (live) setError(message(reason)); }); };
    refresh();
    const timer = window.setInterval(refresh, 2_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [experiment.id]);

  async function run(selectedFile?: File) {
    if (busy) return;
    if (experiment.video.timingSource === "synthetic") { setError(t("A demonstração sintética não possui vídeo original para análise local.")); return; }
    if (!isTauriRuntime()) { setError(t("A análise local requer o aplicativo desktop.")); return; }
    const file = selectedFile ?? asset?.file;
    setRunning(true); setError(null);
    setAnalysisActivity(experiment.id, { starting: true, engine: "opencv", startedAt: Date.now(),
      message: t("Verificando a cópia local do vídeo"),
      error: null, videoProgress: null });
    try {
      const updateVideoProgress = (_percent: number, text: string, detail?: VideoPreparationProgress) =>
        setAnalysisActivity(experiment.id, { message: text, videoProgress: detail
          ? { phase: detail.phase, percent: detail.percent, remainingSec: detail.remainingSec } : null });
      const media = await stageLocalOriginal(experiment.id, experiment.video, file, updateVideoProgress);
      if (!media) { fileRef.current?.click(); return; }
      const originalSha256 = media.originalSha256;
      const job = await startLocalJob(experiment.id, media.uploadId, {
        protocol: "open_field", strategy: "classical_roi_v1", width: experiment.video.width, height: experiment.video.height,
        arena: experiment.arena, mode: "auto", threshold: 25, minAreaFraction: .001,
        referenceFrameSec: experiment.arena.referenceFrameSec ?? experiment.video.calibrationFrameSec ?? 0,
        maxAreaFraction: .12, maxWidth: 640, maxPredictionSec: .25,
        referenceApproved: false, useOpenCL: false, autorotate: true,
        anatomyMode: "oft_resnet50_d", poseCropSource: "learned_landmark_region_v1",
      }, { optimizeVideo: false, expectedVideoSha256: originalSha256 });
      watchLocalJob(job);
      setJobs(current => [{ ...job, error: null, report: {} }, ...current]);
      if (selectedFile || !asset?.objectUrl) {
        if (asset?.objectUrl) URL.revokeObjectURL(asset.objectUrl);
        const objectUrl = file ? URL.createObjectURL(file)
          : await loadStagedVideo(experiment.id, job.uploadId).catch(() => undefined);
        setAsset(experiment.id, { ...asset, file, objectUrl });
      }
    } catch (reason) {
      const failure = message(reason);
      setError(failure);
      setAnalysisActivity(experiment.id, { error: failure, message: failure });
    } finally {
      setRunning(false);
      setAnalysisActivity(experiment.id, { starting: false, videoProgress: null });
    }
  }

  function attach(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (file) void run(file);
  }

  const panel = <>
    <input ref={fileRef} type="file" accept="video/*" className="sr-only" onChange={attach} />
    {(jobs.length > 0 || failure) && <section className="panel local-analysis-panel" aria-label={t("Execuções locais")}>
      {active && <Button variant="secondary" onClick={() => void cancelLocalJob(active.jobId).catch(reason => setError(message(reason)))}>{t("Cancelar")}</Button>}
      {failure && <div className="validation-box invalid" role="alert"><Info size={16} />{failure}</div>}
      {active?.report.computeBackend && <div className="local-progress" role="status"><strong>{active.report.computeBackend}</strong>
        {active.report.processingFps != null && <span> · {active.report.processingFps.toFixed(1)}{t(" FPS de processamento")}</span>}</div>}
      {preparation && <p>{videoPreparationMessage(preparation.message)} Original {formatBytes(preparation.originalBytes)}{t(" · análise ")}{formatBytes(preparation.uploadBytes)}</p>}
      {selected?.report.segmentationSelection && <p className="local-detection-result">{selected.report.backgroundReference ? t("Contraste auxiliar estimado") : t("Contraste estimado")}: {selected.report.segmentationSelection.mode === "dark" ? t("animal escuro") : t("animal claro")}{t(" · limiar ")}{selected.report.segmentationSelection.threshold} · {selected.report.segmentationSelection.inspectedFrames ?? selected.report.segmentationSelection.sampledFrames}{t(" frames inspecionados.")}</p>}
      {selected?.report.backgroundReference && <p>{t("Fundo fixo estimado com ")}{selected.report.backgroundReference.sampledFrames}{t(" amostras da sessão.")}{acceptedCoverage(selected) != null && t(" {0}% de localizações aceitas pelo rastreador.", acceptedCoverage(selected)?.toFixed(1))}
        {selected.report.validObservationCoveragePct != null && t(" {0}% de observações sem alertas.", selected.report.validObservationCoveragePct.toFixed(1))}
        {selected.report.reviewRequiredFrames != null && t(" {0} frames exigem revisão.", selected.report.reviewRequiredFrames)}</p>}
      {selected?.report.rearing&&<p role="status">{selected.report.rearing.state==="model_unavailable"
        ? t("Abra a aba Rearing para procurar propostas usando as observações deste tracking.")
        : t("{0} propostas de rearing para revisão. {1} Não entram nas métricas automáticas.", selected.report.rearing.candidates.length, selected.report.rearing.message)}</p>}
      {selected?.report.qualityReasonCounts && <details><summary>{t("Motivos de revisão")}</summary>
        <p>{selected.report.geometryRejectedFrames ?? 0}{t(" localizações aceitas pelo rastreador têm geometria insuficiente para métricas no piso.")}</p>
        <p>{t("Caixas recuperadas e previsões continuam fora das métricas. Os indicadores do rastreador são heurísticos.")}</p>
        <ul>{Object.entries(selected.report.qualityReasonCounts).sort((a, b) => b[1]-a[1]).map(([reason, count]) =>
          <li key={reason}>{({ near_wall_or_partial: t("Próximo à borda ou projeção na parede"), silhouette_clipped: t("Silhueta cortada pela área analisável"),
            ambiguous_candidates: t("Candidatos semelhantes"), identity_pending: t("Identificação inicial pendente"), reacquisition_pending: t("Reidentificação pendente"),
            appearance_changed: t("Aparência diferente"), area_changed: t("Área corporal diferente"), outside_floor_candidate: t("Candidato sem apoio suficiente no piso"), shape_inconsistent: t("Formato inconsistente"), no_contour: t("Sem silhueta"), camera_shift: t("Câmera deslocada") } as Record<string, string>)[reason] ?? t("Outro alerta")}: {count}</li>)}</ul>
      </details>}
      {jobs.length > 0 && <div className="local-job-history"><h3>{t("Execuções locais")}</h3>
        {jobs.map(job => <button type="button" key={job.jobId} disabled={busy || job.state !== "succeeded"}
          aria-pressed={selected?.jobId === job.jobId} onClick={() => void selectSource({ engine: "opencv", jobId: job.jobId })}>
          <strong>{new Date(job.createdAt).toLocaleString(getAppLanguage())}</strong>
          <span>{localTrackingWarning(job)?.label ?? t(stateLabel[job.state])} · {job.config.orientationRecovery === "conservative_v2" ? t("Wistar Lab V1 com recuperação de orientação")
            : job.config.anatomyMode === "wistar_lab_v1" ? t("Wistar Lab V1 — Experimental")
              : job.config.poseCropSource === "learned_landmark_region_v1" ? t("ResNet-50 D com localizador aprendido — Experimental")
              : job.config.anatomyMode === "oft_resnet50_d" ? t("ResNet-50 D — Experimental")
              : job.config.strategy === "wistar_hrnet" ? job.config.modelBundleId==="wistar_df_v2"?t("Wistar em camadas"):"Wistar + HRNet" : "OpenCV"}
            {acceptedCoverage(job) != null
              ? t(" · {0}% de localizações aceitas", acceptedCoverage(job)?.toFixed(1))
              : job.report.observationCoveragePct == null ? "" : ` · ${job.report.observationCoveragePct.toFixed(1)}% de cobertura`}</span>
        </button>)}</div>}
      {selectedWarning && <div className="validation-box invalid" role="status"><Info size={16} />{selectedWarning.message}</div>}
      {(selected?.report.cameraCorrectedFrames ?? 0) > 0 && <p role="status">{t("Movimento da câmera compensado em ")}{selected?.report.cameraCorrectedFrames?.toLocaleString(getAppLanguage())}{t(" quadros.")}</p>}
      {selected?.report.cameraMotionState === "unavailable" && !selected.report.cameraUncertainFrames && <div className="validation-box" role="status"><Info size={16} />{t("Não foi possível verificar a estabilidade da câmera com pontos estáticos na arena. Confira visualmente a calibração ao longo do vídeo.")}</div>}
      {selected?.config.referenceApproved === false && <p className="local-environment">{t("Centro da caixa e silhueta disponíveis para revisão. Observações incertas e previsões ficam fora das métricas; o centro da caixa não é um ponto anatômico.")}</p>}
    </section>}
  </>;
  return children({ run: () => void run(), busy, ready: experiment.video.timingSource !== "synthetic",
    job: latest, panel });
}

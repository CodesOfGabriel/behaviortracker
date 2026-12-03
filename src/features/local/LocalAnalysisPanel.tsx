import type { LocalAnalysisControls } from "../results/AnalysisWorkspace";
import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Info } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { formatBytes } from "../../lib/format";
import { useAppStore } from "../../store/AppStore";
import type { OpenFieldExperiment, TrackingSelection } from "../../types";
import { loadStagedVideo, type VideoPreparationProgress } from "../colab/analysis";
import { isTauriRuntime } from "../colab/connection";
import { cancelLocalJob, getLocalEnvironment, setupLocalEnvironment, listLocalJobs, stageLocalOriginal, startLocalJob, prepareWistarLab, type LocalJob } from "./api";
import { useWistarLabMode } from "./WistarLabMode";
import { hasNoTracking, localTrackingWarning, noTrackingMessage } from "./tracking-status";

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
  const { assets, setAsset, updateExperiment, setAnalysisActivity } = useAppStore();
  const asset = assets[experiment.id];
  const [jobs, setJobs] = useState<LocalJob[]>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const active = jobs.find(job => job.state === "queued" || job.state === "running");
  const wistar = useWistarLabMode(true);
  const busy = running || Boolean(active) || colabBusy;
  const selected = jobs.find(job => experiment.trackingSelection?.engine === "opencv" && job.jobId === experiment.trackingSelection.jobId);
  const preparation = (active ?? selected)?.config.videoPreparation;
  const latest = active ?? jobs[0] ?? null;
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
    if (experiment.video.timingSource === "synthetic") { setError("A demonstração sintética não possui vídeo original para análise local."); return; }
    if (!isTauriRuntime()) { setError("A análise local requer o aplicativo desktop."); return; }
    const file = selectedFile ?? asset?.file;
    setRunning(true); setError(null);
    setAnalysisActivity(experiment.id, { starting: true, engine: "opencv", startedAt: Date.now(),
      message: "Verificando a cópia local do vídeo",
      error: null, videoProgress: null });
    let started = false;
    try {
      const updateVideoProgress = (_percent: number, text: string, detail?: VideoPreparationProgress) =>
        setAnalysisActivity(experiment.id, { message: text, videoProgress: detail
          ? { phase: detail.phase, percent: detail.percent, remainingSec: detail.remainingSec } : null });
      const media = await stageLocalOriginal(experiment.id, experiment.video, file, updateVideoProgress);
      if (!media) { fileRef.current?.click(); return; }
      const originalSha256 = media.originalSha256;
      if (!(await getLocalEnvironment()).ready) {
        setAnalysisActivity(experiment.id, { message: "Preparando OpenCV local", videoProgress: null });
        if (!(await setupLocalEnvironment()).ready) throw new Error("Não foi possível preparar OpenCV local.");
      }
      if (wistar.enabled) {
        await prepareWistarLab(text => setAnalysisActivity(experiment.id, { message: text, videoProgress: null }));
      }
      const job = await startLocalJob(experiment.id, media.uploadId, {
        protocol: "open_field", strategy: "classical_roi_v1", width: experiment.video.width, height: experiment.video.height,
        arena: experiment.arena, mode: "auto", threshold: 25, minAreaFraction: .001,
        referenceFrameSec: experiment.arena.referenceFrameSec ?? experiment.video.calibrationFrameSec ?? 0,
        maxAreaFraction: .12, maxWidth: 640, maxPredictionSec: .25,
        referenceApproved: false, useOpenCL: false, autorotate: true,
        ...(wistar.enabled ? { anatomyMode: "wistar_lab_v1" } : {}),
        ...(wistar.recovery ? { orientationRecovery: "conservative_v2" } : {}),
      }, { optimizeVideo: false, expectedVideoSha256: originalSha256 });
      started = true;
      updateExperiment(experiment.id, current => ({
        status: "processing",
        video: { ...current.video, sha256: originalSha256 },
      }));
      setJobs(current => [{ ...job, error: null, report: {} }, ...current]);
      if (selectedFile || !asset?.objectUrl) {
        if (asset?.objectUrl) URL.revokeObjectURL(asset.objectUrl);
        const objectUrl = file ? URL.createObjectURL(file)
          : await loadStagedVideo(experiment.id, job.uploadId).catch(() => undefined);
        setAsset(experiment.id, { ...asset, file, objectUrl });
      }
      setAnalysisActivity(experiment.id, { message: "Construindo a referência de fundo", videoProgress: null });
      for (;;) {
        const current = (await listLocalJobs(experiment.id)).find(item => item.jobId === job.jobId);
        if (!current) throw new Error("A execução local não foi encontrada.");
        setJobs(previous => [current, ...previous.filter(item => item.jobId !== current.jobId)]);
        if (current.state === "succeeded") {
          if (hasNoTracking(current)) throw new Error(noTrackingMessage);
          if (!await selectSource({ engine: "opencv", jobId: current.jobId })) throw new Error("O resultado local não pôde ser aberto.");
          break;
        }
        if (current.state === "failed" || current.state === "cancelled") throw new Error(current.error || stateLabel[current.state]);
        await new Promise(resolve => window.setTimeout(resolve, 1_500));
      }
    } catch (reason) {
      const failure = message(reason);
      setError(failure);
      setAnalysisActivity(experiment.id, { error: failure, message: failure });
      if (started) updateExperiment(experiment.id, current => ({ status: current.trackingSelection ? "review" : "failed" }));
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
    {(jobs.length > 0 || error) && <section className="panel local-analysis-panel" aria-label="Execuções locais">
      {active && <Button variant="secondary" onClick={() => void cancelLocalJob(active.jobId).catch(reason => setError(message(reason)))}>Cancelar</Button>}
      {error && <div className="validation-box invalid" role="alert"><Info size={16} />{error}</div>}
      {active?.report.computeBackend && <div className="local-progress" role="status"><strong>{active.report.computeBackend}</strong>
        {active.report.processingFps != null && <span> · {active.report.processingFps.toFixed(1)} FPS de processamento</span>}</div>}
      {preparation && <p>{preparation.message} Original {formatBytes(preparation.originalBytes)} · análise {formatBytes(preparation.uploadBytes)}</p>}
      {selected?.report.segmentationSelection && <p className="local-detection-result">{selected.report.backgroundReference ? "Contraste auxiliar estimado" : "Contraste estimado"}: {selected.report.segmentationSelection.mode === "dark" ? "animal escuro" : "animal claro"} · limiar {selected.report.segmentationSelection.threshold} · {selected.report.segmentationSelection.inspectedFrames ?? selected.report.segmentationSelection.sampledFrames} frames inspecionados.</p>}
      {selected?.report.backgroundReference && <p>Fundo fixo estimado com {selected.report.backgroundReference.sampledFrames} amostras da sessão.
        {acceptedCoverage(selected) != null && ` ${acceptedCoverage(selected)?.toFixed(1)}% de localizações aceitas pelo rastreador.`}
        {selected.report.validObservationCoveragePct != null && ` ${selected.report.validObservationCoveragePct.toFixed(1)}% de observações sem alertas.`}
        {selected.report.reviewRequiredFrames != null && ` ${selected.report.reviewRequiredFrames} frames exigem revisão.`}</p>}
      {selected?.report.rearing&&<p role="status">{selected.report.rearing.state==="model_unavailable"
        ? "Abra a aba Rearing para procurar propostas usando as observações deste tracking."
        : `${selected.report.rearing.candidates.length} propostas de rearing para revisão. ${selected.report.rearing.message} Não entram nas métricas automáticas.`}</p>}
      {selected?.report.qualityReasonCounts && <details><summary>Motivos de revisão</summary>
        <p>{selected.report.geometryRejectedFrames ?? 0} localizações aceitas pelo rastreador têm geometria insuficiente para métricas no piso.</p>
        <p>Caixas recuperadas e previsões continuam fora das métricas. Os indicadores do rastreador são heurísticos.</p>
        <ul>{Object.entries(selected.report.qualityReasonCounts).sort((a, b) => b[1]-a[1]).map(([reason, count]) =>
          <li key={reason}>{({ near_wall_or_partial: "Próximo à borda ou projeção na parede", silhouette_clipped: "Silhueta cortada pela área analisável",
            ambiguous_candidates: "Candidatos semelhantes", identity_pending: "Identificação inicial pendente", reacquisition_pending: "Reidentificação pendente",
            appearance_changed: "Aparência diferente", area_changed: "Área corporal diferente", outside_floor_candidate: "Candidato sem apoio suficiente no piso", shape_inconsistent: "Formato inconsistente", no_contour: "Sem silhueta", camera_shift: "Câmera deslocada" } as Record<string, string>)[reason] ?? "Outro alerta"}: {count}</li>)}</ul>
      </details>}
      {jobs.length > 0 && <div className="local-job-history"><h3>Execuções locais</h3>
        {jobs.map(job => <button type="button" key={job.jobId} disabled={busy || job.state !== "succeeded"}
          aria-pressed={selected?.jobId === job.jobId} onClick={() => void selectSource({ engine: "opencv", jobId: job.jobId })}>
          <strong>{new Date(job.createdAt).toLocaleString("pt-BR")}</strong>
          <span>{localTrackingWarning(job)?.label ?? stateLabel[job.state]} · {job.config.orientationRecovery === "conservative_v2" ? "Wistar Lab V1 com recuperação de orientação"
            : job.config.anatomyMode === "wistar_lab_v1" ? "Wistar Lab V1 — Experimental"
              : job.config.strategy === "wistar_hrnet" ? job.config.modelBundleId==="wistar_df_v2"?"Wistar em camadas":"Wistar + HRNet" : "OpenCV"}
            {acceptedCoverage(job) != null
              ? ` · ${acceptedCoverage(job)?.toFixed(1)}% de localizações aceitas`
              : job.report.observationCoveragePct == null ? "" : ` · ${job.report.observationCoveragePct.toFixed(1)}% de cobertura`}</span>
        </button>)}</div>}
      {selectedWarning && <div className="validation-box invalid" role="status"><Info size={16} />{selectedWarning.message}</div>}
      {(selected?.report.cameraCorrectedFrames ?? 0) > 0 && <p role="status">Movimento da câmera compensado em {selected?.report.cameraCorrectedFrames?.toLocaleString("pt-BR")} quadros.</p>}
      {selected?.report.cameraMotionState === "unavailable" && !selected.report.cameraUncertainFrames && <div className="validation-box" role="status"><Info size={16} />
        Não foi possível verificar a estabilidade da câmera com pontos estáticos na arena. Confira visualmente a calibração ao longo do vídeo.
      </div>}
      {selected?.config.referenceApproved === false && <p className="local-environment">Centro da caixa e silhueta disponíveis para revisão. Observações incertas e previsões ficam fora das métricas; o centro da caixa não é um ponto anatômico.</p>}
    </section>}
  </>;
  return children({ run: () => void run(), busy, ready: experiment.video.timingSource !== "synthetic",
    job: latest, panel, methodPanel: wistar.controls(busy) });
}

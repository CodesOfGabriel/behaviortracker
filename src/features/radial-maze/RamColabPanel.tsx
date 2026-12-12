import { getAppLanguage, t } from "../../i18n";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { TrackingDetails } from "../results/TrackingDetails";
import type { RamSummaryRun } from "./RadialMazeSummary";
import { Card, CardHeader, CardTitle, CardContent } from "../../components/ui/card";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Download, Info } from "lucide-react";
import type { ColabAnalysisControls } from "../results/AnalysisWorkspace";
import { loadColabJobs, loadColabResult, loadRamArtifacts,
  prepareColabVideo, startRamJob, waitForColabJob, type ColabJob } from "../colab/analysis";
import { COLAB_STATUS_EVENT, emptyColabSummary, isTauriRuntime, loadColabSummary } from "../colab/connection";
import { useAppStore } from "../../store/AppStore";
import type { RadialMazeExperiment } from "../../types";
import { deriveRamResult } from "../../lib/radial-maze/review";
import { parseRamResult, ramColabSamples, ramColabSourceSamples, type RamTrackingResult } from "./ram-colab-result";

export function RamColabPanel({ experiment, children }: {
  experiment: RadialMazeExperiment;
  children: (controls: ColabAnalysisControls & { summaryRun: RamSummaryRun | null }) => ReactNode;
}) {
  const { assets, setAsset, updateRadialMazeExperiment, analysisActivity, setAnalysisActivity } = useAppStore();
  const asset = assets[experiment.id];
  const fileRef = useRef<HTMLInputElement>(null);
  const [connected, setConnected] = useState(emptyColabSummary.connected);
  const [history, setHistory] = useState<ColabJob[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [result, setResult] = useState<RamTrackingResult | null>(null);
  const [artifacts, setArtifacts] = useState<{ name: string; url: string }[]>([]);
  const activity = analysisActivity[experiment.id];
  const busy = activity?.starting;
  const [error, setError] = useState<string | null>(null);
  const active = history.find(job => job.status === "queued" || job.status === "running");
  const selected = history.find(job => job.jobId === selectedId) ?? history[0];

  useEffect(() => { if (experiment.trackingSelection?.engine === "colab") setSelectedId(experiment.trackingSelection.jobId); }, [experiment.trackingSelection?.engine, experiment.trackingSelection?.jobId]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let live = true;
    const refresh = () => {
      void loadColabJobs(experiment.id).then(jobs => {
        if (!live) return;
        const ram = jobs.filter(job => job.protocol === "radial_arm_maze");
        setHistory(ram);
        setSelectedId(current => current && ram.some(job => job.jobId === current)
          ? current : (ram.find(job => job.resultsReady) ?? ram[0])?.jobId ?? null);
      }).catch(reason => { if (live) setError(String(reason)); });
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => { live = false; window.clearInterval(timer); };
  }, [experiment.id]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let live = true;
    const status = (event: Event) => setConnected((event as CustomEvent<{ connected: boolean }>).detail.connected);
    window.addEventListener(COLAB_STATUS_EVENT, status);
    void loadColabSummary().then(summary => { if (live) setConnected(summary.connected); }).catch(() => undefined);
    return () => { live = false; window.removeEventListener(COLAB_STATUS_EVENT, status); };
  }, []);

  useEffect(() => {
    if (!selected?.resultsReady || selected.status === "queued" || selected.status === "running") { setResult(null); setArtifacts([]); return; }
    let live = true;
    setResult(null);
    void Promise.all([loadColabResult(selected.jobId), loadRamArtifacts(selected.jobId)]).then(([raw, files]) => {
      if (!live) return;
      const parsed = parseRamResult(raw);
      if (parsed.jobId !== selected.jobId || (experiment.video.sha256 && parsed.video.originalSha256 !== experiment.video.sha256)) {
        throw new Error(t("O tracking não corresponde ao vídeo original desta sessão."));
      }
      setResult(parsed); setArtifacts(files);
    }).catch(reason => { if (live) setError(String(reason)); });
    return () => { live = false; };
  }, [selected?.jobId, selected?.resultsReady, selected?.status, experiment.video.sha256]);

  const run = async (file?: File) => {
    if (busy || active) return;
    if (!isTauriRuntime()) { setError(t("O processamento Colab requer o aplicativo desktop.")); return; }
    if (!experiment.geometry.walkablePolygonPx) { setError(t("Marque a área analisável do labirinto antes da análise.")); return; }
    setError(null);
    setAnalysisActivity(experiment.id, { starting: true, engine: "colab", startedAt: Date.now(),
      message: t("Conferindo vídeo e conexão com o Colab"), error: null, videoProgress: null });
    let started = false;
    try {
      const summary = await loadColabSummary(); setConnected(summary.connected);
      if (!summary.connected) throw new Error(t("Conecte o Colab antes de iniciar o tracking RAM."));
      if (summary.providerError) throw new Error(summary.providerError);
      if (summary.eligibleGpuCount < 1) throw new Error(t("Nenhuma GPU elegível está disponível no Colab."));
      const media = await prepareColabVideo(experiment.id, experiment.video, file ?? asset?.file,
        (_percent, message, detail) => setAnalysisActivity(experiment.id, { message, videoProgress: detail
          ? { phase: detail.phase, percent: detail.percent, remainingSec: detail.remainingSec } : null }), true);
      if (!media) { fileRef.current?.click(); return; }
      const { preparation, originalSha256 } = media;
      if (file) {
        setAsset(experiment.id, { ...asset, file, objectUrl: asset?.objectUrl ?? URL.createObjectURL(file) });
      }
      updateRadialMazeExperiment(experiment.id, current => ({ video: { ...current.video, sha256: originalSha256, preparation } }));
      setAnalysisActivity(experiment.id, { message: t("Enviando análise RAM ao Colab"), videoProgress: null });
      const job = await startRamJob(experiment, preparation);
      started = true;
      setSelectedId(job.jobId);
      setHistory(current => [job, ...current.filter(item => item.jobId !== job.jobId)]);
      updateRadialMazeExperiment(experiment.id, { status: "processing" });
      const done = await waitForColabJob(job.jobId, current => {
        setAnalysisActivity(experiment.id, { message: current.message });
        setHistory(jobs => [current, ...jobs.filter(item => item.jobId !== current.jobId)]);
      });
      if (done.status === "failed" && !done.resultsReady) throw new Error(done.error ?? t("Falha no tracking RAM."));
      updateRadialMazeExperiment(experiment.id, { status: "review", trackingSelection: { engine: "colab", jobId: done.jobId } });
      if (done.status === "failed") setError(t("Dados preservados; execução interrompida: {0}", done.error));
    } catch (reason) {
      const failure = reason instanceof Error ? reason.message : String(reason);
      setError(failure);
      setAnalysisActivity(experiment.id, { error: failure, message: failure });
      if (started) updateRadialMazeExperiment(experiment.id, { status: "failed" });
    } finally { setAnalysisActivity(experiment.id, { starting: false, videoProgress: null }); }
  };
  const attach = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; event.target.value = "";
    if (file) void run(file);
  };
  const sampled = result?.frames.filter(row => row.mouseCenter).filter((_, index) => index % Math.max(1, Math.floor(result.frameCount / 800))) ?? [];
  const firstObserved = result?.frames.findIndex(row => row.mouseCenter) ?? -1;

  const detailSamples = useMemo(() => result ? ramColabSamples(result) : [], [result]);
  const summaryRun = useMemo<RamSummaryRun | null>(() => {
    if (!result || experiment.trackingSelection?.engine !== "colab" || result.jobId !== experiment.trackingSelection.jobId) return null;
    const staleMask = result.geometry.walkableMaskVersion !== experiment.geometry.walkableMaskVersion;
    const base = { jobId: result.jobId, videoSha256: result.video.originalSha256, staleMask, rewardAssessment: result.rewardAssessment };
    if (staleMask) return { ...base, result: null };
    const samples = ramColabSourceSamples(result, experiment, detailSamples);
    if (!samples) return { ...base, result: null, notice: t("N?o foi poss?vel alinhar a trajet?ria ao v?deo original.") };
    return { ...base, result: deriveRamResult(samples, experiment) };
  }, [result, experiment, detailSamples]);

  const panel = <section className="panel ram-colab-panel">
    <input ref={fileRef} className="sr-only" type="file" accept="video/*" onChange={attach}/>
    <h2>{t("Tracking no Colab")}</h2>
    <p>{t("O detector Wistar v2 e a HRNet geram observações por frame dentro da área marcada. Esta execução é experimental e exige revisão humana antes de qualquer métrica de comportamento.")}</p>
    {history.length > 0 && <div className="ram-revision-picker"><SelectMenu label={t("Execução")} disabled={busy||Boolean(active)} value={selected?.jobId??""} onChange={jobId=>{setSelectedId(jobId);if(history.find(job=>job.jobId===jobId)?.resultsReady)updateRadialMazeExperiment(experiment.id,{status:"review",trackingSelection:{engine:"colab",jobId}});}} options={history.map(job=>({value:job.jobId,label:`${new Date(job.createdAt).toLocaleString(getAppLanguage())} · ${job.status}`}))}/></div>}
  </section>;
  const trajectoryPanel = <>
    {result && <>
      <div className="validation-box"><Info size={17}/><span>{firstObserved < 0 ? t("Presença do animal ainda não confirmada no vídeo.")
        : t("Tracking experimental · {0} de {1} quadros com centro confiável desde a primeira detecção.", result.observedFrames, result.frameCount - firstObserved)}</span></div>
      {result.geometry.revision !== experiment.geometry.revision && <p>{t("Esta execução usa a revisão ")}{result.geometry.revision}{t(" da geometria. A geometria atual é a revisão ")}{experiment.geometry.revision}.</p>}
      <svg className="ram-geometry-editor ram-geometry-preview" viewBox={`0 0 ${result.video.width} ${result.video.height}`} role="img" aria-label={t("Centros observados no labirinto")}>
        {experiment.calibrationThumbnailDataUrl && <image href={experiment.calibrationThumbnailDataUrl} width={result.video.width} height={result.video.height}/>}
        <polygon points={result.geometry.walkablePolygonPx.map(point => `${point.x},${point.y}`).join(" ")} className="ram-center-polygon"/>
        {sampled.map(row => <circle key={row.frame} cx={row.mouseCenter!.x} cy={row.mouseCenter!.y} r={Math.max(2, result.video.width / 350)} fill="#51ddce" opacity="0.65"/>)}
      </svg>

    </>}
  </>;
  const empty = <section className="panel protocol-result-panel"><h2>{t("Resultado Colab")}</h2><p>{t("Selecione uma execução Colab concluída na aba Análise.")}</p></section>;
  const files = <section className="panel protocol-result-panel fst-exports"><h2>{t("Arquivos da execução Colab")}</h2><div>{artifacts.map(file => <a key={file.name} href={file.url} download={file.name}><Download size={15}/>{file.name}</a>)}</div></section>;
  const video = artifacts.find(file => /\.mp4$/i.test(file.name));
  return children({ run: () => void run(), connected, job: active ?? selected ?? null, error, panel, summaryRun,
    resultPanels: {
      video: result ? <section className="panel protocol-result-panel results-video-section"><h2>{t("Vídeo · Google Colab")}</h2>{video ? <><div className="results-video-player"><video controls playsInline src={video.url}/></div><a href={video.url} download={video.name}>{t("Baixar MP4")}</a></> : <p>{t("Esta execução não contém MP4 anotado. Os dados por frame estão na aba Arquivos.")}</p>}</section> : empty,
      trajectory: result ? trajectoryPanel : empty,
      details: result ? <TrackingDetails experiment={experiment} samples={detailSamples} reference="point"><Card><CardHeader><CardTitle>{t("Trajetória observada")}</CardTitle></CardHeader><CardContent>{trajectoryPanel}</CardContent></Card></TrackingDetails> : empty,
      exports: result ? files : empty,
    } });
}

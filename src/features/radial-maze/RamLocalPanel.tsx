import { SelectMenu } from "../../components/ui/SelectMenu";
import { useOriginalVideo } from "../results/TrackingDetails";
import type { RamSummaryRun } from "./RadialMazeSummary";
import type { LocalAnalysisControls } from "../results/AnalysisWorkspace";
import { LocalAuditVideo } from "../local/LocalAuditVideo";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { RamReviewPanel } from "./RamReviewPanel";
import { Cpu, Info } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { boxCenterTrajectory, boxTrajectoryStyle } from "../../lib/boxes";
import { downloadText } from "../../lib/csv";
import { useAppStore } from "../../store/AppStore";
import type { CorrectionEvent, Point, PoseSample, RadialMazeExperiment } from "../../types";
import { correctedRamSamples, deriveRamResult, ramFrames } from "../../lib/radial-maze/review";
import type { RamRewardAssessment } from "../../lib/radial-maze/rewards";
import { getStagedVideoSha256, stageVideo } from "../colab/analysis";
import { isTauriRuntime } from "../colab/connection";
import { assessSavedRamRewards, cancelLocalJob, getLocalEnvironment, listLocalJobs, listRamReviewEvents, loadLocalResult, setupLocalEnvironment, stageLocalOriginal, startLocalJob, prepareWistarLab,
  type LocalEnvironment, type LocalJob } from "../local/api";
import { useWistarLabMode } from "../local/WistarLabMode";
import { localTrackingWarning } from "../local/tracking-status";

function errorText(reason: unknown) { return typeof reason === "string" ? reason : reason instanceof Error ? reason.message : String(reason); }
const noReviewEvents: CorrectionEvent[] = [];

export function RamLocalPanel({ experiment, children }: {
  experiment: RadialMazeExperiment;
  children: (controls: LocalAnalysisControls & { summaryRun: RamSummaryRun | null }) => ReactNode;
}) {
  const { assets, setAsset, updateRadialMazeExperiment, analysisActivity, setAnalysisActivity } = useAppStore();
  const asset = assets[experiment.id];
  const [environment, setEnvironment] = useState<LocalEnvironment | null>(null);
  const [jobs, setJobs] = useState<LocalJob[]>([]);
  const [samplesJobId, setSamplesJobId] = useState<string | null>(null);
  const [samples, setSamples] = useState<PoseSample[]>([]);
  const [review, setReview] = useState<{ jobId: string; events: CorrectionEvent[]; error?: string } | null>(null);
  const [savedRewards, setSavedRewards] = useState<{ key: string; assessment?: RamRewardAssessment; error?: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [useOpenCL, setUseOpenCL] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [anatomyNotice, setAnatomyNotice] = useState<string | null>(null);
  const [processingWidth, setProcessingWidth] = useState(640);
  const [strategy, setStrategy] = useState("classical_roi_v1");
  const [ramColor, setRamColor] = useState({ valueMin: 80, saturationMin: 25, labBMin: 135, minAreaPx: 280, maxAreaPx: 72000, minDensity: .12, maxSpeedFraction: .21, reacquireSec: .5, ambiguityMargin: .4 });
  const reviewFileRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const active = jobs.find(job => job.state === "queued" || job.state === "running");
  const selected = jobs.find(job => job.jobId === selectedId);
  const originalUrl = useOriginalVideo(experiment, selected);
  const resultJobId = experiment.trackingSelection?.engine === "opencv" ? experiment.trackingSelection.jobId : null;
  const resultJobState = jobs.find(job => job.jobId === resultJobId)?.state;
  const readyResult = selected?.state === "succeeded" && samplesJobId === selected.jobId;
  const reviewJobId = readyResult ? selected.jobId : null;
  const { geometry } = experiment;
  const staleMask = selected?.config.walkableMaskVersion !== geometry.walkableMaskVersion;
  const rewardJobId = !staleMask && !selected?.report.rewardAssessment && geometry.arms.some(arm => arm.baited) ? reviewJobId : null;
  const rewardKey = rewardJobId ? `${rewardJobId}:${geometry.walkableMaskVersion}:${geometry.revision}` : null;
  const currentRewards = savedRewards?.key === rewardKey ? savedRewards : null;
  const selectedReview = reviewJobId && review?.jobId === reviewJobId ? review : null;
  const reviewEvents = selectedReview?.events ?? noReviewEvents;
  const corrected = useMemo(() => readyResult ? correctedRamSamples(samples, reviewEvents) : samples, [readyResult, samples, reviewEvents]);
  const derived = useMemo(() => readyResult ? deriveRamResult(corrected, experiment) : null, [readyResult, corrected, experiment]);
  const wistar = useWistarLabMode(false, "wistar");
  const busy = running || Boolean(active) || Boolean(analysisActivity[experiment.id]?.starting);
  const bodyStrategy = wistar.enabled ? "ram_color_geometry_v2" : strategy;

  useEffect(() => {
    setSelectedId(experiment.trackingSelection?.engine === "opencv" ? experiment.trackingSelection.jobId : null);
    setSamples([]); setSamplesJobId(null);
  }, [experiment.trackingSelection?.engine, experiment.trackingSelection?.jobId]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let live = true;
    void getLocalEnvironment().then(value => { if (live) setEnvironment(value); }).catch(reason => { if (live) setError(errorText(reason)); });
    const refresh = () => { void listLocalJobs(experiment.id).then(value => { if (live) setJobs(value); }).catch(reason => { if (live) setError(errorText(reason)); }); };
    refresh(); const timer = window.setInterval(refresh, 2_000);
    return () => { live = false; window.clearInterval(timer); };
  }, [experiment.id]);

  useEffect(() => {
    if (!resultJobId || resultJobState !== "succeeded") return;
    let live = true;
    void loadLocalResult(resultJobId).then(value => { if (live) { setSamples(value); setSamplesJobId(resultJobId); setSelectedId(resultJobId); } })
      .catch(reason => { if (live) setError(errorText(reason)); });
    return () => { live = false; };
  }, [resultJobId, resultJobState]);

  useEffect(() => {
    if (!reviewJobId) return;
    let live = true;
    void listRamReviewEvents(reviewJobId).then(events => {
      if (live) setReview({ jobId: reviewJobId, events });
    }).catch(reason => {
      if (live) setReview({ jobId: reviewJobId, events: [], error: errorText(reason) });
    });
    return () => { live = false; };
  }, [reviewJobId]);

  useEffect(() => {
    if (!rewardJobId || !rewardKey) return;
    let live = true;
    void assessSavedRamRewards(rewardJobId, geometry).then(assessment => {
      if (live) setSavedRewards({ key: rewardKey, assessment });
    }).catch(reason => {
      if (live) setSavedRewards({ key: rewardKey, error: errorText(reason) });
    });
    return () => { live = false; };
  }, [rewardJobId, rewardKey, geometry]);

  async function run(file?: File) {
    if (busy) return;
    if (!isTauriRuntime()) { setError("A análise local requer o aplicativo desktop."); return; }
    const polygon = experiment.geometry.walkablePolygonPx;
    if (!polygon?.length) { setError("Marque a área analisável antes de executar."); return; }
    const xs = polygon.map(point => point.x), ys = polygon.map(point => point.y);
    const left = Math.min(...xs), top = Math.min(...ys), right = Math.max(...xs), bottom = Math.max(...ys);
    const arena = { cornersPx: [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }] };
    setRunning(true); setError(null); setAnatomyNotice(null);
    setAnalysisActivity(experiment.id, { starting: true, engine: "opencv", startedAt: Date.now(), message: "Verificando a cópia local do vídeo", error: null, videoProgress: null });
    let started = false;
    try {
      const media = await stageLocalOriginal(experiment.id, experiment.video, file ?? asset?.file,
        (_percent, text) => setAnalysisActivity(experiment.id, { message: text }));
      if (!media) { fileRef.current?.click(); return; }
      const { uploadId, originalSha256 } = media;
      let runtime = await getLocalEnvironment();
      if (!runtime.ready) {
        setAnalysisActivity(experiment.id, { message: "Preparando OpenCV local" });
        runtime = await setupLocalEnvironment();
        if (!runtime.ready) throw new Error("Não foi possível preparar OpenCV local.");
      }
      setEnvironment(runtime);
      let anatomy = wistar.enabled;
      if (anatomy) {
        try {
          await prepareWistarLab(text => setAnalysisActivity(experiment.id, { message: text }));
        } catch (reason) {
          anatomy = false;
          setAnatomyNotice(`Análise realizada com OpenCV. A escala corporal ficou indisponível. ${errorText(reason)}`);
        }
      }
      if (file) {
        if (asset?.objectUrl) URL.revokeObjectURL(asset.objectUrl);
        setAsset(experiment.id, { ...asset, file, objectUrl: URL.createObjectURL(file) });
      }
      const localStrategy = anatomy ? bodyStrategy : strategy;
      const job = await startLocalJob(experiment.id, uploadId, {
        protocol: "radial_arm_maze", width: experiment.video.width, height: experiment.video.height,
        arena, walkablePolygonPx: polygon, geometryRevision: experiment.geometry.revision,
        referenceFrameSec: experiment.geometry.referenceFrameSec,
        walkableMaskVersion: experiment.geometry.walkableMaskVersion,
        rewardCups: experiment.geometry.arms.filter(arm => arm.baited).map(arm => ({ id: arm.id, polygonPx: arm.cupPolygonPx })),
        mode: "auto", threshold: localStrategy === "classical_roi_v1" ? 25 : 110, minAreaFraction: 0.0001, maxAreaFraction: 0.2,
        maxWidth: processingWidth, maxPredictionSec: 0.25, referenceApproved: false,
        useOpenCL: !anatomy && useOpenCL && Boolean(runtime.openclAvailable), strategy: localStrategy, ramColor,
        ...(anatomy ? { anatomyMode: "wistar_lab_v1", wistarLabGeometry: experiment.geometry, autorotate: true } : {}),
      }, { optimizeVideo: false, expectedVideoSha256: originalSha256 });
      started = true;
      setJobs(current => [{ ...job, uploadId, error: null, report: {} }, ...current]);
      updateRadialMazeExperiment(experiment.id, current => ({ status: "processing",
        video: { ...current.video, sha256: originalSha256 } }));
      for (;;) {
        const current = (await listLocalJobs(experiment.id)).find(item => item.jobId === job.jobId);
        if (!current) throw new Error("Execução local não encontrada.");
        setJobs(previous => [current, ...previous.filter(item => item.jobId !== current.jobId)]);
        const message = current.report.phase === "anatomy"
          ? `Anatomia · ${current.report.anatomyFramesProcessed ?? 0} quadros processados`
          : `${current.report.framesProcessed ?? 0} frames analisados`;
        setAnalysisActivity(experiment.id, { message });
        if (current.state === "succeeded") {
          setSelectedId(current.jobId);
          updateRadialMazeExperiment(experiment.id, { status: "review", trackingSelection: { engine: "opencv", jobId: current.jobId } });
          break;
        }
        if (["failed", "cancelled"].includes(current.state)) throw new Error(current.error ?? "Análise local interrompida.");
        await new Promise(resolve => window.setTimeout(resolve, 1_500));
      }
    } catch (reason) {
      const failure = errorText(reason);
      setError(failure);
      setAnalysisActivity(experiment.id, { error: failure, message: failure });
      if (started) updateRadialMazeExperiment(experiment.id, current => ({ status: current.trackingSelection ? "review" : "failed" }));
    } finally {
      setRunning(false); setAnalysisActivity(experiment.id, { starting: false, videoProgress: null });
    }
  }

  function attach(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (file) void run(file);
  }

  const selectedCoverage = useMemo(() => {
    const frames = ramFrames(samples, experiment.geometry);
    const start = frames.findIndex(frame => frame.center !== null);
    return start < 0 ? null : 100 * frames.filter(frame => frame.center !== null).length / (frames.length - start);
  }, [samples, experiment.geometry]);
  const trajectory = useMemo(() => boxCenterTrajectory(samples, experiment.video.width, experiment.video.height),
    [samples, experiment.video.width, experiment.video.height]);
  const selectedPolygon = Array.isArray(selected?.config.walkablePolygonPx)
    ? selected.config.walkablePolygonPx as Point[] : experiment.geometry.walkablePolygonPx;
  const selectedRevision = selected?.config.geometryRevision;
  const panel = <section className="panel local-analysis-panel" aria-label="Tracking local RAM">
    <input ref={fileRef} type="file" accept="video/*" className="sr-only" onChange={attach} />
    <input ref={reviewFileRef} type="file" accept="video/*" className="sr-only" onChange={event => {
      const file = event.target.files?.[0]; event.target.value = "";
      if (!file) return;
      void (async () => {
        try {
          const uploadId = await stageVideo(experiment.id, file, () => {});
          const sha = await getStagedVideoSha256(uploadId);
          if (sha !== selected?.videoSha256) throw new Error("O vídeo não corresponde ao SHA-256 desta execução.");
          if (asset?.objectUrl) URL.revokeObjectURL(asset.objectUrl);
          setAsset(experiment.id, { ...asset, file, objectUrl: URL.createObjectURL(file) });
        } catch (reason) { setError(errorText(reason)); }
      })();
    }} />
    <h2><Cpu size={20} /> Tracking local</h2>
    <p>OpenCV observa o centro da caixa dentro da área marcada. A execução usa CPU por padrão.</p>
    <div className="validation-box"><Info size={16} /><span>A distância usa o centro da caixa. O Wistar Lab estima a escala com os pontos corporais. As sugestões de retirada usam mudanças visuais nos potes.</span></div>
    <details className="local-options"><summary>Opções avançadas</summary>
    <div className="local-analysis-settings"><p className="local-auto-note">{bodyStrategy === "ram_color_geometry_v2" ? "Os limiares de cor abaixo pertencem a esta sessão. Confira o contraste do animal e revise as observações após o tracking."
      : strategy === "classical_roi_v1" ? "O fundo mediano é estimado com amostras da sessão e permanece fixo. Revise as observações após o tracking."
      : "Contraste e limiar são estimados a partir do vídeo. Revise as observações após o tracking."}</p>
      <SelectMenu label="Estratégia" value={bodyStrategy} disabled={busy || wistar.enabled} onChange={setStrategy} options={[{value:"classical_roi_v1",label:"Fundo da sessão + continuidade (experimental, CPU)"},{value:"ram_color_geometry_v2",label:"RAM Color v2 (experimental, CPU)"},{value:"classic",label:"Contraste OpenCV existente"}]}/>
      <SelectMenu label="Largura de processamento" value={String(processingWidth)} disabled={busy} onChange={value=>setProcessingWidth(Number(value))} options={[480,640,960,1280,1920].map(value=>({value:String(value),label:`${value} px`}))}/>
      {bodyStrategy === "ram_color_geometry_v2" && <details><summary>Cor e associação desta sessão</summary>
        {([ ["valueMin", "Brilho HSV mínimo", 0, 254], ["saturationMin", "Saturação mínima", 0, 254], ["labBMin", "Canal Lab b mínimo", 0, 254], ["minAreaPx", "Área corporal mínima (px²)", 1, 10000000], ["maxAreaPx", "Área corporal máxima (px²)", 2, 10000000], ["minDensity", "Densidade mínima", .01, 1], ["maxSpeedFraction", "Velocidade máxima (diagonal/s)", .001, 10], ["reacquireSec", "Intervalo para readquirir (s)", .01, 2], ["ambiguityMargin", "Margem entre candidatos", 0, 10] ] as const).map(([key,label,min,max])=><label key={key}>{label}<input type="number" min={min} max={max} step="any" value={ramColor[key]} disabled={busy} onChange={e=>setRamColor(current=>({...current,[key]:Number(e.target.value)}))}/></label>)}
      </details>}
      {!wistar.enabled && <label className="local-reference-approval"><input type="checkbox" checked={useOpenCL}
          disabled={busy || !environment?.openclAvailable} onChange={event => setUseOpenCL(event.target.checked)} />
          <span>Solicitar OpenCL nesta execução (experimental; padrão CPU).</span></label>}
    </div></details>
    {active && <Button variant="secondary" onClick={() => void cancelLocalJob(active.jobId).catch(reason => setError(errorText(reason)))}>Cancelar</Button>}
    {active && <p role="status">{active.report.phase === "recognition" ? "Reconhecendo contraste do animal"
      : active.report.phase === "anatomy" ? `Estimando anatomia · ${active.report.anatomyFramesProcessed ?? 0} / ${active.report.framesProcessed ?? 0} quadros`
      : `${active.report.framesProcessed ?? 0}${active.report.totalFrames ? ` / ${active.report.totalFrames}` : ""} frames · ${active.report.computeBackend ?? "CPU"}`}</p>}
    {selected?.report.segmentationSelection && <p className="local-detection-result">{selected.report.backgroundReference ? "Contraste auxiliar estimado" : "Contraste estimado"}: {selected.report.segmentationSelection.mode === "dark" ? "animal escuro" : "animal claro"} · limiar {selected.report.segmentationSelection.threshold} · {selected.report.segmentationSelection.inspectedFrames ?? selected.report.segmentationSelection.sampledFrames} frames inspecionados.</p>}
    {error && <div role="alert" className="validation-box invalid"><Info size={16} />{error}</div>}
    {anatomyNotice && <p role="status">{anatomyNotice}</p>}
    {selected?.report.anatomyError && <p role="status">Escala corporal indisponível nesta execução. {selected.report.anatomyError}</p>}
    {(selected?.report.cameraCorrectedFrames ?? 0) > 0 && <p role="status">Movimento da câmera compensado em {selected?.report.cameraCorrectedFrames?.toLocaleString("pt-BR")} quadros.</p>}
    {selected && (selected.report.cameraUncertainFrames ?? 0) > 0 && <div role="status" className="validation-box invalid"><Info size={16} />
      A posição da arena ficou incerta em {selected.report.cameraUncertainFrames} quadros, que ficaram fora das métricas.
    </div>}
    {selected?.report.cameraMotionState === "unavailable" && <div role="status" className="validation-box"><Info size={16} />
      Não foi possível verificar a estabilidade da câmera com pontos estáticos na área marcada. Confira visualmente a geometria ao longo do vídeo.
    </div>}
    {jobs.length > 0 && <div className="local-job-history"><h3>Execuções locais</h3>{jobs.map(job => <button key={job.jobId} type="button" disabled={busy || job.state !== "succeeded"} aria-pressed={selected?.jobId === job.jobId}
      onClick={() => { setSelectedId(job.jobId); updateRadialMazeExperiment(experiment.id, { status: "review", trackingSelection: { engine: "opencv", jobId: job.jobId } }); }}>
      <strong>{new Date(job.createdAt).toLocaleString("pt-BR")}</strong><span>{localTrackingWarning(job)?.label ?? job.state}{(samplesJobId === job.jobId ? selectedCoverage : job.report.sessionObservationCoveragePct) == null
        ? " · cobertura indisponível"
        : ` · ${(samplesJobId === job.jobId ? selectedCoverage : job.report.sessionObservationCoveragePct)?.toFixed(1)}% de cobertura desde a primeira detecção`}</span></button>)}</div>}
  </section>;
  const empty = <section className="panel protocol-result-panel"><h2>Resultado local</h2><p>Selecione uma execução local concluída na aba Análise.</p></section>;
  const detailsPanel = readyResult && derived ? <>{!originalUrl && <Button variant="secondary" onClick={()=>reviewFileRef.current?.click()}>Abrir vídeo para revisão</Button>}
      <RamReviewPanel key={selected.jobId} experiment={experiment} job={selected} raw={samples} samples={corrected} result={derived} videoUrl={originalUrl}
        events={reviewEvents} reviewError={selectedReview?.error} loaded={!!selectedReview && !selectedReview.error}
        onAppend={event => setReview(current => current && current.jobId === event.runId ? { ...current, events: [...current.events, event] } : current)}/></> : empty;
  const trajectoryPanel = <>
    {selected?.state === "succeeded" && samplesJobId === selected.jobId && <div className="ram-local-result"><p>{trajectory.boxFrames} de {samples.length} frames com caixa para visualização; {trajectory.uncertainFrames} incertos. O trajeto segue o centro da caixa sem aprovar métricas.</p>
      {selectedRevision !== experiment.geometry.revision && <p>Esta execução usa a revisão {String(selectedRevision)} da geometria; a revisão atual é {experiment.geometry.revision}.</p>}
      <svg className="ram-geometry-editor ram-geometry-preview" viewBox={`0 0 ${experiment.video.width} ${experiment.video.height}`} role="img" aria-label="Centros das caixas observados localmente">
        {experiment.calibrationThumbnailDataUrl && <image href={experiment.calibrationThumbnailDataUrl} width={experiment.video.width} height={experiment.video.height} />}
        {selectedPolygon && <polygon points={selectedPolygon.map(point => `${point.x},${point.y}`).join(" ")} className="ram-center-polygon" />}
        {trajectory.segments.map((segment, i) => segment.points.length === 1
          ? <circle key={i} cx={segment.points[0].x} cy={segment.points[0].y} r={Math.max(2, experiment.video.width/500)} fill={boxTrajectoryStyle[segment.state].color} />
          : <polyline key={i} points={segment.points.map(p => `${p.x},${p.y}`).join(" ")}
          fill="none" stroke={boxTrajectoryStyle[segment.state].color} strokeDasharray={boxTrajectoryStyle[segment.state].dash}
          strokeWidth={Math.max(2, experiment.video.width/500)} strokeLinecap="round" strokeLinejoin="round" />)}
      </svg><p>Verde: observado · âmbar: incerto · tracejado: previsto ou recuperado.</p></div>}
  </>;
  const summaryRun = readyResult && selected.jobId === resultJobId ? {
    jobId: selected.jobId, videoSha256: selected.videoSha256, result: selectedReview ? derived : null,
    trackingSamples: samples,
    rewardAssessment: selected.report.rewardAssessment ?? currentRewards?.assessment,
    rewardPending: Boolean(rewardKey && !currentRewards), rewardError: currentRewards?.error,
    staleMask,
    notice: selectedReview?.error ? "Não foi possível carregar as correções. Os valores vêm do rastreamento original." : undefined,
  } : null;
  return children({ run: () => void run(), busy, ready: Boolean(experiment.geometry.walkablePolygonPx?.length), job: (active ?? jobs[0] ?? null), panel, summaryRun,
    methodPanel: wistar.controls(busy),
    resultPanels: {
      video: selected?.state === "succeeded" ? <LocalAuditVideo key={selected.jobId} jobId={selected.jobId}
        anatomy={selected.config.anatomyMode === "wistar_lab_v1" && !selected.report.anatomyError} title="Vídeo · Máquina local"/> : empty,
      trajectory: readyResult ? trajectoryPanel : empty,
      details: detailsPanel,
      exports: readyResult ? <section className="panel protocol-result-panel"><h2>Arquivos da execução local</h2><Button variant="secondary" onClick={()=>downloadText(`ram-${selected.jobId}.json`, JSON.stringify({job:selected,samples},null,2),"application/json")}>Exportar tracking RAM</Button></section> : empty,
    } });
}

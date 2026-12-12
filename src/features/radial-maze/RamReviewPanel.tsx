import { t } from "../../i18n";
import { AnalysisDetailsLayout, DetailsVideoCard, DetailsVideoStage } from "../results/AnalysisDetailsLayout";
import { ResultMotionChart } from "../results/ResultMotionChart";
import { Card, CardHeader, CardTitle, CardContent } from "../../components/ui/card";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { useMemo, useRef, useState, type MouseEvent } from "react";
import { Button } from "../../components/ui/Button";
import { downloadText } from "../../lib/csv";
import { boxCenterTrajectory, boxTrajectoryStyle } from "../../lib/boxes";
import { arenaVideoTransform } from "../../lib/arena-motion";
import { LocalMotionOverlay } from "../local/LocalMotionOverlay";
import { LocalBodyOverlay } from "../local/LocalBodyOverlay";
import type { RamDerivedResult } from "../../lib/radial-maze/review";
import { confirmedRamRewardRemovals } from "../../lib/radial-maze/rewards";
import type { BoundingBox, CorrectionEvent, PoseSample, RadialMazeExperiment } from "../../types";
import { appendRamReviewEvent, type LocalJob } from "../local/api";
import { useWistarLabLayers, WistarLabCoverage, WistarLabFrameNote, WistarLabLayerControls, WistarLabOverlay } from "../local/WistarLabOverlay";
import { useVideoFrameTime } from "../../lib/useVideoFrameTime";
import { trackingFrameAt, trackingFrameIndexAtOrBefore } from "../../lib/video-frame";

const emptyBox: BoundingBox = { x: 0, y: 0, width: 1, height: 1 };

export function RamReviewPanel({ experiment, job, raw, samples, result, videoUrl, events, reviewError, loaded, onAppend }: {
  experiment: RadialMazeExperiment; job: LocalJob; raw: PoseSample[]; samples: PoseSample[]; result: RamDerivedResult; videoUrl?: string;
  events: CorrectionEvent[]; reviewError?: string; loaded: boolean; onAppend: (event: CorrectionEvent) => void;
}) {
  const [requestedIndex, setRequestedIndex] = useState(0);
  const [editPosition, setEditPosition] = useState(false);
  const [anatomyLayers, setAnatomyLayers] = useWistarLabLayers();
  const [boxDraft, setBoxDraft] = useState<{ frameIndex: number; box: BoundingBox } | null>(null);
  const [error, setError] = useState(""); const [saving, setSaving] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const arenaOverlayRef = useRef<SVGGElement>(null);
  const { time: presentedTime } = useVideoFrameTime(videoRef, videoUrl);
  const fps = experiment.video.fps ?? 25;
  const indices = useMemo(() => new Map(samples.map((row, i) => [row.frameIndex, i])), [samples]);
  const precedingIndex = trackingFrameIndexAtOrBefore(samples, presentedTime);
  const index = precedingIndex >= 0 ? precedingIndex : requestedIndex;
  const sample = samples[index];
  const presentedFrame = trackingFrameAt(samples, presentedTime, fps);
  const synchronized = !videoUrl || Boolean(presentedFrame);
  const box = boxDraft && boxDraft.frameIndex === sample?.frameIndex ? boxDraft.box : sample?.bbox ?? emptyBox;
  const pose = synchronized && sample?.source !== "manual" ? sample?.wistarLab : undefined;
  const hasAnatomy = useMemo(() => samples.some(row => row.wistarLab), [samples]);
  const rewardRemovals = useMemo(() => confirmedRamRewardRemovals(experiment, job.videoSha256), [experiment, job.videoSha256]);
  const issues = useMemo(() => samples.map((s, i) => ({ s, i })).filter(({s}) => s.status !== "valid" || s.source === "predicted"), [samples]);
  const issueOptions = useMemo(() => issues.slice(0,300).map(({s,i}) => ({value:String(i),label:`${s.frameIndex} · ${s.reason??t("Incerto")}`})), [issues]);
  const width = experiment.video.width, height = experiment.video.height;
  const staleMask = job.config.walkableMaskVersion !== experiment.geometry.walkableMaskVersion;
  const walkableFloor = experiment.geometry.walkablePolygonPx;
  function seek(next: number) {
    const bounded = Math.max(0, Math.min(samples.length-1, next)); setRequestedIndex(bounded);
    setBoxDraft(null);
    if (videoRef.current && samples[bounded]) { videoRef.current.pause(); videoRef.current.currentTime = samples[bounded].timestampSec; }
  }
  async function save(type: CorrectionEvent["type"], extra: Partial<CorrectionEvent> = {}) {
    if (!sample || !loaded || saving || (type !== "REVERT_EVENT" && (!synchronized || videoRef.current?.seeking))) return;
    videoRef.current?.pause();
    setSaving(true); setError("");
    const event: CorrectionEvent = { id: crypto.randomUUID(), type, createdAt: new Date().toISOString(), source: "manual",
      runId: job.jobId, sourceVideoSha256: job.videoSha256, algorithmVersion: sample.algorithmVersion ?? "opencv-legacy",
      frameIndex: sample.frameIndex, timestampSec: sample.timestampSec, keypoint: "box_center",
      before: sample.xPx == null || sample.yPx == null ? null : { x: sample.xPx, y: sample.yPx }, beforeBox: sample.bbox ?? null, ...extra };
    try { await appendRamReviewEvent(job.jobId, event); onAppend(event); }
    catch (reason) { setError(String(reason)); } finally { setSaving(false); }
  }
  function move(event: MouseEvent<SVGSVGElement>) {
    if (!editPosition || !sample || !videoUrl) return;
    const matrix = arenaOverlayRef.current?.getScreenCTM(); if (!matrix) return;
    const cursor = event.currentTarget.createSVGPoint(); cursor.x = event.clientX; cursor.y = event.clientY;
    const p = cursor.matrixTransform(matrix.inverse());
    void save("MOVE_POINT", { after: { x: p.x, y: p.y } }); setEditPosition(false);
  }
  function exportReview() {
    const payload = { schemaVersion: "ram-review-2", experimentId: experiment.id, runId: job.jobId,
      videoSha256: job.videoSha256, trackingConfig: job.config, report: job.report,
      geometry: experiment.geometry, visitPolicy: experiment.visitPolicy, spatialCalibration: experiment.spatialCalibration ?? null,
      reviewStatus: "pending", raw, corrected: samples, correctionHistory: events,
      confirmedRewardRemovals: rewardRemovals,
      derived: staleMask ? null : { ...result, rewardRemoval: rewardRemovals.length ? "CONFIRMED_BY_VIDEO_REVIEW" : result.rewardRemoval },
      derivedUnavailableReason: staleMask ? t("Máscara alterada após o tracking") : result.eventError };
    downloadText(`${experiment.id}-${job.jobId}-ram-review.json`, JSON.stringify(payload), "application/json");
  }
  const trajectory = useMemo(() => boxCenterTrajectory(samples.slice(Math.max(0,index-150), index+1), width, height),
    [samples, index, width, height]);
  const duration = Math.max(.001, samples.at(-1)?.timestampSec ?? 1);
  const displacementChart = useMemo(() => {
    const graphStride = Math.max(1, Math.ceil(result.displacement.length / 1000));
    const graphMax = result.displacement.reduce((maximum, point) => Math.max(maximum, point.distancePx ?? 0), 1);
    return <Card><CardHeader><CardTitle>{t("Deslocamento por quadro")}</CardTitle></CardHeader><CardContent>
      <svg viewBox="0 0 1000 140" className="ram-displacement-chart" role="img" aria-label={t("Deslocamento observado com lacunas")}>
        {result.displacement.filter((_, i) => i % graphStride === 0).map(point => point.distancePx == null
          ? <line key={point.frameIndex} x1={point.timestampSec / duration * 1000} x2={point.timestampSec / duration * 1000} y1={0} y2={140} stroke="#ffb84c" opacity=".35"/>
          : <circle key={point.frameIndex} cx={point.timestampSec / duration * 1000} cy={135 - point.distancePx / graphMax * 130} r={2} fill="#51ddce"/>)}
      </svg>
      <p>{t("Tempo: 0–")}{duration.toFixed(1)}{t(" s · deslocamento: 0–")}{graphMax.toFixed(1)}{t(" px por frame. Trechos em amarelo não entram nas métricas.")}</p>
    </CardContent></Card>;
  }, [result.displacement, duration]);
  const allowedBox = box !== emptyBox && [box.x,box.y,box.width,box.height].every(Number.isFinite)
    && box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0 && box.x + box.width <= width && box.y + box.height <= height;
  return <AnalysisDetailsLayout className="ram-review-panel" video={<DetailsVideoCard description={t("Caixa corporal, trajetória e revisão por quadro.")}>
    {!videoUrl&&<p className="details-chart-note">{t("Abra o vídeo original para sincronizar a revisão visual.")}</p>}
    {sample && <>
      <DetailsVideoStage className="ram-review-video" canExpand={Boolean(videoUrl)}>
        {videoUrl ? <video ref={videoRef} src={videoUrl} preload="metadata" controls controlsList="nofullscreen" playsInline />
          : <div style={{ aspectRatio: `${width}/${height}` }} />}
        <svg viewBox={`0 0 ${width} ${height}`} onClick={move} style={{ pointerEvents: synchronized && editPosition ? "auto" : "none" }} aria-label={t("Caixa corporal e trajetória no frame atual")}>
          {synchronized && <>
          <g ref={arenaOverlayRef} transform={videoUrl ? arenaVideoTransform(sample) : undefined}>
          {!staleMask && walkableFloor && job.report.cameraRegistration && sample.reason !== "camera_shift" &&
            <polygon points={walkableFloor.map(({x,y}) => `${x},${y}`).join(" ")}
              fill="none" stroke="#a6c7df" strokeWidth={2} />}
          {trajectory.segments.map((segment, i) => <polyline key={i} points={segment.points.map(p => `${p.x},${p.y}`).join(" ")}
            fill="none" stroke={boxTrajectoryStyle[segment.state].color} strokeDasharray={boxTrajectoryStyle[segment.state].dash}
            strokeWidth={3} strokeLinejoin="round" strokeLinecap="round" />)}
          {(!sample.wistarLab || anatomyLayers.box) && <>
            {sample.bbox && <rect {...sample.bbox} fill="none" stroke={sample.status === "valid" ? "#51ddce" : "#ffb84c"} strokeWidth={4} />}
            {trajectory.centers.filter(s => s.frameIndex === sample.frameIndex).map(s => <circle key="box-center" cx={s.xPx!} cy={s.yPx!} r={6} fill="#51ddce" />)}
          </>}
          {sample.source === "manual" && sample.xPx != null && sample.yPx != null && <circle cx={sample.xPx} cy={sample.yPx} r={9} fill="none" stroke="#ffb84c" strokeWidth={2} />}
          {sample.wistarLab ? videoUrl && sample.source!=="manual" && <WistarLabOverlay pose={sample.wistarLab}
            layers={anatomyLayers} contour={sample.bodyAxisContour ?? sample.contour} width={width}/>
            : <LocalBodyOverlay sample={sample} samples={samples} width={width} height={height} />}
          </g>
          <LocalMotionOverlay samples={samples} width={width} height={height} time={sample.timestampSec} />
          </>}
        </svg>
      </DetailsVideoStage>
      {job.report.wistarLab && <WistarLabCoverage summary={job.report.wistarLab} />}
      {videoUrl && job.report.wistarLab && <WistarLabLayerControls layers={anatomyLayers} onChange={setAnatomyLayers}/>}
      {videoUrl && (hasAnatomy || job.report.wistarLab) && <div className="ram-frame-note">
        {pose ? <WistarLabFrameNote pose={pose} layers={anatomyLayers}/> : <p className="details-chart-note">{t("Dados anatômicos indisponíveis neste quadro.")}</p>}
      </div>}
      <label>Frame {sample.frameIndex} · {sample.timestampSec.toFixed(3)} s<input aria-label={t("Navegar por frame")} type="range" min={0} max={samples.length-1} value={index} onChange={e=>seek(Number(e.target.value))}/></label>
      <p role="status">{sample.status} · {t(sample.reason ?? "Sem justificativa legada")}{t(" · incerteza: ")}{sample.uncertaintyPx == null ? t("indisponível") : `${sample.uncertaintyPx.toFixed(1)} px`}</p>
      <div className="results-actions"><Button variant="secondary" onClick={()=>seek(index-1)}>{t("Frame anterior")}</Button><Button variant="secondary" onClick={()=>seek(index+1)}>{t("Próximo frame")}</Button>
        <Button variant="secondary" onClick={()=>seek(issues.find(x=>x.i>index)?.i ?? issues[0]?.i ?? index)}>{t("Próximo frame incerto (")}{issues.length})</Button></div>
      <SelectMenu label={t("Ir para um frame incerto")} value="" onChange={value=>seek(Number(value))}
        options={issueOptions}/>
      <details className="details-corrections"><summary>{t("Corrigir posição ou caixa")}</summary>
      <fieldset disabled={!loaded || saving || !videoUrl || !synchronized}><legend>{t("Correção do frame observado")}</legend>
        <div className="results-actions"><Button variant="secondary" onClick={()=>{ videoRef.current?.pause(); setEditPosition(v=>!v); }}>{editPosition ? t("Cancelar ajuste") : t("Marcar centro no vídeo")}</Button>
          <Button variant="secondary" disabled={sample.source === "predicted" || sample.xPx == null} onClick={()=>void save("CONFIRM_POINT")}>{t("Confirmar posição e identidade")}</Button>
          <Button variant="secondary" onClick={()=>void save("MARK_MISSING")}>{t("Marcar ausente / identidade incerta")}</Button></div>
        <div className="ram-box-fields">{(["x","y","width","height"] as const).map(key=><label key={key}>{({ x: "X (px)", y: "Y (px)", width: t("Largura (px)"), height: t("Altura (px)") })[key]}<input type="number" min={0} onFocus={()=>videoRef.current?.pause()} value={box[key]} onChange={e=>setBoxDraft({ frameIndex: sample.frameIndex, box: { ...box, [key]: Number(e.target.value) } })}/></label>)}</div>
        <Button variant="secondary" disabled={!allowedBox} onClick={()=>void save("SET_BOX",{afterBox:box})}>{t("Salvar caixa corporal")}</Button>
      </fieldset></details>
    </>}
    </DetailsVideoCard>}>
    <ResultMotionChart samples={samples} width={width} height={height} time={sample?.timestampSec??0} onSeek={time=>{
      const frame=trackingFrameAt(samples,time,fps);
      if(frame)seek(indices.get(frame.frameIndex) ?? 0);
    }}/>
    {displacementChart}
    <Card><CardContent>
    {staleMask ? <p>{t("A máscara mudou após esta execução. Execute novamente para calcular métricas.")}</p> : <>
      <p>{t("Cobertura temporal observada: ")}{result.temporalQuality.observedCoveragePct.toFixed(1)}{t("%. Distância: ")}{result.distanceCm == null ? t("indisponível") : `${result.distanceCm.toFixed(2)} cm (trechos observados)`}{t(". Retiradas confirmadas na revisão do vídeo: ")}{rewardRemovals.length}.</p>
      <p>{t("Velocidade média nos trechos observados: ")}{result.meanSpeedCmS == null ? t("requer calibração") : `${result.meanSpeedCmS.toFixed(2)} cm/s`}.</p>
      {result.eventError ? <p>{t("Visitas por braço indisponíveis. ")}{result.geometryError && experiment.geometry.walkablePolygonPx
        ? t("O contorno e os potes não forneceram referências suficientes para os oito braços.") : result.eventError}</p> : <>
      <p>{result.metrics?.confirmedChoices}{t(" escolhas confirmadas pelo critério · ")}{result.metrics?.pendingChoices} pendentes · WME {result.metrics?.wme} · RME {result.metrics?.rme} · RWME {result.metrics?.rwme}.</p>
      <p>{t("Latência para primeira escolha: ")}{result.metrics?.firstChoiceLatencySec == null ? t("indisponível ou pendente") : `${result.metrics.firstChoiceLatencySec.toFixed(2)} s`}.</p>
      <details><summary>{t("Entradas, saídas e transições (")}{result.transitions.length})</summary><table><thead><tr><th>Frame</th><th>{t("Origem")}</th><th>{t("Destino")}</th><th>{t("Estado")}</th></tr></thead><tbody>{result.transitions.slice(0,500).map((t,i)=><tr key={i}><td><button onClick={()=>seek(samples.findIndex(s=>s.frameIndex===t.frameIndex))}>{t.frameIndex}</button></td><td>{t.from}</td><td>{t.to}</td><td>{t.status}</td></tr>)}</tbody></table>{result.transitions.length>500 && <p>{t("Primeiras 500 transições; o arquivo exportado contém todas.")}</p>}</details>
      <table><thead><tr><th>{t("Braço")}</th><th>{t("Ocupação observada (s)")}</th></tr></thead><tbody>{experiment.geometry.arms.map(a=><tr key={a.id}><td>B{a.id} / P{a.id}</td><td>{((result.occupancySec[`ARM_${a.id}`]??0)+(result.occupancySec[`DISTAL_${a.id}`]??0)).toFixed(2)}</td></tr>)}</tbody></table>
      <table><thead><tr><th>Frame</th><th>{t("Braço")}</th><th>{t("Estado")}</th><th>{t("Classificação")}</th></tr></thead><tbody>{result.choices.map((c,i)=><tr key={i}><td><button onClick={()=>seek(samples.findIndex(s=>s.frameIndex===c.frameIndex))}>{c.frameIndex}</button></td><td>B{c.armId}</td><td>{c.status} {c.reason && t(c.reason)}</td><td>{c.classification}</td></tr>)}</tbody></table>
      </>}
    </>}
    <details><summary>{t("Histórico de correções (")}{events.length})</summary>{events.map(e=><p key={e.id}>{e.createdAt} · frame {e.frameIndex} · {e.type} {e.type !== "REVERT_EVENT" && <button disabled={saving || !loaded} onClick={()=>{seek(samples.findIndex(s=>s.frameIndex===e.frameIndex)); void save("REVERT_EVENT",{frameIndex:e.frameIndex,timestampSec:e.timestampSec,targetEventId:e.id});}}>{t("Reverter")}</button>}</p>)}</details>
    {(error || reviewError) && <p role="alert">{error || reviewError}</p>}
    <Button disabled={!loaded} onClick={exportReview}>{t("Exportar brutos, corrigidos, eventos e histórico")}</Button>
    </CardContent></Card>
  </AnalysisDetailsLayout>;
}

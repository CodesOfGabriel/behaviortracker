import { getAppLanguage, t } from "../../i18n";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { AnalysisDetailsLayout, DetailsVideoCard, DetailsVideoStage } from "./AnalysisDetailsLayout";
import { ResultMotionChart } from "./ResultMotionChart";
import { PresenceResultChart } from "./PresenceResultChart";
import { Card, CardHeader, CardTitle, CardContent } from "../../components/ui/card";
import { ForcedSwimSummary } from "./ForcedSwimSummary";
import { ExperimentVideos } from "./ExperimentVideos";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { ArrowRight, Download, Info, Pause, Play, SkipBack, SkipForward } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { ResultTabs, ResultPanel, type ResultView } from "./ResultTabs";
import { ResultHeader } from "./ResultHeader";
import { BoxTrajectoryView } from "./BoxTrajectoryView";
import type { PoseSample } from "../../types";
import { downloadText } from "../../lib/csv";
import { displayableFstPose, FST_VERSION, validateForcedSwim, type FstResult } from "../../lib/fst";
import { useAppStore } from "../../store/AppStore";
import type { ForcedSwimExperiment, FstAnnotation, FstBehavior } from "../../types";
import { AnalysisWorkspace } from "./AnalysisWorkspace";
import { loadColabJobs, loadColabResult, loadColabVideo,
  loadFstArtifacts, loadFstManifest, loadStagedVideo, prepareColabVideo, startFstJob, waitForColabJob, type ColabJob } from "../colab/analysis";
import { COLAB_STATUS_EVENT, emptyColabSummary, isTauriRuntime, loadColabSummary, type OAuthProfileSummary } from "../colab/connection";
import { ForcedSwimLocalPanel } from "./ForcedSwimLocalPanel";

import { parseFstResult } from "./fst-result";
export { parseFstResult } from "./fst-result";

const labels: FstBehavior[] = ["IMMOBILITY","SWIMMING","CLIMBING","MIXED","UNCERTAIN"];
function jobStatus(status: ColabJob["status"]) {
  switch (status) {
    case "succeeded": return t("Concluída");
    case "failed": return t("Interrompida");
    case "running": return t("Em andamento");
    case "queued": return t("Na fila");
  }
}

export function ForcedSwimResults({experimentId}:{experimentId:string}) {
  const {getExperiment,navigate,assets,setAsset,updateForcedSwimExperiment,analysisActivity,setAnalysisActivity}=useAppStore();
  const experiment=getExperiment(experimentId) as ForcedSwimExperiment|undefined;
  const asset=assets[experimentId];
  const activity=analysisActivity[experimentId];
  const busy=activity?.starting??false;
  const [summary,setSummary]=useState<OAuthProfileSummary>(emptyColabSummary);
  const [history,setHistory]=useState<ColabJob[]>([]);
  const [selectedJobId,setSelectedJobId]=useState<string|null>(null);
  const [view,setView]=useState<ResultView>(busy?"runs":"summary");
  const [result,setResult]=useState<FstResult|null>(null);
  const [loadingResult,setLoadingResult]=useState(false);
  const [error,setError]=useState<string|null>(null);
  const [videoUrl,setVideoUrl]=useState<string|null>(null);
  const [videoSize,setVideoSize]=useState<{src:string;width:number;height:number}|null>(null);
  const [labeledVideo,setLabeledVideo]=useState<string|null>(null);
  const [labeledVideoError,setLabeledVideoError]=useState<string|null>(null);
  const [artifacts,setArtifacts]=useState<{name:string;path:string;url:string}[]>([]);
  const [manifest,setManifest]=useState<Record<string,unknown>|null>(null);
  const [selectedAnimal,setSelectedAnimal]=useState("animal_1");
  const [time,setTime]=useState(0);
  const [showBoxes,setShowBoxes]=useState(true);const [showPoints,setShowPoints]=useState(true);
  const [startSec,setStartSec]=useState(0);const [endSec,setEndSec]=useState(1);const [label,setLabel]=useState<FstBehavior>("UNCERTAIN");
  const fileRef=useRef<HTMLInputElement>(null);const playerRef=useRef<HTMLVideoElement>(null);
  const selectedJob=history.find(j=>j.jobId===selectedJobId)??history[0]??null;
  const colabSelected=experiment?.trackingSelection?.engine!=="opencv";
  const active=history.find(j=>j.status==="running"||j.status==="queued");
  const workflowJob=active??(busy?null:selectedJob);
  const visibleView=view;
  useEffect(()=>{if(visibleView!=="details")playerRef.current?.pause()},[visibleView]);
  const frame=result?Math.max(0,Math.min(result.video.frameCount-1,Math.round(time*result.video.fps))):0;
  const frameData=useMemo(()=>result?.frames.filter(f=>f.frame===frame)??[],[result,frame]);
  const framePoses=useMemo(()=>result?.subjects.flatMap(s=>(result.poseArrays[s.animalId]?.[frame]??[]).map(([xPx,yPx,likelihood],i)=>({animalId:s.animalId,keypoint:result.keypointNames[i],xPx,yPx,likelihood})))??[],[result,frame]);
  const annotations=(experiment?.annotations??[]).filter(a=>!result||a.runId===result.runId);

  useEffect(()=>{if(active)setView("runs")},[active?.jobId]);
  useEffect(()=>{if(experiment?.trackingSelection?.engine==="colab")setSelectedJobId(experiment.trackingSelection.jobId)},[experiment?.trackingSelection?.engine,experiment?.trackingSelection?.jobId]);
  const colabTracks=useMemo(()=>{
    const tracks=new Map<string,PoseSample[]>();
    for(const row of result?.frames??[]){const rows=tracks.get(row.animalId)??[];rows.push({frameIndex:row.frame,timestampSec:row.timestampSec,
      keypoint:"box_center",xPx:null,yPx:null,likelihood:0,source:"detected",status:row.presence==="IN_TANK"&&row.bbox?"valid":"missing",
      bbox:row.presence==="IN_TANK"?row.bbox??undefined:undefined});tracks.set(row.animalId,rows);}
    return tracks;
  },[result]);

  useEffect(()=>{
    if(!isTauriRuntime())return;
    let live=true;
    const status=(event:Event)=>setSummary((event as CustomEvent<OAuthProfileSummary>).detail);
    window.addEventListener(COLAB_STATUS_EVENT,status);
    void loadColabSummary().then(s=>{if(live)setSummary(s)}).catch(()=>undefined);
    return()=>{live=false;window.removeEventListener(COLAB_STATUS_EVENT,status)};
  },[]);
  useEffect(()=>{
    if(!isTauriRuntime())return;
    let live=true;
    const refresh=()=>{void loadColabJobs(experimentId).then(jobs=>{
      if(!live)return;
      const fst=jobs.filter(j=>j.protocol==="forced_swim"&& !j.training && !j.diagnostic);
      const preferred=fst.find(j=>j.status==="running"||j.status==="queued")??fst.find(j=>j.resultsReady)??fst[0];
      setHistory(fst);setSelectedJobId(id=>id&&fst.some(j=>j.jobId===id)?id:preferred?.jobId??null);
    }).catch(()=>undefined)};
    refresh();const timer=window.setInterval(refresh,2000);
    return()=>{live=false;window.clearInterval(timer)};
  },[experimentId]);
  useEffect(()=>{
    setResult(null);setManifest(null);setArtifacts([]);setLabeledVideo(null);setLabeledVideoError(null);
    if(!colabSelected || !selectedJobId || !selectedJob?.resultsReady){setLoadingResult(false);return;}
    let live=true;setLoadingResult(true);
    void loadColabResult(selectedJobId).then(parseFstResult).then(data=>{if(experiment?.video.sha256 && data.video.originalSha256!==experiment.video.sha256)throw new Error(t("O resultado não corresponde ao vídeo original do experimento."));return data}).then(data=>{if(live){setResult(data);setTime(0);setSelectedAnimal(data.subjects[0]?.animalId??"animal_1");setError(null)}})
      .catch(reason=>{if(live)setError(t("Não foi possível abrir o resultado FST: {0}", String(reason)))})
      .finally(()=>{if(live)setLoadingResult(false)});
    void loadColabVideo(selectedJobId).then(v=>{if(live){setLabeledVideo(v.videoUrl);setLabeledVideoError(v.videoError)}}).catch(reason=>{if(live)setLabeledVideoError(String(reason))});
    void loadFstArtifacts(selectedJobId).then(files=>{if(live)setArtifacts(files)}).catch(()=>undefined);
    void loadFstManifest(selectedJobId).then(value=>{if(live)setManifest(value)}).catch(()=>undefined);
    return()=>{live=false};
  },[colabSelected,selectedJobId,selectedJob?.resultsReady,experiment?.video.sha256]);
  useEffect(()=>{
    if(!experiment?.video.preparation||!isTauriRuntime())return;
    let live=true;
    void loadStagedVideo(experimentId,experiment.video.preparation.uploadId).then(url=>{if(live)setVideoUrl(url)}).catch(()=>undefined);
    return()=>{live=false};
  },[experimentId,experiment?.video.preparation]);
  const originalUrl=asset?.objectUrl??videoUrl;
  const videoSource=originalUrl??labeledVideo;
  const run=async(file?:File)=>{
    if(!experiment||busy||active)return;
    setView("runs");
    if(!isTauriRuntime()){setError(t("A análise FST requer o aplicativo desktop."));return}
    const validation=validateForcedSwim(experiment);if(validation){setError(validation);return}
    setAnalysisActivity(experimentId,{starting:true,engine:"colab",message:t("Validando conexão com o Colab"),error:null,startedAt:Date.now(),videoProgress:null});setError(null);
    let started=false;
    try{
      const connection=await loadColabSummary();setSummary(connection);
      if(!connection.connected)throw new Error(t("Conecte o Colab antes de executar o FST."));
      if(connection.providerError)throw new Error(connection.providerError);
      if(connection.eligibleGpuCount<1)throw new Error(t("Nenhuma GPU elegível disponível."));
      const media=await prepareColabVideo(experimentId,experiment.video,file??asset?.file,(percent,message,detail)=>
        setAnalysisActivity(experimentId,{message,videoProgress:detail
          ? {phase:detail.phase,percent:detail.percent,remainingSec:detail.remainingSec}
          : percent===100 ? {phase:"complete",percent:100,remainingSec:0} : null}),true);
      if(!media){fileRef.current?.click();return}
      const {preparation,originalSha256}=media;
      if(file){
        if(asset?.objectUrl)URL.revokeObjectURL(asset.objectUrl);
        setAsset(experimentId,{...asset,file,objectUrl:URL.createObjectURL(file)});
      }
      updateForcedSwimExperiment(experimentId,current=>({video:{...current.video,preparation,sha256:originalSha256}}));
      setAnalysisActivity(experimentId,{videoProgress:null});
      const job=await startFstJob(experiment,preparation);
      started=true;
      updateForcedSwimExperiment(experimentId,{status:"processing"});
      setHistory(current=>[job,...current.filter(j=>j.jobId!==job.jobId)]);setSelectedJobId(job.jobId);
      const done=await waitForColabJob(job.jobId,j=>{setHistory(current=>[j,...current.filter(v=>v.jobId!==j.jobId)]);setAnalysisActivity(experimentId,{message:j.message})});
      if(done.status==="failed"&&!done.resultsReady)throw new Error(done.error||t("Falha no processamento FST."));
      const data=parseFstResult(await loadColabResult(done.jobId));
      if(data.video.originalSha256!==originalSha256)throw new Error(t("O resultado não corresponde ao vídeo original do experimento."));
      setResult(data);
      setView("video");
      updateForcedSwimExperiment(experimentId,{status:"review",trackingSelection:{engine:"colab",jobId:done.jobId}});
      if(done.status==="failed")setError(t("Dados preservados; execução interrompida: {0}", done.error));
    }catch(reason){const failure=String(reason);setError(failure);setAnalysisActivity(experimentId,{error:failure,message:failure,videoProgress:null});if(started)updateForcedSwimExperiment(experimentId,{status:"failed"})}
    finally{setAnalysisActivity(experimentId,{starting:false,videoProgress:null})}
  };
  const attach=(event:ChangeEvent<HTMLInputElement>)=>{
    const file=event.target.files?.[0];event.target.value="";if(!file||!experiment)return;
    if(file.size!==experiment.video.sizeBytes||file.name!==experiment.video.filename){setError(t("Selecione o mesmo arquivo de vídeo usado para criar o experimento."));return}
    void run(file);
  };
  const seek=(seconds:number)=>{const next=Math.max(0,Math.min(result?.video.frameCount? (result.video.frameCount-1)/result.video.fps:experiment?.video.durationSec??0,seconds));if(playerRef.current)playerRef.current.currentTime=next;setTime(next)};
  const annotate=()=>{
    if(!experiment||!result||!Number.isFinite(startSec)||!Number.isFinite(endSec)||startSec<0||endSec<=startSec||endSec>result.video.frameCount/result.video.fps){setError(t("Selecione um intervalo válido dentro do vídeo."));return}
    const event:FstAnnotation={id:crypto.randomUUID(),animalId:selectedAnimal,startSec,endSec,label,source:"manual",analysisVersion:FST_VERSION,createdAt:new Date().toISOString(),runId:result.runId};
    updateForcedSwimExperiment(experimentId,current=>({annotations:[...current.annotations,event]}));setError(null);
  };
  if(!experiment)return <div className="page not-found"><h1>{t("Experimento não encontrado")}</h1><Button onClick={()=>navigate({name:"dashboard"})}>{t("Voltar")}</Button></div>;
  const useOriginal=Boolean(originalUrl);
  const displayedWidth=videoSize?.src===videoSource?videoSize.width:result?.video.width??1;
  const displayedHeight=videoSize?.src===videoSource?videoSize.height:result?.video.height??1;
  const selectedColabResult = result?.runId === experiment.trackingSelection?.jobId ? result : null;
  return <ForcedSwimLocalPanel experiment={experiment}>{local => <div className="page results-page fst-results">
    <input ref={fileRef} type="file" accept="video/*" className="sr-only" onChange={attach}/>
    <ResultHeader experiment={experiment} onBack={() => navigate({ name: "dashboard" })}
      description={[...experiment.subjects.map(subject => subject.subjectId), experiment.group, experiment.video.filename].filter(Boolean).join(" · ")}/>
    {error&&visibleView!=="runs"&&<div role="alert" className="validation-box invalid"><Info size={16}/>{error}</div>}
    <ResultTabs id="fst-view" label={t("Áreas da análise FST")} value={visibleView} onChange={setView}/>
    <ResultPanel id="fst-view" view="summary" active={visibleView}>
      {visibleView === "summary" && <ForcedSwimSummary experiment={experiment}
        result={colabSelected ? selectedColabResult : local.result}
        selectedAnimal={selectedAnimal} onAnimalChange={setSelectedAnimal} onSeek={seek}/>}
    </ResultPanel>
    {!colabSelected && (["trajectory","details","exports"] as const).map(tab =>
      <ResultPanel key={tab} id="fst-view" view={tab} active={visibleView}>{local.resultPanels?.[tab]}</ResultPanel>)}
    <ResultPanel id="fst-view" view="video" active={visibleView}>{visibleView==="video"&&<ExperimentVideos experiment={experiment}/>}</ResultPanel>
    <div className="fst-runs-content" role="tabpanel" id="fst-view-runs-panel" aria-labelledby="fst-view-runs-tab" hidden={visibleView!=="runs"}>
      <AnalysisWorkspace experimentId={experimentId} protocol="forced_swim"
          defaultEngine={experiment.trackingSelection?.engine ?? "colab"} local={local}
          colab={{ run: () => void run(), connected: summary.connected, job: workflowJob, error,
            panel: <section className="panel results-runs-panel">
      <h2>{t("Execuções no Colab")}</h2>
      <div className="fst-history">
        {history.length ? history.map((job) => (
          <button type="button" key={job.jobId} className={job.jobId===selectedJobId?"active":""}
            disabled={busy || Boolean(active)}
            aria-pressed={job.jobId===selectedJobId}
            onClick={()=>{if(job.jobId!==selectedJobId){setResult(null);setSelectedJobId(job.jobId)}
              if(job.resultsReady){updateForcedSwimExperiment(experimentId,{trackingSelection:{engine:"colab",jobId:job.jobId},status:"review"});setView("video")}}}>
            <strong>{new Date(job.createdAt).toLocaleString(getAppLanguage())}</strong>
            <span>{jobStatus(job.status)} · {job.jobId.slice(0,8)}</span>
          </button>
        )) : <p>{t("Nenhuma execução registrada.")}</p>}
      </div>
      </section> }} />
    </div>
    <div className="fst-result-content">
    {colabSelected&&!result&&!loadingResult&&visibleView!=="runs"&&visibleView!=="video"&&visibleView!=="summary"&&<section className="panel"><h2>{t("Resultado FST")}</h2><p>{t("Selecione uma execução concluída na aba Análise.")}</p></section>}
    {colabSelected&&loadingResult&&<p role="status">{t("Carregando dados FST da execução…")}</p>}
    {colabSelected&&result&&<>
      <ResultPanel id="fst-view" view="trajectory" active={visibleView}><BoxTrajectoryView tracks={colabTracks} width={result.video.width} height={result.video.height}/></ResultPanel>
      <ResultPanel id="fst-view" view="details" active={visibleView}>
        <AnalysisDetailsLayout video={<DetailsVideoCard description={t("Vídeo e observações sincronizados por cilindro.")}>
        <DetailsVideoStage className="fst-player" canExpand={Boolean(videoSource)} style={{aspectRatio:`${displayedWidth}/${displayedHeight}`,maxWidth:`${690*displayedWidth/displayedHeight}px`}}>
          {videoSource?<video ref={playerRef} src={videoSource} controls controlsList="nofullscreen" playsInline onLoadedMetadata={e=>{if(e.currentTarget.videoWidth>0&&e.currentTarget.videoHeight>0)setVideoSize({src:videoSource,width:e.currentTarget.videoWidth,height:e.currentTarget.videoHeight})}} onTimeUpdate={e=>setTime(e.currentTarget.currentTime)} onSeeked={e=>setTime(e.currentTarget.currentTime)}/>:<div className="fst-player-empty">{t("Vídeo indisponível neste dispositivo. ")}{labeledVideoError||t("Os dados por frame permanecem abaixo.")}</div>}
          {useOriginal&&<svg className="fst-overlay" viewBox={`0 0 ${result.video.width} ${result.video.height}`} aria-label={t("Caixas e pontos sincronizados")}>
            {frameData.map((item,i)=>{const tank=result.tanks.find(value=>value.animalId===item.animalId);if(!tank)return null;return item.presence==="IN_TANK"?<g key={item.animalId}>
              {showBoxes&&item.bbox&&<rect x={item.bbox.x} y={item.bbox.y} width={item.bbox.width} height={item.bbox.height} fill="none" stroke={i?"#e9b85c":"#51ddce"} strokeWidth={Math.max(2,result.video.width/500)}/>}
              {showPoints&&framePoses.filter(p=>p.animalId===item.animalId&&displayableFstPose(p,tank,item.presence)).map((p,k)=><circle key={k} cx={p.xPx!} cy={p.yPx!} r={Math.max(2,result.video.width/350)} fill={i?"#e9b85c":"#51ddce"}/>)}
              <text x={item.bbox?.x??tank.roiPx.x} y={Math.max(22,(item.bbox?.y??tank.roiPx.y)-8)} fill="#fff" stroke="#111" strokeWidth="3" paintOrder="stroke" fontSize={Math.max(15,result.video.width/75)}>{item.animalId}</text>
            </g>:<text key={item.animalId} x={tank.roiPx.x+5} y={tank.roiPx.y+22} fill={item.presence==="UNCERTAIN"?"#e9b85c":"#bbb"} stroke="#111" strokeWidth="3" paintOrder="stroke" fontSize={Math.max(15,result.video.width/75)}>{item.animalId}: {item.presence}</text>})}
          </svg>}
        </DetailsVideoStage>
        <div className="fst-player-controls"><Button variant="secondary" onClick={()=>seek(time-1/result.video.fps)} icon={<SkipBack size={15}/>}>{t("Frame anterior")}</Button><Button variant="secondary" onClick={()=>{const p=playerRef.current;if(!p)return;if(p.paused)void p.play();else p.pause()}} icon={playerRef.current?.paused?<Play size={15}/>:<Pause size={15}/>}>{t("Pausar / reproduzir")}</Button><Button variant="secondary" onClick={()=>seek(time+1/result.video.fps)} icon={<SkipForward size={15}/>}>{t("Próximo frame")}</Button><span>Frame {frame+1}/{result.video.frameCount} · {time.toFixed(2)} s</span></div>
        <input className="fst-seek" type="range" min="0" max={result.video.frameCount-1} step="1" value={frame} aria-label={t("Buscar frame")} onChange={e=>seek(Number(e.target.value)/result.video.fps)}/>
        {useOriginal&&<p className="fst-note">{t("Caixas e pontos usam as coordenadas da análise e acompanham as dimensões reais do vídeo exibido. Revise o MP4 anotado e os dados por frame em casos de dúvida.")}</p>}
        <div className="fst-visibility"><label><input type="checkbox" checked={showBoxes} onChange={e=>setShowBoxes(e.target.checked)}/>{t(" Caixas dinâmicas")}</label><label><input type="checkbox" checked={showPoints} onChange={e=>setShowPoints(e.target.checked)}/>{t(" Pontos anatômicos")}</label></div>
        {!useOriginal&&<p className="fst-note">{t("A visibilidade das caixas e pontos no MP4 anotado é fixa. Reanexe o vídeo original para controlar os overlays.")}</p>}

        </DetailsVideoCard>}>
          <ResultMotionChart tracks={colabTracks} width={result.video.width} height={result.video.height} time={time} onSeek={seek}/>
          <PresenceResultChart subjects={result.subjects} frames={result.frames}/>
          <Card className="fst-review-panel"><CardHeader><CardTitle>{t("Revisão de intervalos")}</CardTitle></CardHeader><CardContent>
            <SelectMenu label={t("Animal em revisão")} value={selectedAnimal} onChange={setSelectedAnimal} options={result.subjects.map(subject=>({value:subject.animalId,label:`${subject.animalId} · ${subject.subjectId}`}))}/>
<p>{t("Marque trechos para revisão. Cada evento mantém sujeito, intervalo, autor manual, versão e execução.")}</p><div className="fst-annotation-form"><label>{t("Início (s)")}<input type="number" min="0" step="0.1" value={startSec} onChange={e=>setStartSec(Number(e.target.value))}/></label><label>{t("Fim (s)")}<input type="number" min="0" step="0.1" value={endSec} onChange={e=>setEndSec(Number(e.target.value))}/></label><SelectMenu label={t("Rótulo da revisão")} value={label} onChange={value=>setLabel(value as FstBehavior)} options={labels.map(value=>({value,label:value}))}/><Button onClick={annotate}>{t("Registrar intervalo")}</Button></div>
        <div className="fst-review-shortlist"><h3>{t("Trechos sugeridos para revisão")}</h3>{result.reviewShortlist.filter(item=>item.animalId===selectedAnimal).slice(0,16).map(item=><button key={`${item.animalId}-${item.startSec}`} onClick={()=>{seek(item.startSec);setStartSec(item.startSec);setEndSec(item.endSec)}}>{item.startSec.toFixed(1)}–{item.endSec.toFixed(1)} s · {item.reason==="LOWER_OBSERVED_MOTION"?t("Menor movimento observado"):item.reason==="HIGHER_OBSERVED_MOTION"?t("Maior movimento observado"):t("Tracking insuficiente")} <ArrowRight size={14}/></button>)}{result.frames.filter(f=>f.animalId===selectedAnimal&&f.presence==="UNCERTAIN").filter((_,i)=>i%Math.max(1,Math.round(result.video.fps))===0).slice(0,5).map(f=><button key={`uncertain-${f.frame}`} onClick={()=>{seek(f.timestampSec);setStartSec(f.timestampSec);setEndSec(Math.min(result.video.frameCount/result.video.fps,f.timestampSec+1))}}>{f.timestampSec.toFixed(1)}{t(" s · Presença incerta ")}<ArrowRight size={14}/></button>)}</div>
        <ol className="fst-annotations">{annotations.map(a=><li key={a.id}><strong>{a.animalId} · {a.label}</strong><span>{a.startSec.toFixed(1)}–{a.endSec.toFixed(1)}{t(" s · manual · ")}{new Date(a.createdAt).toLocaleString(getAppLanguage())}</span></li>)}</ol>

          </CardContent></Card>
        </AnalysisDetailsLayout>
      </ResultPanel>
      <section className="fst-exports" role="tabpanel" id="fst-view-exports-panel" aria-labelledby="fst-view-exports-tab" hidden={visibleView!=="exports"}><h2>{t("Exportações FST")}</h2><p>{t("Arquivos da execução selecionada, separados das métricas de Campo Aberto.")}</p><div>{artifacts.map(file=><a key={file.name} href={file.url} download={file.name}><Download size={15}/>{file.name}</a>)}{labeledVideo&&<a href={labeledVideo} download="fst_annotated.mp4"><Download size={15}/>{t("MP4 anotado")}</a>}</div><Button variant="secondary" disabled={!manifest} onClick={()=>downloadText(`fst-${result.runId}-manifest-reviewed.json`,JSON.stringify({...manifest,reviewExportedAt:new Date().toISOString(),manualAnnotations:annotations},null,2),"application/json")}>{t("Exportar manifesto com revisão humana")}</Button></section>
    </>}
    </div>
  </div>}</ForcedSwimLocalPanel>;
}

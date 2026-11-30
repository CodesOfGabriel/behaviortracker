import { useEffect, useState } from "react";
import { MoveUp } from "lucide-react";
import type { OpenFieldExperiment } from "../../types";
import type { BehaviorAnnotation, BehaviorJob, BehaviorResult, BehaviorReview } from "../../lib/behavior/types";
import { assertBehaviorSource, selectedBehaviorRun } from "../../lib/behavior/selection";
import { reviewedEvents } from "../../lib/behavior/events";
import { manualRearingSummary, rearingEpisodeCounts } from "../../lib/behavior/metrics";
import { Button } from "../../components/ui/Button";
import { isTauriRuntime } from "../colab/connection";
import { listLocalJobs } from "../local/api";
import { cachedAnnotations, listAnnotations, listBehaviorJobs, listBehaviorReviews, loadBehaviorResult,
  loadColabRearingProposals, loadLocalRearingPreview } from "./api";
import { BehaviorMetricSummary } from "./BehaviorMetricSummary";

export function BehaviorExperimentSummary({experiment,onOpen,compact=true}: {experiment:OpenFieldExperiment;onOpen:()=>void;compact?:boolean}) {
  const trackingId=experiment.trackingSelection?.engine==="opencv"?experiment.trackingSelection.jobId:"";
  const colabId=experiment.trackingSelection?.engine==="colab"?experiment.trackingSelection.jobId:"";
  const digest=experiment.video.sha256??"";
  const [jobs,setJobs]=useState<BehaviorJob[]>([]);
  const [error,setError]=useState<string|null>(null);
  const [annotationError,setAnnotationError]=useState<string|null>(null);
  const [annotations,setAnnotations]=useState<BehaviorAnnotation[]|null>(()=>cachedAnnotations(trackingId)??null);
  const [candidates,setCandidates]=useState<{frameIndex:number;timestampSec:number}[]|null>(null);
  const [candidateError,setCandidateError]=useState(false);
  const [loaded,setLoaded]=useState<{jobId:string;result:BehaviorResult;reviews:BehaviorReview[]}|null>(null);
  const selected=selectedBehaviorRun(jobs,digest,experiment.behaviorSelections?.[trackingId]);
  const state=jobs.find(job=>job.jobId===selected)?.state;
  useEffect(()=>{
    if(!compact||!isTauriRuntime())return;
    let live=true;
    async function loadCandidates() {
      if(colabId)return loadColabRearingProposals(experiment.id,colabId);
      if(!trackingId||!digest)return null;
      const [preview, local]=await Promise.allSettled([
        loadLocalRearingPreview(experiment.id,trackingId,digest), listLocalJobs(experiment.id,false),
      ]);
      if(preview.status==="fulfilled"&&preview.value)return preview.value.value.candidates;
      const job=local.status==="fulfilled"&&local.value.find(job=>job.jobId===trackingId&&job.videoSha256===digest);
      if(job&&job.report.rearing)return job.report.rearing.candidates;
      if(preview.status==="rejected")throw preview.reason;
      if(local.status==="rejected")throw local.reason;
      return null;
    }
    void loadCandidates().then(value=>{if(live)setCandidates(value);})
      .catch(()=>{if(live)setCandidateError(true);});
    return()=>{live=false;};
  },[compact,experiment.id,trackingId,colabId,digest]);
  useEffect(()=>{
    if(!isTauriRuntime()||!trackingId||!digest)return;
    let live=true;
    void listAnnotations(trackingId).then(value=>{if(live)setAnnotations(value);}).catch(reason=>{if(live)setAnnotationError(String(reason));});
    return()=>{live=false;};
  },[trackingId,digest]);
  useEffect(()=>{
    if(!isTauriRuntime()||!trackingId||!digest)return;
    let live=true;
    const refresh=()=>void listBehaviorJobs(experiment.id,trackingId).then(value=>{if(live)setJobs(value.filter(job=>job.videoSha256===digest));}).catch(reason=>{if(live)setError(String(reason));});
    refresh();const timer=window.setInterval(refresh,2000);
    return()=>{live=false;window.clearInterval(timer);};
  },[experiment.id,trackingId,digest]);
  useEffect(()=>{
    setLoaded(null);setError(null);
    if(!selected||state!=="succeeded")return;
    let live=true;
    void Promise.all([loadBehaviorResult(selected),listBehaviorReviews(selected)]).then(([result,reviews])=>{
      assertBehaviorSource(result,experiment.id,trackingId,digest);
      if(live)setLoaded({jobId:selected,result,reviews});
    }).catch(reason=>{if(live)setError(String(reason));});
    return()=>{live=false;};
  },[selected,state,experiment.id,trackingId,digest]);
  const data=loaded?.jobId===selected?loaded:null;
  const source=(annotations??[]).filter(entry=>entry.experimentId===experiment.id&&entry.trackingJobId===trackingId&&entry.videoSha256===digest);
  const events=data?reviewedEvents(data.result.events,data.reviews):[];
  if(compact){
    const counts=rearingEpisodeCounts(source,candidates??[],events);
    const reviewedAvailable=Boolean(trackingId&&(annotations!==null||data));
    const pendingAvailable=(candidates!==null||data!==null)&&(!trackingId||annotations!==null);
    return <article className="metric-card metric-rearing" aria-label="Episódios de rearing">
      <div className="metric-icon rearing"><MoveUp size={20} aria-hidden="true"/></div>
      <span>Episódios de rearing</span>
      <dl className="rearing-counts" aria-live="polite">
        <div><dt>Revisados</dt><dd>{reviewedAvailable?counts.confirmed.toLocaleString("pt-BR"):"—"}</dd></div>
        <div><dt>Não revisados</dt><dd>{pendingAvailable?counts.pending.toLocaleString("pt-BR"):"—"}</dd></div>
      </dl>
      {reviewedAvailable&&<small>{counts.rejected.toLocaleString("pt-BR")} {counts.rejected===1?"proposta rejeitada":"propostas rejeitadas"}</small>}
      {(candidateError||annotationError||error)&&<small role="status">Parte da revisão de rearing está indisponível.</small>}
      {isTauriRuntime()&&trackingId&&<Button variant="secondary" size="sm" onClick={onOpen}>Abrir rearing</Button>}
    </article>;
  }
  if(!isTauriRuntime()||!trackingId||!digest)return null;
  const manual=manualRearingSummary(source);
  const hasManual=manual.count>0||source.some(entry=>entry.type==="PROPOSAL_REVIEW");
  return <section className="panel behavior-summary" aria-label="Resumo de rearing da execução selecionada">
    {annotationError&&<p role="alert">{annotationError}</p>}
    {hasManual&&<section className="behavior-metrics" aria-label="Rearing · revisão manual">
      <h3>Rearing · revisão manual</h3>
      <div className="behavior-metric-grid">{[
        ["Rearing confirmado", manual.count],
        ["Com apoio", manual.supported],
        ["Sem apoio", manual.unsupported],
        ["Apoio indeterminado", manual.count-manual.supported-manual.unsupported],
        ["Tempo em intervalos anotados", manual.durationSec==null?"Não medido":`${manual.durationSec.toLocaleString("pt-BR",{maximumFractionDigits:2})} s`],
      ].map(([label,value])=><div className="behavior-metric" key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
      <p>{manual.withoutDuration} ápices confirmados sem início e fim anotados.</p>
    </section>}
    {error&&<p role="alert">{error}</p>}
    {data?<><BehaviorMetricSummary metrics={data.result.metrics} events={events}/>
      <p className="behavior-help">Modelo {data.result.manifest.model.modelVersion} · execução {selected.slice(0,8)} · mesmo vídeo e tracking dos indicadores acima.</p></>:!hasManual&&<><h3>Exploração vertical</h3><p>{state&&state!=="succeeded"?"A execução comportamental selecionada ainda não possui resultado concluído.":"Rearing ainda não mensurado neste tracking. Anote os episódios ou selecione uma classificação na aba Rearing."}</p></>}
    <Button variant="secondary" size="sm" onClick={onOpen}>{data||hasManual?"Revisar episódios de rearing":"Abrir rearing"}</Button>
  </section>;
}

import { t } from "../../i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/Button";
import { Check, X, Settings2 } from "lucide-react";
import { SelectMenu } from "../../components/ui/SelectMenu";
import type { ProposalReviewInput, ProposalReviewState, RearingTag } from "../../lib/behavior/types";
import { installLocalRearingApexModel, loadLocalRearingPreview, previewLocalRearingGeometry, previewLocalRearingPeaks, type RearingPreview } from "./api";

type Candidate = {frameIndex:number;timestampSec:number;startSec?:number;endSec?:number;
  verification?:"consistent"|"limited"|"insufficient";reasons?:string[];score?:number;scoreKind?:string;observation?:string;
  evidence?:{axisLengthRatio:number|null}};
const evidenceLabels:Record<string,string>={shortened_axis:"Eixo corporal encurtado",shortened_silhouette:"Silhueta encurtada",
  compact_silhouette:"Corpo mais compacto",image_supported_head_on_wall:"Cabeça projetada na parede com apoio na imagem",
  posture_transition:"Mudança de postura",low_displacement:"Pouco deslocamento",axis_unresolved:"Skeleton sem direção confiável"};

export function RearingDetectionPanel({experimentId,trackingJobId,videoSha256,savedCandidates=[],disabled,onSeek,reviews,onReview,onComplete,advancedContent}: {
  experimentId:string;trackingJobId:string;videoSha256:string;savedCandidates?:Candidate[];disabled:boolean;
  onSeek:(time:number)=>boolean;reviews:Record<number,ProposalReviewState>;
  onReview:(review:Omit<ProposalReviewInput,"annotatorId">)=>Promise<boolean>;onComplete:()=>void;advancedContent?:ReactNode;
}) {
  const [preview,setPreview]=useState<RearingPreview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null);
  const [modelPath,setModelPath]=useState(""),[installed,setInstalled]=useState(false);
  const [selected,setSelected]=useState<number|null>(null);
  const [pendingSeek,setPendingSeek]=useState<number|null>(null);
  const [tags,setTags]=useState<Record<number,RearingTag>>({});
  const live=useRef(true);
  const settings=useRef<HTMLDialogElement>(null);
  const proposalCard=useRef<HTMLElement>(null);
  useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
  useEffect(()=>{
    let current=true;
    void loadLocalRearingPreview(experimentId,trackingJobId,videoSha256)
      .then(value=>{if(current)setPreview(previous=>previous??value);})
      .catch(()=>{if(current)setError(t("Não foi possível recuperar a última busca de rearing."));});
    return()=>{current=false;};
  },[experimentId,trackingJobId,videoSha256]);
  const candidates:Candidate[]=preview?.value.candidates??savedCandidates;
  const reviewedCount=candidates.filter(candidate=>reviews[candidate.frameIndex]).length;
  const complete=candidates.length>0&&reviewedCount===candidates.length;
  const candidate=candidates.find(item=>item.frameIndex===selected)
    ??candidates.find(item=>!reviews[item.frameIndex])??candidates[0];
  const currentIndex=candidate?candidates.indexOf(candidate):-1;
  const review=candidate?reviews[candidate.frameIndex]:undefined;
  const tag=review?.label??(candidate?tags[candidate.frameIndex]:undefined)??"REARING_UNSPECIFIED";
  useEffect(()=>{
    if(pendingSeek==null||disabled||busy)return;
    const active=candidates.find(item=>item.frameIndex===pendingSeek);
    setPendingSeek(null);
    if(active&&onSeek(active.timestampSec))proposalCard.current?.querySelector("button")?.focus({preventScroll:true});
  },[pendingSeek,disabled,busy,candidates,onSeek]);
  function select(candidate:Candidate) {
    if(onSeek(candidate.timestampSec))setSelected(candidate.frameIndex);
  }
  async function save(candidate:Candidate,decision:"accept"|"reject",label:RearingTag,advance:boolean) {
    const saved=await onReview({frameIndex:candidate.frameIndex,timestampSec:candidate.timestampSec,decision,...(decision==="accept"?{label}:{})});
    if(!saved||!live.current||!advance)return;
    const index=candidates.indexOf(candidate);
    const next=[...candidates.slice(index+1),...candidates.slice(0,index)].find(item=>!reviews[item.frameIndex]);
    if(next){setSelected(next.frameIndex);setPendingSeek(next.frameIndex);}
    else setSelected(candidate.frameIndex);
  }
  async function operation(action:()=>Promise<void>) {
    setBusy(true);setError(null);
    try{await action();}catch(reason){if(live.current)setError(String(reason));}finally{if(live.current)setBusy(false);}
  }
  async function detect(kind:"geometry"|"model") {
    await operation(async()=>{
      const value:RearingPreview=kind==="geometry"
        ? {kind,value:await previewLocalRearingGeometry(experimentId,trackingJobId,videoSha256)}
        : {kind,value:await previewLocalRearingPeaks(experimentId,trackingJobId,videoSha256,modelPath)};
      if(live.current){setPreview(value);setSelected(null);setPendingSeek(null);}
    });
  }
  return <section className="behavior-detection" aria-label={t("Detector automático no estúdio")}>
    <div className="behavior-detection-toolbar">
      <Button size="sm" loading={busy} disabled={disabled} onClick={()=>void detect("geometry")}>{t("Procurar rearing pelo tracking")}</Button>
      <Button size="sm" variant="secondary" aria-label={t("Configurar detecção")} title={t("Configurar detecção")} onClick={()=>settings.current?.showModal()}><Settings2 size={16} aria-hidden="true"/></Button>
    </div>
    {error&&<p role="alert" className="validation-box invalid">{error}</p>}
    <section className="behavior-automatic-results" aria-label={t("Propostas encontradas automaticamente")}>
      <div className="behavior-proposals-heading"><h4>{t("Propostas de rearing")}</h4>
        <p aria-live="polite">{reviewedCount}{t(" de ")}{candidates.length}{t(" revisadas")}</p></div>
      <div className="behavior-evidence-proposals" role="region" aria-label={t("Lista de sugestões")}>
        {candidate&&<article ref={proposalCard} key={candidate.frameIndex} className="behavior-proposal" data-frame-index={candidate.frameIndex} data-review={review?.decision??"pending"} aria-label={t("Sugestão em {0} s", candidate.timestampSec.toFixed(3))}>
        <Button type="button" variant="secondary"
        className="behavior-proposal-card" aria-label={t("Revisar proposta em {0} s", candidate.timestampSec.toFixed(3))} aria-pressed={selected===candidate.frameIndex}
        disabled={disabled||busy} onClick={()=>select(candidate)}>
        <strong>{candidate.timestampSec.toFixed(3)} s · {candidate.verification==="consistent"?t("Sinais concordantes"):candidate.verification==="limited"?t("Evidência limitada"):candidate.observation==="UNCERTAIN"?t("Tracking incerto"):t("Revisão necessária")}</strong>
        {!!candidate.reasons?.length&&<span>{candidate.reasons.map(reason=>t(evidenceLabels[reason]??reason)).join(" · ")}</span>}
        {candidate.startSec!=null&&candidate.endSec!=null&&<span>{t("Trecho sugerido: ")}{candidate.startSec.toFixed(2)}–{candidate.endSec.toFixed(2)}{t(" s (limites estimados).")}</span>}
        {candidate.evidence?.axisLengthRatio!=null&&<span>{t("Eixo corporal: ")}{(candidate.evidence.axisLengthRatio*100).toFixed(0)}{t("% da referência.")}</span>}
        {candidate.score!=null&&(preview?.kind==="model"||candidate.scoreKind==="model_score")&&<span>{t("Score do modelo: ")}{(candidate.score*100).toFixed(0)}{t("% (não calibrado).")}</span>}
      </Button>
        <div className="behavior-proposal-review">
          <div className="behavior-proposal-actions">
            <span>{review?.decision==="accept"?t("Confirmado"):review?.decision==="reject"?t("Rejeitado"):t("Pendente")}</span>
            <Button type="button" size="sm" variant="secondary" className="behavior-proposal-accept"
              aria-label={t("Confirmar proposta em {0} s", candidate.timestampSec.toFixed(3))} title={t("Confirmar rearing")} aria-pressed={review?.decision==="accept"}
              disabled={disabled||busy||review?.decision==="accept"} onClick={()=>void save(candidate,"accept",tag,true)}><Check size={18} aria-hidden="true"/></Button>
            <Button type="button" size="sm" variant="secondary" className="behavior-proposal-reject"
              aria-label={t("Rejeitar proposta em {0} s", candidate.timestampSec.toFixed(3))} title={t("Não é rearing")} aria-pressed={review?.decision==="reject"}
              disabled={disabled||busy||review?.decision==="reject"} onClick={()=>void save(candidate,"reject",tag,true)}><X size={18} aria-hidden="true"/></Button>
          </div>
          <SelectMenu label={t("Tag (opcional)")} value={tag} disabled={disabled||busy}
            options={[{value:"REARING_UNSPECIFIED",label:t("Sem tag")},{value:"REARING_SUPPORTED",label:t("Com apoio")},{value:"REARING_UNSUPPORTED",label:t("Sem apoio")}]}
            onChange={value=>{
              if(review?.decision==="accept")void save(candidate,"accept",value as RearingTag,false);
              else setTags(old=>({...old,[candidate.frameIndex]:value as RearingTag}));
            }}/>
        </div>
      </article>}
      {!candidates.length&&<p>{preview?t("Nenhuma proposta encontrada nesta busca."):t("Execute a busca para localizar propostas neste tracking.")}</p>}
      </div>
      {candidates.length>1&&<nav className="behavior-proposal-navigation" aria-label={t("Navegar propostas")}>
        <Button size="sm" variant="secondary" disabled={disabled||busy||currentIndex<=0}
          onClick={()=>select(candidates[currentIndex-1])}>{t("Anterior")}</Button>
        <output aria-label={t("Posição da proposta")}>{currentIndex+1} / {candidates.length}</output>
        <Button size="sm" variant="secondary" disabled={disabled||busy||currentIndex>=candidates.length-1}
          onClick={()=>select(candidates[currentIndex+1])}>{t("Próxima")}</Button>
      </nav>}
      {complete&&<div className="behavior-proposals-complete"><Button type="button" size="sm" disabled={disabled||busy} onClick={onComplete}>{t("Concluir revisão")}</Button></div>}
    </section>
    <dialog ref={settings} className="behavior-data-dialog" aria-label={t("Configuração da detecção")}><header><h3>{t("Configuração da detecção")}</h3><Button size="sm" variant="secondary" onClick={()=>settings.current?.close()}>{t("Voltar às sugestões")}</Button></header>
    <p>{t("Os candidatos são propostas para revisão humana, sem duração validada automaticamente.")}</p>
    {preview&&<p role="status">{t(preview.value.message)}</p>}
    {preview?.kind==="geometry"&&preview.value.annotationComparison&&preview.value.annotationComparison.annotatedPeaks>0&&<p>{t("Concordância com suas marcações: ")}{preview.value.annotationComparison.truePositive}{t(" de ")}{preview.value.annotationComparison.annotatedPeaks}{t(" ápices localizados (±0,5 s).")}{" "}{preview.value.annotationComparison.falsePositive}{t(" propostas sem ápice correspondente. Esta conferência no mesmo vídeo não é validação independente.")}</p>}
    {preview?.kind==="model"&&preview.value.sameTrainingVideo&&<p>{t("Este vídeo participou do treinamento. As propostas abaixo não medem precisão em um vídeo independente.")}</p>}
    {preview?.value.trackingTermination&&<p>{t("Propostas encerradas em ")}{preview.value.trackingTermination.timestampSec.toFixed(2)}{t(" s: entrada do pesquisador.")}</p>}
    <details><summary>{t("Detector com modelo local")}</summary>
      <p>{t("Modelo experimental treinado com ápices humanos. As propostas exigem revisão.")}</p>
      <label>{t("Pasta do modelo de ápices")}<input value={modelPath} disabled={disabled||busy} onChange={e=>{setModelPath(e.target.value);setInstalled(false);}} placeholder={t("Pasta com manifest.json e peak_model.json")}/></label>
      <Button variant="secondary" loading={busy} disabled={disabled||!modelPath.trim()} onClick={()=>void detect("model")}>{t("Detectar ápices com modelo local")}</Button>
      <Button variant="secondary" loading={busy} disabled={disabled||!modelPath.trim()} onClick={()=>void operation(async()=>{
        await installLocalRearingApexModel(modelPath);if(live.current)setInstalled(true);
      })}>{t("Usar nas próximas análises locais e Colab")}</Button>
      {installed&&<p role="status">{t("Modelo selecionado para novas análises de Campo Aberto. As propostas continuam pendentes de revisão.")}</p>}
    </details>
    {advancedContent}
    </dialog>
  </section>;
}

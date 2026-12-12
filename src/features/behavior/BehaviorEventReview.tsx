import { t } from "../../i18n";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { useState } from "react";
import { Button } from "../../components/ui/Button";
import { postureLabels, type BehaviorEvent, type BehaviorReview, type OftPosture } from "../../lib/behavior/types";
import { intervalError } from "../../lib/behavior/validation";

function EventRow({event,analysisStart,duration,reviewer,onReview,onSeek}: {event:BehaviorEvent;analysisStart:number;duration:number;reviewer:string;onReview:(event:BehaviorReview)=>Promise<void>;onSeek:(time:number)=>void}) {
  const [editing,setEditing]=useState(false), [start,setStart]=useState(event.startSec), [end,setEnd]=useState(event.endSec), [label,setLabel]=useState(event.behavior);
  const [busy,setBusy]=useState(false), [error,setError]=useState<string|null>(null);
  async function review(type:BehaviorReview["type"]) {
    const problem=type==="CORRECT"?intervalError(start,end,duration)
      ?? (start < analysisStart ? t("O episódio começa antes da primeira presença confirmada.") : null):null;
    if(problem||!reviewer.trim()){setError(problem||t("Informe o identificador do revisor."));return;}
    setBusy(true);setError(null);
    try{await onReview({id:crypto.randomUUID(),type,eventId:event.eventId,reviewerId:reviewer.trim(),createdAt:new Date().toISOString(),
      ...(type==="CORRECT"?{startSec:start,endSec:end,label}: {})});setEditing(false);}
    catch(reason){setError(String(reason));}finally{setBusy(false);}
  }
  const statuses={pending:t("Pendente"),confirmed:t("Confirmado"),rejected:t("Rejeitado"),corrected:t("Corrigido")};
  return <div className="behavior-event-row"><div><button type="button" className="behavior-event-seek" onClick={()=>onSeek(event.startSec)}><strong>{event.startSec.toFixed(3)} – {event.endSec.toFixed(3)} s</strong></button><span>{t(postureLabels[event.behavior])} · {t(statuses[event.reviewStatus])}{event.censored?t(" · contém intervalo desconhecido"):""}</span></div>
    <div className="behavior-review-actions"><Button size="sm" variant="secondary" disabled={busy} onClick={()=>void review("CONFIRM")}>{t("Confirmar")}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>void review("REJECT")}>{t("Rejeitar")}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={()=>setEditing(!editing)}>{t("Corrigir")}</Button></div>
    {editing&&<div className="behavior-correct-form"><label>{t("Início (s)")}<input type="number" step=".001" value={start} onChange={e=>setStart(Number(e.target.value))}/></label><label>{t("Fim (s)")}<input type="number" step=".001" value={end} onChange={e=>setEnd(Number(e.target.value))}/></label>
      <SelectMenu label={t("Comportamento")} value={label} onChange={value=>setLabel(value as OftPosture)} options={Object.entries(postureLabels).map(([value,label])=>({value,label:t(label)}))}/><Button size="sm" loading={busy} onClick={()=>void review("CORRECT")}>{t("Salvar correção")}</Button></div>}
    {error&&<p role="alert">{error}</p>}
  </div>;
}
export function BehaviorEventReview({events,analysisStart=0,duration,onReview,onSeek}: {events:BehaviorEvent[];analysisStart?:number;duration:number;onReview:(event:BehaviorReview)=>Promise<void>;onSeek:(time:number)=>void}) {
  const [reviewer,setReviewer]=useState("");
  return <section className="behavior-event-review"><h3>{t("Revisar episódios")}</h3><label>{t("Revisor")}<input value={reviewer} onChange={e=>setReviewer(e.target.value)} placeholder={t("Seu identificador")} maxLength={200}/></label>
    {events.length?events.map(event=><EventRow key={`${event.eventId}:${event.reviewStatus}`} event={event} analysisStart={analysisStart} duration={duration} reviewer={reviewer} onReview={onReview} onSeek={onSeek}/>):<p>{t("Nenhum episódio automático nesta execução. Confira a cobertura antes de interpretar a contagem.")}</p>}
  </section>;
}

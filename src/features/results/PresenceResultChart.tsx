import { getAppLanguage, t } from "../../i18n";
import { useMemo } from "react";
import { ChartNoAxesColumnIncreasing } from "lucide-react";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "../../components/ui/card";
import { fstSessionObservations } from "../../lib/fst";
import type { TankPresence } from "../../types";

type PresenceData = { subjects: { animalId: string; subjectId: string }[]; frames: { animalId: string; presence: TankPresence; timestampSec: number }[] };

export function PresenceResultChart(data: PresenceData) {
  return <Card><CardHeader><CardTitle className="details-card-title"><ChartNoAxesColumnIncreasing size={16}/>{t("Presença por cilindro")}</CardTitle><CardDescription>{t("Distribuição dos quadros observados por animal.")}</CardDescription></CardHeader>
    <CardContent><PresenceResultRows {...data}/></CardContent>
  </Card>;
}

export function PresenceResultRows({ subjects, frames }: PresenceData) {
  const rows=useMemo(()=>subjects.map(subject=>{
    const counts={IN_TANK:0,UNCERTAIN:0,NOT_IN_TANK:0};
    for(const frame of fstSessionObservations(frames, subject.animalId))counts[frame.presence]++;
    return {...subject,counts,total:counts.IN_TANK+counts.UNCERTAIN+counts.NOT_IN_TANK};
  }),[subjects,frames]);
  return <><div className="presence-chart-legend"><span><i className="presence-in"/>{t("Presença")}</span><span><i className="presence-uncertain"/>{t("Incerto")}</span><span><i className="presence-out"/>{t("Ausência")}</span></div>
      <div className="presence-result-rows">{rows.map(row=><div key={row.animalId}><div className="presence-result-label"><strong>{row.subjectId}</strong><span>{row.total.toLocaleString(getAppLanguage())}{t(" quadros")}</span></div>
        <div className="presence-result-bar" role="img" aria-label={t("{0}: {1} presença, {2} incertos, {3} ausência", row.subjectId, row.counts.IN_TANK, row.counts.UNCERTAIN, row.counts.NOT_IN_TANK)}>
          {(["IN_TANK","UNCERTAIN","NOT_IN_TANK"] as const).map((key,i)=><span key={key} className={["presence-in","presence-uncertain","presence-out"][i]} style={{width:`${row.total?row.counts[key]/row.total*100:0}%`}}/>)}</div>
        <p>{row.total?t("{0}% com presença · {1} incertos", (100*row.counts.IN_TANK/row.total).toFixed(1), row.counts.UNCERTAIN.toLocaleString(getAppLanguage())):t("Presença não confirmada")}</p>
      </div>)}</div><p className="details-chart-note">{t("Presença visual. Imobilidade, natação e escalada não são classificadas automaticamente.")}</p>
  </>;
}

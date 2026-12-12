import { getAppLanguage, t } from "../../i18n";
import type { BehaviorEvent, BehaviorMetrics } from "../../lib/behavior/types";
import { reviewedSummary } from "../../lib/behavior/metrics";

const number=(value:number|null,digits=0)=>value==null?t("Não mensurável"):value.toLocaleString(getAppLanguage(),{maximumFractionDigits:digits});
export function BehaviorMetricSummary({metrics,events,compact=false}: {metrics:BehaviorMetrics;events:BehaviorEvent[];compact?:boolean}) {
  const r=metrics.rearing, reviewed=reviewedSummary(events);
  return <section className="behavior-metrics" aria-label={t("Exploração vertical")}>
    <h3>{t("Exploração vertical ")}<span className="behavior-experimental">{t("Experimental · automático")}</span></h3>
    <div className="behavior-metric-grid">{[
      [t("Rearing total"),number(r.totalCount)],[t("Tempo em rearing"),r.totalDurationSec==null?t("Não mensurável"):`${number(r.totalDurationSec,2)} s`],
      [t("Latência"),r.latencyExact?`${number(r.latencySec,2)} s`:t("Não exata / não observada")],[t("Com apoio"),number(r.supportedCount)],
      [t("Sem apoio"),number(r.unsupportedCount)],[t("Apoio indeterminado"),number(r.unspecifiedCount)],
      ...(!compact?[[t("Duração média / máxima"),`${number(r.meanDurationSec,2)} / ${number(r.maxDurationSec,2)} s`],
      [t("Episódios / minuto classificável"),number(r.perClassifiableMinute,2)],[t("Tempo classificável em rearing"),r.percentClassifiableTime==null?t("Não mensurável"):`${number(r.percentClassifiableTime,2)}%`]]:[]),
    ].map(([label,value])=><div className="behavior-metric" key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
    <p>{t("Cobertura comportamental: ")}<strong>{number(metrics.coveragePct,1)}%</strong> · {number(metrics.classifiableDurationSec,2)}{t(" s classificáveis · ")}{number(metrics.unknownDurationSec,2)}{t(" s desconhecidos.")}</p>
    {!r.latencyExact&&r.firstObservedRearingSec!=null&&<p>{t("Primeiro rearing observado em ")}{number(r.firstObservedRearingSec,2)}{t(" s; o trecho anterior contém incerteza.")}</p>}
    <p>{t("Revisão humana: ")}<strong>{reviewed.count}{t(" episódios confirmados ou corrigidos")}</strong> · {number(reviewed.durationSec,2)} s · {reviewed.pending}{t(" pendentes · ")}{reviewed.rejected}{t(" rejeitados. A revisão de episódios não estabelece revisão exaustiva da sessão.")}</p>
  </section>;
}

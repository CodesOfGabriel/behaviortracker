import { getAppLanguage, t } from "../../i18n";
import { Download, Footprints, Gauge, Map, Route, Info } from "lucide-react";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { Button } from "../../components/ui/Button";
import { formatDuration } from "../../lib/format";
import type { OftMetrics } from "../../types";
import type { ReactNode } from "react";
import { ResultSummary, SummaryDetailCard, type SummaryMetric } from "./ResultSummary";
export type MetricReferenceMode="reviewed"|"floor_box_estimate";
const value=(number:number|null,unit:string,digits=1)=>number==null?t("Não mensurável"):`${number.toLocaleString(getAppLanguage(),{minimumFractionDigits:digits,maximumFractionDigits:digits})} ${unit}`;
export function OpenFieldMetricSummary({metrics,mode,onModeChange,hasBoxes,hasPendingReference,onExport,behavior,analysisInfo}:{
  metrics:OftMetrics|null;mode:MetricReferenceMode;onModeChange:(mode:MetricReferenceMode)=>void;hasBoxes:boolean;hasPendingReference:boolean;onExport:()=>void;behavior:ReactNode;analysisInfo:ReactNode;
}) {
  const estimated=mode==="floor_box_estimate";
  const classifiable=metrics&&metrics.validDurationSec>0;
  const cards: SummaryMetric[] = [
    { label: estimated ? t("Distância estimada") : t("Distância válida"), value: value(metrics?.distanceCm ?? null, "cm"),
      detail: t("Somente pares consecutivos no piso"), icon: Route, tone: "distance" },
    { label: estimated ? t("Velocidade média estimada") : t("Velocidade média"), value: value(metrics?.meanSpeedCmS ?? null, "cm/s", 2),
      detail: t("Tempo observado dos pares utilizáveis"), icon: Gauge, tone: "speed" },
    { label: estimated ? t("Tempo estimado no centro") : t("Tempo no centro"), value: value(classifiable ? metrics.centerTimeSec : null, "s"),
      detail: metrics?.centerPctClassifiable == null ? t("Sem tempo classificável") : t("{0}% do tempo classificável", metrics.centerPctClassifiable.toFixed(1)), icon: Map, tone: "center-time" },
    { label: estimated ? t("Entradas estimadas no centro") : t("Entradas observadas no centro"), value: classifiable ? metrics.centerEntries : null,
      detail: t("Permanência mínima de 0,2 s"), icon: Footprints, tone: "entries" },
  ];
  return <ResultSummary metrics={cards} extraMetric={behavior} analysisInfo={analysisInfo}>
    {metrics&&<SummaryDetailCard title={estimated?t("Estimativas pelo centro da caixa"):t("Métricas da referência revisada")}
      description={estimated?t("Cálculo geométrico nos trechos observados no piso, com a calibração da arena."):t("Referência elegível pelas regras de qualidade e revisão desta execução.")}
      control={<SelectMenu label={t("Referência dos indicadores")} value={mode} onChange={value=>onModeChange(value as MetricReferenceMode)}
        options={[{value:"reviewed",label:t("Referência revisada")},...(hasBoxes?[{value:"floor_box_estimate",label:t("Centro da caixa · estimativa no piso")}]:[])]}/> }>
      {hasPendingReference&&<p className="metric-reference-note"><Info size={14}/>{estimated?t("O centro da caixa ainda não foi aprovado como referência revisada. Estes valores são estimativas, sem aprovação automática das observações."):t("Há caixas observadas cuja referência geométrica ainda não foi aprovada. Selecione a estimativa no piso para consultar esses trechos.")}</p>}
      {metrics.analysisStartSec != null && <p className="metric-reference-note">{t("Primeira presença confirmada aos ")}{metrics.analysisStartSec.toLocaleString(getAppLanguage(), {maximumFractionDigits: 3})}{t(" s do vídeo.")}</p>}
      <div className="metric-coverage-row"><span><i/>{metrics.coveragePct.toFixed(1)}{t("% do tempo com pares utilizáveis")}</span><span>{formatDuration(metrics.validDurationSec)}{t(" de ")}{formatDuration(metrics.analysisDurationSec)}</span></div>
      <div className="metric-coverage-track" aria-label={t("Cobertura dos indicadores: {0}%", metrics.coveragePct.toFixed(1))}><span style={{width:`${Math.min(100,metrics.coveragePct)}%`}}/></div>
      {!classifiable&&<p role="status" className="metric-reference-note">{metrics.analysisStartSec === null ? t("Presença do animal ainda não confirmada no vídeo.")
        : estimated?t("Não há pares consecutivos de caixas aceitas no piso. Confira a calibração e os alertas de rastreamento; posições na parede, previsões e perdas não permitem medir estes indicadores."):t("Não há pares consecutivos de posições elegíveis nesta referência. Ausência de dados utilizáveis não significa que o animal ficou parado.")}</p>}
      {estimated&&<div className="metric-estimate-actions"><span>{t("Trechos incertos permanecem desconhecidos. Os valores não representam o vídeo inteiro.")}</span><Button size="sm" variant="secondary" icon={<Download size={14}/>} onClick={onExport}>{t("Exportar estimativas")}</Button></div>}
    </SummaryDetailCard>}
  </ResultSummary>;
}

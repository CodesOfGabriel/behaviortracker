import { Download, Footprints, Gauge, Map, Route, Info } from "lucide-react";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { Button } from "../../components/ui/Button";
import { formatDuration } from "../../lib/format";
import type { OftMetrics } from "../../types";
import type { ReactNode } from "react";
import { ResultSummary, SummaryDetailCard, type SummaryMetric } from "./ResultSummary";
export type MetricReferenceMode="reviewed"|"floor_box_estimate";
const value=(number:number|null,unit:string,digits=1)=>number==null?"Não mensurável":`${number.toLocaleString("pt-BR",{minimumFractionDigits:digits,maximumFractionDigits:digits})} ${unit}`;
export function OpenFieldMetricSummary({metrics,mode,onModeChange,hasBoxes,hasPendingReference,onExport,behavior,analysisInfo}:{
  metrics:OftMetrics|null;mode:MetricReferenceMode;onModeChange:(mode:MetricReferenceMode)=>void;hasBoxes:boolean;hasPendingReference:boolean;onExport:()=>void;behavior:ReactNode;analysisInfo:ReactNode;
}) {
  const estimated=mode==="floor_box_estimate";
  const classifiable=metrics&&metrics.validDurationSec>0;
  const cards: SummaryMetric[] = [
    { label: estimated ? "Distância estimada" : "Distância válida", value: value(metrics?.distanceCm ?? null, "cm"),
      detail: "Somente pares consecutivos no piso", icon: Route, tone: "distance" },
    { label: estimated ? "Velocidade média estimada" : "Velocidade média", value: value(metrics?.meanSpeedCmS ?? null, "cm/s", 2),
      detail: "Tempo observado dos pares utilizáveis", icon: Gauge, tone: "speed" },
    { label: estimated ? "Tempo estimado no centro" : "Tempo no centro", value: value(classifiable ? metrics.centerTimeSec : null, "s"),
      detail: metrics?.centerPctClassifiable == null ? "Sem tempo classificável" : `${metrics.centerPctClassifiable.toFixed(1)}% do tempo classificável`, icon: Map, tone: "center-time" },
    { label: estimated ? "Entradas estimadas no centro" : "Entradas observadas no centro", value: classifiable ? metrics.centerEntries : null,
      detail: "Permanência mínima de 0,2 s", icon: Footprints, tone: "entries" },
  ];
  return <ResultSummary metrics={cards} extraMetric={behavior} analysisInfo={analysisInfo}>
    {metrics&&<SummaryDetailCard title={estimated?"Estimativas pelo centro da caixa":"Métricas da referência revisada"}
      description={estimated?"Cálculo geométrico nos trechos observados no piso, com a calibração da arena.":"Referência elegível pelas regras de qualidade e revisão desta execução."}
      control={<SelectMenu label="Referência dos indicadores" value={mode} onChange={value=>onModeChange(value as MetricReferenceMode)}
        options={[{value:"reviewed",label:"Referência revisada"},...(hasBoxes?[{value:"floor_box_estimate",label:"Centro da caixa · estimativa no piso"}]:[])]}/> }>
      {hasPendingReference&&<p className="metric-reference-note"><Info size={14}/>{estimated?"O centro da caixa ainda não foi aprovado como referência revisada. Estes valores são estimativas, sem aprovação automática das observações.":"Há caixas observadas cuja referência geométrica ainda não foi aprovada. Selecione a estimativa no piso para consultar esses trechos."}</p>}
      {metrics.analysisStartSec != null && <p className="metric-reference-note">Primeira presença confirmada aos {metrics.analysisStartSec.toLocaleString("pt-BR", {maximumFractionDigits: 3})} s do vídeo.</p>}
      <div className="metric-coverage-row"><span><i/>{metrics.coveragePct.toFixed(1)}% do tempo com pares utilizáveis</span><span>{formatDuration(metrics.validDurationSec)} de {formatDuration(metrics.analysisDurationSec)}</span></div>
      <div className="metric-coverage-track" aria-label={`Cobertura dos indicadores: ${metrics.coveragePct.toFixed(1)}%`}><span style={{width:`${Math.min(100,metrics.coveragePct)}%`}}/></div>
      {!classifiable&&<p role="status" className="metric-reference-note">{metrics.analysisStartSec === null ? "Presença do animal ainda não confirmada no vídeo."
        : estimated?"Não há pares consecutivos de caixas aceitas no piso. Confira a calibração e os alertas de rastreamento; posições na parede, previsões e perdas não permitem medir estes indicadores.":"Não há pares consecutivos de posições elegíveis nesta referência. Ausência de dados utilizáveis não significa que o animal ficou parado."}</p>}
      {estimated&&<div className="metric-estimate-actions"><span>Trechos incertos permanecem desconhecidos. Os valores não representam o vídeo inteiro.</span><Button size="sm" variant="secondary" icon={<Download size={14}/>} onClick={onExport}>Exportar estimativas</Button></div>}
    </SummaryDetailCard>}
  </ResultSummary>;
}

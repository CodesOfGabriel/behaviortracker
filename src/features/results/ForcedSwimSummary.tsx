import { ScanLine, SquareCheck, SquareDashed, Timer } from "lucide-react";
import { useMemo } from "react";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { formatDuration } from "../../lib/format";
import { meanFstObserved, summarizeFstPresence, type FstFrame, type FstResult } from "../../lib/fst";
import type { ForcedSwimExperiment } from "../../types";
import type { LocalFstResult } from "../local/api";
import { ExperimentRunSummary } from "./ExperimentRunSummary";
import { PresenceResultRows } from "./PresenceResultChart";
import { ResultSummary, SummaryDetailCard, type SummaryMetric } from "./ResultSummary";

const number = new Intl.NumberFormat("pt-BR");
const decimal = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const presenceColor = { IN_TANK: "#51d2b0", NOT_IN_TANK: "#888f98", UNCERTAIN: "#d6a74f" };
function meanObserved(frames: FstFrame[], field: "relativeMotion" | "silhouetteChange" | "centroidMotion") {
  return meanFstObserved(frames, field)?.toLocaleString("pt-BR", {
    minimumFractionDigits: 3, maximumFractionDigits: 3,
  }) ?? "Dados insuficientes";
}

function ColabAnimalDetails({ result, animalId, onSeek }: { result: FstResult; animalId: string; onSeek: (sec: number) => void }) {
  const frames = useMemo(() => result.frames.filter(frame => frame.animalId === animalId), [animalId, result.frames]);
  const quality = result.quality?.[animalId];
  const gaps = result.insufficientIntervals[animalId] ?? [];
  const binCount = Math.min(120, frames.length);
  const bins = Array.from({ length: binCount }, (_, index) => frames[Math.floor(index * frames.length / binCount)]);
  const details = [
    ["Tempo de vídeo analisado", formatDuration(result.video.frameCount / result.video.fps)],
    ["Tempo com presença", quality ? formatDuration(quality.presenceSec) : "Não mensurável"],
    ["Cobertura anatômica com presença", quality ? `${decimal.format(quality.anatomicalCoverage * 100)}%` : "Não mensurável"],
    ["Tempo com dados insuficientes", quality ? formatDuration(quality.insufficientDataSec) : "Não mensurável"],
    ["Movimento corporal relativo", `${meanObserved(frames, "relativeMotion")} · diagonais da ROI/s`],
    ["Alteração de silhueta", `${meanObserved(frames, "silhouetteChange")} · fração/s`],
    ["Movimento do centro corporal", `${meanObserved(frames, "centroidMotion")} · diagonais da ROI/s`],
  ];
  return <>
    <dl className="summary-meta-grid">{details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {bins.length > 0 && <>
      <div className="fst-timeline-label">Presença</div>
      <div className="fst-timeline" role="group" aria-label={`Presença temporal de ${animalId}`}>
        {bins.map(item => <button key={item.frame} type="button" title={`${decimal.format(item.timestampSec)} s · ${item.presence}`}
          style={{ background: presenceColor[item.presence] }} onClick={() => onSeek(item.timestampSec)}/>)}
      </div>
      <div className="fst-timeline-label">Atividade visual</div>
      <div className="fst-timeline" role="group" aria-label={`Atividade observada de ${animalId}`}>
        {bins.map(item => {
          const inTank = item.presence === "IN_TANK";
          const motion = item.relativeMotion;
          return <button key={item.frame} type="button" onClick={() => onSeek(item.timestampSec)}
            title={`${decimal.format(item.timestampSec)} s · ${inTank ? motion === null ? "rastreamento insuficiente" : `movimento relativo ${motion.toFixed(3)}` : item.presence}`}
            style={{ background: inTank ? motion === null ? "#87749b" : "#27b98f" : presenceColor[item.presence],
              opacity: inTank && motion !== null ? Math.min(1, .35 + motion * 4) : 1 }}/>;
        })}
      </div>
      <div className="fst-timeline-legend"><span>● Presente</span><span>● Ausente</span><span>● Incerto</span><span className="tracking-gap">● Rastreamento insuficiente</span></div>
      <p className="details-chart-note">As faixas mostram presença e movimento visual. A classificação do comportamento é manual.</p>
    </>}
    {gaps.length > 0 && <div className="fst-insufficient-list"><h3>Intervalos de rastreamento insuficiente</h3>
      {gaps.slice(0, 20).map(gap => <button key={`${gap.startSec}-${gap.endSec}`} type="button" onClick={() => onSeek(gap.startSec)}>{decimal.format(gap.startSec)}–{decimal.format(gap.endSec)} s</button>)}
      {gaps.length > 20 && <small>Mais {gaps.length - 20} intervalos no resultado exportado.</small>}
    </div>}
  </>;
}

export function ForcedSwimSummary({ experiment, result, selectedAnimal, onAnimalChange, onSeek }: {
  experiment: ForcedSwimExperiment;
  result: LocalFstResult | FstResult | null;
  selectedAnimal: string;
  onAnimalChange: (id: string) => void;
  onSeek: (sec: number) => void;
}) {
  const subjects = result?.subjects ?? experiment.subjects;
  const animal = subjects.find(subject => subject.animalId === selectedAnimal) ?? subjects[0];
  const observations = useMemo(() => result && animal ? summarizeFstPresence(result.frames, animal.animalId) : null, [result, animal]);
  const counts = observations?.total ? observations : null;
  const colab = result?.schemaVersion === "fst-result-1" ? result : null;
  const quality = animal ? colab?.quality?.[animal.animalId] : undefined;
  const share = quality?.localizedShareOfPresence ?? (counts?.IN_TANK ? counts.localized / counts.IN_TANK : null);
  const cards: SummaryMetric[] = [
    { label: "Quadros com presença", value: counts ? number.format(counts.IN_TANK) : null,
      detail: counts && animal ? `${animal.subjectId} · Presença no cilindro` : "Presença visual no cilindro", icon: SquareCheck, tone: "distance" },
    { label: "Quadros com ausência", value: counts ? number.format(counts.NOT_IN_TANK) : null,
      detail: "Após a primeira presença no cilindro", icon: SquareDashed, tone: "speed" },
    { label: "Quadros incertos", value: counts ? number.format(counts.UNCERTAIN) : null,
      detail: "Presença visual indeterminada", icon: Timer, tone: "center-time" },
    { label: "Caixa visual com presença", value: share === null ? null : `${decimal.format(share * 100)}%`,
      detail: "Proporção dos quadros com presença", icon: ScanLine, tone: "entries" },
  ];
  return <ResultSummary metrics={cards} analysisInfo={<ExperimentRunSummary experiment={experiment}/>}>
    {result && animal && <SummaryDetailCard title={colab ? "Resultados por animal" : "Presença por cilindro"}
      description={colab ? "Cobertura e atividade visual da execução selecionada." : "Distribuição dos quadros observados por animal."}
      control={<SelectMenu label="Animal do resumo" value={animal.animalId} onChange={onAnimalChange}
        options={subjects.map(subject => ({ value: subject.animalId, label: `${subject.animalId} · ${subject.subjectId}` }))}/> }>
      <p className="details-chart-note">{counts?.analysisStartSec == null ? "Presença do animal ainda não confirmada no vídeo."
        : `Primeira presença confirmada aos ${decimal.format(counts.analysisStartSec)} s do vídeo.`}</p>
      {colab ? <ColabAnimalDetails result={colab} animalId={animal.animalId} onSeek={onSeek}/>
        : <PresenceResultRows subjects={result.subjects} frames={result.frames}/>}
    </SummaryDetailCard>}
  </ResultSummary>;
}

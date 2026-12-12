import { getAppLanguage, t } from "../../i18n";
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

const number = (value: number) => value.toLocaleString(getAppLanguage());
const decimal = (value: number) => value.toLocaleString(getAppLanguage(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const presenceColor = { IN_TANK: "#51d2b0", NOT_IN_TANK: "#888f98", UNCERTAIN: "#d6a74f" };
function meanObserved(frames: FstFrame[], field: "relativeMotion" | "silhouetteChange" | "centroidMotion") {
  return meanFstObserved(frames, field)?.toLocaleString(getAppLanguage(), {
    minimumFractionDigits: 3, maximumFractionDigits: 3,
  }) ?? t("Dados insuficientes");
}

function ColabAnimalDetails({ result, animalId, onSeek }: { result: FstResult; animalId: string; onSeek: (sec: number) => void }) {
  const frames = useMemo(() => result.frames.filter(frame => frame.animalId === animalId), [animalId, result.frames]);
  const quality = result.quality?.[animalId];
  const gaps = result.insufficientIntervals[animalId] ?? [];
  const binCount = Math.min(120, frames.length);
  const bins = Array.from({ length: binCount }, (_, index) => frames[Math.floor(index * frames.length / binCount)]);
  const details = [
    [t("Tempo de vídeo analisado"), formatDuration(result.video.frameCount / result.video.fps)],
    [t("Tempo com presença"), quality ? formatDuration(quality.presenceSec) : t("Não mensurável")],
    [t("Cobertura anatômica com presença"), quality ? `${decimal(quality.anatomicalCoverage * 100)}%` : t("Não mensurável")],
    [t("Tempo com dados insuficientes"), quality ? formatDuration(quality.insufficientDataSec) : t("Não mensurável")],
    [t("Movimento corporal relativo"), `${meanObserved(frames, "relativeMotion")} · diagonais da ROI/s`],
    [t("Alteração de silhueta"), t("{0} · fração/s", meanObserved(frames, "silhouetteChange"))],
    [t("Movimento do centro corporal"), `${meanObserved(frames, "centroidMotion")} · diagonais da ROI/s`],
  ];
  return <>
    <dl className="summary-meta-grid">{details.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {bins.length > 0 && <>
      <div className="fst-timeline-label">{t("Presença")}</div>
      <div className="fst-timeline" role="group" aria-label={t("Presença temporal de {0}", animalId)}>
        {bins.map(item => <button key={item.frame} type="button" title={`${decimal(item.timestampSec)} s · ${item.presence}`}
          style={{ background: presenceColor[item.presence] }} onClick={() => onSeek(item.timestampSec)}/>)}
      </div>
      <div className="fst-timeline-label">{t("Atividade visual")}</div>
      <div className="fst-timeline" role="group" aria-label={t("Atividade observada de {0}", animalId)}>
        {bins.map(item => {
          const inTank = item.presence === "IN_TANK";
          const motion = item.relativeMotion;
          return <button key={item.frame} type="button" onClick={() => onSeek(item.timestampSec)}
            title={`${decimal(item.timestampSec)} s · ${inTank ? motion === null ? t("rastreamento insuficiente") : t("movimento relativo {0}", motion.toFixed(3)) : item.presence}`}
            style={{ background: inTank ? motion === null ? "#87749b" : "#27b98f" : presenceColor[item.presence],
              opacity: inTank && motion !== null ? Math.min(1, .35 + motion * 4) : 1 }}/>;
        })}
      </div>
      <div className="fst-timeline-legend"><span>{t("● Presente")}</span><span>{t("● Ausente")}</span><span>{t("● Incerto")}</span><span className="tracking-gap">{t("● Rastreamento insuficiente")}</span></div>
      <p className="details-chart-note">{t("As faixas mostram presença e movimento visual. A classificação do comportamento é manual.")}</p>
    </>}
    {gaps.length > 0 && <div className="fst-insufficient-list"><h3>{t("Intervalos de rastreamento insuficiente")}</h3>
      {gaps.slice(0, 20).map(gap => <button key={`${gap.startSec}-${gap.endSec}`} type="button" onClick={() => onSeek(gap.startSec)}>{decimal(gap.startSec)}–{decimal(gap.endSec)} s</button>)}
      {gaps.length > 20 && <small>{t("Mais ")}{gaps.length - 20}{t(" intervalos no resultado exportado.")}</small>}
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
    { label: t("Quadros com presença"), value: counts ? number(counts.IN_TANK) : null,
      detail: counts && animal ? t("{0} · Presença no cilindro", animal.subjectId) : t("Presença visual no cilindro"), icon: SquareCheck, tone: "distance" },
    { label: t("Quadros com ausência"), value: counts ? number(counts.NOT_IN_TANK) : null,
      detail: t("Após a primeira presença no cilindro"), icon: SquareDashed, tone: "speed" },
    { label: t("Quadros incertos"), value: counts ? number(counts.UNCERTAIN) : null,
      detail: t("Presença visual indeterminada"), icon: Timer, tone: "center-time" },
    { label: t("Caixa visual com presença"), value: share === null ? null : `${decimal(share * 100)}%`,
      detail: t("Proporção dos quadros com presença"), icon: ScanLine, tone: "entries" },
  ];
  return <ResultSummary metrics={cards} analysisInfo={<ExperimentRunSummary experiment={experiment}/>}>
    {result && animal && <SummaryDetailCard title={colab ? t("Resultados por animal") : t("Presença por cilindro")}
      description={colab ? t("Cobertura e atividade visual da execução selecionada.") : t("Distribuição dos quadros observados por animal.")}
      control={<SelectMenu label={t("Animal do resumo")} value={animal.animalId} onChange={onAnimalChange}
        options={subjects.map(subject => ({ value: subject.animalId, label: `${subject.animalId} · ${subject.subjectId}` }))}/> }>
      <p className="details-chart-note">{counts?.analysisStartSec == null ? t("Presença do animal ainda não confirmada no vídeo.")
        : t("Primeira presença confirmada aos {0} s do vídeo.", decimal(counts.analysisStartSec))}</p>
      {colab ? <ColabAnimalDetails result={colab} animalId={animal.animalId} onSeek={onSeek}/>
        : <PresenceResultRows subjects={result.subjects} frames={result.frames}/>}
    </SummaryDetailCard>}
  </ResultSummary>;
}

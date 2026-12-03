import { Footprints, Gauge, Route, Timer } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/ui/Button";
import { SelectMenu } from "../../components/ui/SelectMenu";
import type { RamDerivedResult } from "../../lib/radial-maze/review";
import { ramRewardReviewData, type RamRewardAssessment } from "../../lib/radial-maze/rewards";
import { useAppStore } from "../../store/AppStore";
import type { ArmId, PoseSample, RadialMazeExperiment, RamRewardRemoval } from "../../types";
import { runLabel, useExperimentRuns } from "../results/experiment-runs";
import { ResultSummary, SummaryDetailCard, type SummaryMetric } from "../results/ResultSummary";
import { formatRamEventTime, ramRewardReviewStart, RamRewardTimeline } from "./RamRewardVideoReview";
import { RamScaleDialog } from "./RamScaleDialog";

export type RamSummaryRun = {
  jobId: string;
  videoSha256: string;
  result: RamDerivedResult | null;
  staleMask: boolean;
  trackingSamples?: readonly PoseSample[];
  rewardAssessment?: RamRewardAssessment;
  rewardPending?: boolean;
  rewardError?: string;
  notice?: string;
};

const decimal = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 4 });
const measure = (centimeters: number | null | undefined, unit: string) => centimeters == null ? null : `${decimal.format(centimeters / 100)} ${unit}`;
const pixels = (value: number | null | undefined, unit: string) => value == null ? null
  : `${value.toLocaleString("pt-BR", { maximumFractionDigits: 1 })} ${unit}`;

export function RadialMazeSummary({ experiment, run, onOpenRewards }: {
  experiment: RadialMazeExperiment;
  run: RamSummaryRun | null;
  onOpenRewards: (startSec: number, potId?: ArmId) => void;
}) {
  const { updateRadialMazeExperiment } = useAppStore();
  const [scaleDialogOpen, setScaleDialogOpen] = useState(false);
  const { runs, loading, error } = useExperimentRuns(experiment);
  const selection = experiment.trackingSelection;
  const selectedKey = selection ? `${selection.engine}:${selection.jobId}` : "";
  const result = run?.staleMask ? null : run?.result;
  const metrics = result?.metrics;
  const scale = result?.spatialScale;
  const estimatedScale = scale?.method === "wistar_body_reference" ? scale : null;
  const { removals, suggestions, moments } = ramRewardReviewData(experiment, run);
  const approaches = (result?.cupApproaches ?? []).filter(approach => !removals.some(event => event.potId === approach.potId)
    && !suggestions.some(suggestion => suggestion.potId === approach.potId));
  const canReview = Boolean(run && /^[a-f0-9]{64}$/i.test(run.videoSha256) && experiment.geometry.arms.some(arm => arm.baited));
  const cards: SummaryMetric[] = [
    { label: "Distância percorrida", value: scale ? measure(result?.distanceCm, "m") : pixels(result?.distancePx, "px"),
      detail: estimatedScale ? "Estimativa pela escala corporal do Wistar" : scale ? "Nos trechos com trajetória observada" : "Exibida em pixels até obter uma escala", icon: Route, tone: "distance" },
    { label: "Velocidade média", value: scale ? measure(result?.meanSpeedCmS, "m/s") : pixels(result?.meanSpeedPxS, "px/s"),
      detail: estimatedScale ? "Estimativa pela escala corporal do Wistar" : scale ? "Nos trechos com trajetória observada" : "Exibida em pixels por segundo até obter uma escala", icon: Gauge, tone: "speed" },
    { label: "Visitas aos braços", value: result?.observedVisits?.length,
      detail: "Entradas observadas com permanência no braço",
      icon: Footprints, tone: "entries" },
    { label: "Recompensas retiradas", value: removals.length || (run ? "Sem confirmação" : null),
      detail: suggestions.length ? `${suggestions.length} ${suggestions.length === 1 ? "sugestão automática" : "sugestões automáticas"} para revisar`
        : "Confirmações na revisão do vídeo", icon: Timer, tone: "center-time" },
  ];

  function openReview(startSec: number, potId?: ArmId) {
    if (canReview) onOpenRewards(startSec, potId);
  }

  function retract(event: RamRewardRemoval) {
    const retraction: RamRewardRemoval = { ...event, retracted: true, recordedAt: new Date().toISOString() };
    updateRadialMazeExperiment(experiment.id, current => ({ rewardRemovals: [...(current.rewardRemovals ?? []), retraction] }));
  }

  return <ResultSummary metrics={cards} analysisInfo={<SummaryDetailCard title="Retirada de recompensas"
    control={runs.length > 0 && <SelectMenu label="Execução do resumo" value={selectedKey} placeholder="Selecione uma execução"
      options={runs.map(item => ({ value: item.key, label: runLabel(item) }))} onChange={key => {
        const item = runs.find(candidate => candidate.key === key);
        if (item) updateRadialMazeExperiment(experiment.id, { trackingSelection: { engine: item.engine, jobId: item.jobId } });
      }}/> }>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">Carregando execuções…</p>}
    {!loading && !selection && <p>{runs.length ? "Selecione uma execução para consultar os resultados." : "Os resultados aparecem após uma análise concluída."}</p>}
    {run?.staleMask && <p role="status">A trajetória foi calculada com outra área do labirinto. Use uma execução com a área atual para medir o deslocamento e as visitas.</p>}
    {run?.notice && <p role="status">{run.notice}</p>}
    {run && !result && !run.staleMask && !run.notice && <p role="status">Carregando resultados da execução…</p>}
    {estimatedScale && <p>Escala estimada com {estimatedScale.referenceLengthCm.toLocaleString("pt-BR")} cm do focinho à base da cauda, em {estimatedScale.framesUsed.toLocaleString("pt-BR")} quadros com ambos os pontos observados.{estimatedScale.source && <> Referência de machos Wistar de 77 dias.</>}</p>}
    {result && <div className="ram-reward-actions">
      <Button type="button" size="sm" variant="secondary" onClick={() => setScaleDialogOpen(true)}>Configurar escala</Button>
    </div>}
    {scaleDialogOpen && <RamScaleDialog experiment={experiment} onClose={() => setScaleDialogOpen(false)}/>}
    {canReview && moments.length > 0 && <RamRewardTimeline duration={experiment.video.durationSec} moments={moments}
      onSelect={moment => openReview(ramRewardReviewStart(moment), moment.potId)}/>}
    {removals.length > 0 ? <table className="ram-reward-table">
      <caption className="sr-only">Retiradas confirmadas no vídeo</caption>
      <thead><tr><th scope="col">Pote</th><th scope="col">Momento no vídeo</th><th scope="col">Revisão</th></tr></thead>
      <tbody>{removals.map(event => <tr key={event.potId}>
        <th scope="row">Pote P{event.potId}</th><td>{formatRamEventTime(event.timestampSec)}</td>
        <td><div className="ram-reward-actions">
          <Button type="button" size="sm" variant="secondary" onClick={() => openReview(event.timestampSec, event.potId)}>Revisar P{event.potId}</Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => retract(event)}>Desfazer P{event.potId}</Button>
        </div></td>
      </tr>)}</tbody>
    </table> : run && <p>Nenhuma retirada foi confirmada no vídeo.</p>}
    {run?.rewardPending && <p role="status" className="details-chart-note">Observando os potes no vídeo da execução salva…</p>}
    {run?.rewardError && <p className="details-chart-note">{run.rewardError}</p>}
    {run && !run.staleMask && !run.rewardAssessment && !run.rewardPending && !run.rewardError && canReview
      && <p className="details-chart-note">A detecção visual dos potes será feita na próxima análise do vídeo.</p>}
    {run?.rewardAssessment?.status === "unavailable" && <p className="details-chart-note">A observação automática dos potes ficou indisponível nesta execução.</p>}
    {run?.rewardAssessment?.status === "completed" && !suggestions.length && !removals.length && <p className="details-chart-note">
      {run.rewardAssessment.assessedPotIds.length ? "Nenhuma mudança visual sustentada sugeriu retirada nos potes avaliados." : "Os potes ficaram sem evidência visual suficiente para sugerir uma retirada."}
    </p>}
    {suggestions.length > 0 && <table className="ram-reward-table">
      <caption>Retiradas sugeridas automaticamente</caption>
      <thead><tr><th scope="col">Pote</th><th scope="col">Intervalo da mudança visual</th><th scope="col">Revisão</th></tr></thead>
      <tbody>{suggestions.map(suggestion => <tr key={suggestion.potId}>
        <th scope="row">Pote P{suggestion.potId}</th>
        <td>{formatRamEventTime(suggestion.lastPresentSec)} – {formatRamEventTime(suggestion.firstAbsentSec)}</td>
        <td><Button type="button" size="sm" variant="secondary" disabled={!canReview}
          onClick={() => openReview(Math.max(0, suggestion.lastPresentSec - .5), suggestion.potId)}>Revisar sugestão P{suggestion.potId}</Button></td>
      </tr>)}</tbody>
    </table>}
    {canReview && <div className="ram-reward-actions"><Button type="button" variant="secondary" onClick={() => openReview(0)}>Revisar retirada no vídeo</Button></div>}
    {canReview && approaches.length > 0 && <details className="ram-reward-candidates">
      <summary>Aproximações aos potes para revisar ({approaches.length})</summary>
      <p>Os horários indicam aproximações observadas na trajetória.</p>
      <ul>{approaches.map(approach => <li key={`${approach.frameIndex}-${approach.potId}`}>
        <Button type="button" variant="secondary" size="sm" onClick={() => openReview(Math.max(0, approach.timestampSec - 1), approach.potId)}>
          Pote P{approach.potId} · {formatRamEventTime(approach.timestampSec)}
        </Button>
      </li>)}</ul>
    </details>}
  </SummaryDetailCard>}>
    {metrics && <SummaryDetailCard title="Escolhas no labirinto"
      description={metrics.definitive ? undefined : "Contagens parciais nos trechos observados."}>
      <dl className="summary-meta-grid">
        <div><dt>Braços diferentes observados</dt><dd>{result?.observedVisits ? new Set(result.observedVisits.map(visit => visit.armId)).size : "Indisponível"}</dd></div>
        <div><dt>Primeiras visitas a braços recompensados</dt><dd>{metrics.correct}</dd></div>
        <div><dt>Erros de memória de referência</dt><dd>{metrics.rme}</dd></div>
        <div><dt>Revisitas a braços recompensados</dt><dd>{metrics.wme}</dd></div>
        <div><dt>Revisitas a braços sem recompensa</dt><dd>{metrics.rwme}</dd></div>
        <div><dt>Latência da primeira escolha</dt><dd>{metrics.firstChoiceLatencySec == null ? "Indisponível" : formatRamEventTime(metrics.firstChoiceLatencySec)}</dd></div>
      </dl>
      {!!result?.observedVisits?.length && <p>Visitas por braço {experiment.geometry.arms.map(arm => `B${arm.id}: ${result.observedVisits!.filter(visit => visit.armId === arm.id).length}`).join(" · ")}</p>}
    </SummaryDetailCard>}
    {result && <p className="details-chart-note">{result.analysisStartSec == null ? "Presença do animal ainda não confirmada no vídeo."
      : `Primeira presença confirmada aos ${decimal.format(result.analysisStartSec)} s do vídeo. Trajetória mensurável em ${result.temporalQuality.observedCoveragePct.toLocaleString("pt-BR", { maximumFractionDigits: 1 })}% do intervalo analisado.`}</p>}
  </ResultSummary>;
}

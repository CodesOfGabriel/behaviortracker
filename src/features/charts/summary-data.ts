import type { Experiment, OftMetrics, OpenFieldExperiment, PoseSample, RadialMazeExperiment, TrackingSelection } from "../../types";
import { applyCorrections } from "../../lib/corrections";
import { calculateObservedFloorBoxMetrics, calculateOftMetrics } from "../../lib/metrics";
import { observedPresenceStart, originalPose, referencePoseSamples } from "../../lib/pose";
import { preferredReference, reviewEvents, selectTrackingReview } from "../../lib/tracking-reviews";
import { meanFstObserved, summarizeFstPresence, type FstResult } from "../../lib/fst";
import { correctedRamSamples, deriveRamResult } from "../../lib/radial-maze/review";
import { confirmedRamRewardRemovals } from "../../lib/radial-maze/rewards";
import { rearingEpisodeCounts } from "../../lib/behavior/metrics";
import { reviewedEvents } from "../../lib/behavior/events";
import { assertBehaviorSource, selectedBehaviorRun } from "../../lib/behavior/selection";
import { listAnnotations, listBehaviorJobs, listBehaviorReviews, loadBehaviorResult } from "../behavior/api";
import { loadColabJobs, loadColabResult } from "../colab/analysis";
import { isTauriRuntime } from "../colab/connection";
import { listLocalJobs, listRamReviewEvents, loadLocalFstResult, loadLocalResult, type LocalFstResult } from "../local/api";
import { parseRamResult, ramColabSourceSamples } from "../radial-maze/ram-colab-result";
import { experimentRuns, type ExperimentRun } from "../results/experiment-runs";
import { parseFstResult } from "../results/fst-result";
import { loadOpenFieldSamples } from "../results/open-field-result";

export type Protocol = NonNullable<Experiment["testType"]>;
export type Metric = { id: string; label: string; unit: string; value: number | null };
export type SummaryRow = { subject: string; animalId?: string; metrics: Metric[] };
export type ChartVideo = {
  experimentId: string; title: string; filename: string; group: string;
  selection?: TrackingSelection; rows: SummaryRow[]; issue?: string;
};

// Also applied to saved chart analyses, which can contain older diagnostic metrics.
export const chartIndicatorIds: Record<Protocol, ReadonlySet<string>> = {
  open_field: new Set([
    "oft.estimated.distance", "oft.estimated.speed", "oft.estimated.center", "oft.estimated.entries",
    "oft.reviewed.distance", "oft.reviewed.speed", "oft.reviewed.center", "oft.reviewed.entries",
    "oft.rearing_reviewed",
  ]),
  forced_swim: new Set([
    "fst.present", "fst.absent", "fst.present_time", "fst.body_motion", "fst.silhouette", "fst.center_motion",
  ]),
  radial_arm_maze: new Set([
    "ram.calibrated.distance", "ram.calibrated.speed", "ram.wistar.distance", "ram.wistar.speed",
    "ram.pixels.distance", "ram.pixels.speed", "ram.visits", "ram.rewards", "ram.arms",
    "ram.correct", "ram.rme", "ram.wme", "ram.rwme", "ram.latency",
  ]),
};

const metric = (id: string, label: string, unit: string, value: number | null | undefined): Metric => ({
  id, label, unit, value: typeof value === "number" && Number.isFinite(value) ? value : null,
});

export function selectedProtocol(experiments: readonly Experiment[]): Protocol | null {
  const first = experiments[0];
  if (!first) return null;
  const protocol = first.testType ?? "open_field";
  return experiments.every(experiment => (experiment.testType ?? "open_field") === protocol) ? protocol : null;
}

export function fstSummaryRows(result: LocalFstResult | FstResult): SummaryRow[] {
  return result.subjects.map(({ animalId, subjectId }) => {
    const counts = summarizeFstPresence(result.frames, animalId);
    const hasSession = counts.total > 0;
    const colab = result.schemaVersion === "fst-result-1" ? result : null;
    const quality = colab?.quality?.[animalId];
    const frames = colab?.frames.filter(frame => frame.animalId === animalId) ?? [];
    return { subject: subjectId, animalId, metrics: [
      metric("fst.present", "Quadros com presença", "quadros", hasSession ? counts.IN_TANK : null),
      metric("fst.absent", "Quadros com ausência", "quadros", hasSession ? counts.NOT_IN_TANK : null),
      metric("fst.present_time", "Tempo com presença", "s", hasSession ? quality?.presenceSec : null),
      metric("fst.body_motion", "Movimento corporal relativo", "diagonais da ROI/s", meanFstObserved(frames, "relativeMotion")),
      metric("fst.silhouette", "Alteração de silhueta", "fração/s", meanFstObserved(frames, "silhouetteChange")),
      metric("fst.center_motion", "Movimento do centro corporal", "diagonais da ROI/s", meanFstObserved(frames, "centroidMotion")),
    ] };
  });
}

function oftMetrics(metrics: OftMetrics, estimated: boolean) {
  const id = estimated ? "oft.estimated" : "oft.reviewed";
  const scope = estimated ? "estimativa pela caixa" : "referência revisada";
  const measurable = metrics.validDurationSec > 0;
  return [
    metric(`${id}.distance`, `Distância · ${scope}`, "cm", metrics.distanceCm),
    metric(`${id}.speed`, `Velocidade média · ${scope}`, "cm/s", metrics.meanSpeedCmS),
    metric(`${id}.center`, `Tempo no centro · ${scope}`, "s", measurable ? metrics.centerTimeSec : null),
    metric(`${id}.entries`, `Entradas no centro · ${scope}`, "entradas", measurable ? metrics.centerEntries : null),
  ];
}

export function openFieldSummaryRow(experiment: OpenFieldExperiment, samples: PoseSample[]): SummaryRow {
  const raw = samples.map(originalPose);
  const corrected = applyCorrections(samples, reviewEvents(experiment));
  const keypoint = experiment.referencePoint && raw.some(sample => sample.keypoint === experiment.referencePoint)
    ? experiment.referencePoint : preferredReference(raw);
  const reviewed = calculateOftMetrics(referencePoseSamples(corrected, keypoint), experiment.arena,
    { analysisStartSec: observedPresenceStart(corrected) });
  const boxes = calculateObservedFloorBoxMetrics(corrected, experiment.arena, experiment.video.width, experiment.video.height);
  return { subject: experiment.subjectId, metrics: [
    ...(boxes.boxFrames ? oftMetrics(boxes.metrics, true) : []),
    ...oftMetrics(reviewed, false),
  ] };
}

async function rearingMetrics(experiment: OpenFieldExperiment) {
  const selection = experiment.trackingSelection;
  const digest = experiment.video.sha256;
  if (selection?.engine !== "opencv" || !digest || !isTauriRuntime()) return [];
  const jobId = selection.jobId;
  const [annotations, events] = await Promise.allSettled([
    listAnnotations(jobId),
    (async () => {
      const jobs = await listBehaviorJobs(experiment.id, jobId);
      const id = selectedBehaviorRun(jobs, digest, experiment.behaviorSelections?.[jobId]);
      if (!jobs.some(job => job.jobId === id && job.state === "succeeded")) return null;
      const [result, reviews] = await Promise.all([loadBehaviorResult(id), listBehaviorReviews(id)]);
      assertBehaviorSource(result, experiment.id, jobId, digest);
      return reviewedEvents(result.events, reviews);
    })(),
  ]);
  const annotationsValue = annotations.status === "fulfilled" ? annotations.value : null;
  const eventsValue = events.status === "fulfilled" ? events.value : null;
  const counts = rearingEpisodeCounts((annotationsValue ?? []).filter(entry => entry.experimentId === experiment.id
    && entry.trackingJobId === jobId && entry.videoSha256 === digest), [], eventsValue ?? []);
  return [metric("oft.rearing_reviewed", "Episódios de rearing revisados", "episódios", annotationsValue || eventsValue ? counts.confirmed : null)];
}

async function ramSummaryRow(experiment: RadialMazeExperiment, selection: TrackingSelection, run?: ExperimentRun): Promise<SummaryRow> {
  let samples: PoseSample[];
  let digest = experiment.video.sha256 ?? "";
  if (selection.engine === "opencv") {
    if (!run?.local) throw new Error("Histórico da execução local indisponível.");
    if (run.local.config.walkableMaskVersion !== experiment.geometry.walkableMaskVersion) throw new Error("A execução usa outra área do labirinto.");
    const [raw, events] = await Promise.all([loadLocalResult(selection.jobId), listRamReviewEvents(selection.jobId)]);
    samples = correctedRamSamples(raw, events);
    digest = run.local.videoSha256;
  } else {
    const result = parseRamResult(await loadColabResult(selection.jobId));
    if (result.jobId !== selection.jobId || (digest && result.video.originalSha256 !== digest)) throw new Error("A execução pertence a outro vídeo.");
    if (result.geometry.walkableMaskVersion !== experiment.geometry.walkableMaskVersion) throw new Error("A execução usa outra área do labirinto.");
    const mapped = ramColabSourceSamples(result, experiment);
    if (!mapped) throw new Error("Não foi possível alinhar a trajetória ao vídeo original.");
    samples = mapped;
    digest = result.video.originalSha256;
  }
  const result = deriveRamResult(samples, experiment);
  const scale = result.spatialScale;
  const scope = scale?.method === "wistar_body_reference" ? "wistar" : scale ? "calibrated" : "pixels";
  const estimate = scope === "wistar" ? " · escala corporal estimada" : "";
  const count = confirmedRamRewardRemovals(experiment, digest).length;
  const choices = result.metrics;
  const visits = result.observedVisits;
  const metres = (value: number | null) => value === null ? null : value / 100;
  return { subject: experiment.subjectId, metrics: [
    metric(`ram.${scope}.distance`, `Distância percorrida${estimate}`, scale ? "m" : "px", scale ? metres(result.distanceCm) : result.distancePx),
    metric(`ram.${scope}.speed`, `Velocidade média${estimate}`, scale ? "m/s" : "px/s", scale ? metres(result.meanSpeedCmS) : result.meanSpeedPxS),
    metric("ram.visits", "Visitas aos braços", "visitas", visits?.length),
    metric("ram.rewards", "Recompensas retiradas e confirmadas", "retiradas", count || null),
    metric("ram.arms", "Braços diferentes observados", "braços", visits ? new Set(visits.map(visit => visit.armId)).size : null),
    metric("ram.correct", "Primeiras visitas a braços recompensados", "visitas", choices?.correct),
    metric("ram.rme", "Erros de memória de referência", "erros", choices?.rme),
    metric("ram.wme", "Revisitas a braços recompensados", "revisitas", choices?.wme),
    metric("ram.rwme", "Revisitas a braços sem recompensa", "revisitas", choices?.rwme),
    metric("ram.latency", "Latência da primeira escolha", "s", choices?.firstChoiceLatencySec),
  ] };
}

export async function loadSummaryVideo(experiment: Experiment, trackingData?: PoseSample[]): Promise<ChartVideo> {
  const video: ChartVideo = { experimentId: experiment.id, title: experiment.title, filename: experiment.video.filename,
    group: experiment.group?.trim() || "Sem grupo", selection: experiment.trackingSelection, rows: [] };
  try {
    const desktop = isTauriRuntime();
    const selected = experiment.trackingSelection;
    let runs: ExperimentRun[] = [];
    if (desktop) {
      const [local, colab] = await Promise.allSettled([listLocalJobs(experiment.id, false), loadColabJobs(experiment.id)]);
      runs = experimentRuns(experiment, local.status === "fulfilled" ? local.value : [], colab.status === "fulfilled" ? colab.value : []);
    }
    const run = selected ? runs.find(item => item.engine === selected.engine && item.jobId === selected.jobId) : runs[0];
    const selection = selected ?? (run && { jobId: run.jobId, engine: run.engine });
    video.selection = selection;
    if (run?.local && experiment.video.sha256 && run.local.videoSha256 !== experiment.video.sha256) throw new Error("A execução pertence a outro vídeo.");
    if (experiment.testType === "forced_swim" && selection) {
      const result = selection.engine === "opencv" ? await loadLocalFstResult(selection.jobId)
        : parseFstResult(await loadColabResult(selection.jobId));
      const digest = result.schemaVersion === "fst-result-1" ? result.video.originalSha256 : result.video.sha256;
      if (result.runId !== selection.jobId || (experiment.video.sha256 && experiment.video.sha256 !== digest)) throw new Error("A execução pertence a outro vídeo.");
      video.rows = fstSummaryRows(result);
    } else if (experiment.testType === "radial_arm_maze" && selection) {
      video.rows = [await ramSummaryRow(experiment, selection, run)];
    } else if (experiment.testType !== "forced_swim" && experiment.testType !== "radial_arm_maze") {
      const samples = selection ? await loadOpenFieldSamples(experiment.id, selection, experiment.video) : trackingData;
      if (samples?.length) {
        const scoped = selection && !selected ? { ...experiment, ...selectTrackingReview(experiment, selection, samples) } : experiment;
        const row = openFieldSummaryRow(scoped, samples);
        row.metrics.push(...await rearingMetrics(scoped));
        video.rows = [row];
      }
    }
    if (!video.rows.some(row => row.metrics.some(item => item.value !== null))) video.issue = "Resumo sem indicadores mensuráveis.";
  } catch (error) {
    video.issue = error instanceof Error ? error.message : String(error);
  }
  return video;
}

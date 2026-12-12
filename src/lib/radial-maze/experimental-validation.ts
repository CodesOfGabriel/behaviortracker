import type { ArmId } from "../../types";
import type { RamOccupancySpan, RamPassage } from "./experimental-events";
import { ARM_IDS } from "./geometry";

type EventKind = RamPassage["kind"];
type Counts = { correct: number; wme: number; rme: number; rwme: number };
type TimedPassage = Pick<RamPassage, "kind" | "armId" | "timestampSec">;

export interface RamBehaviorReference {
  events: TimedPassage[];
  scoredKinds: EventKind[];
  occupancySec: Record<string, number>;
  counts?: Counts;
  memoryCountsScorable?: boolean;
  occupancy?: RamOccupancySpan[];
  visitSequence?: ArmId[];
}

const ZONES = ["CENTER", ...ARM_IDS.map(id => `ARM_${id}` as const), "UNKNOWN"] as const;

function compareZones(prediction: RamOccupancySpan[], reference: RamOccupancySpan[]) {
  for (const series of [prediction, reference]) {
    if (series.some(({ startSec, endSec, zone }, i) => !ZONES.includes(zone) || !Number.isFinite(startSec)
      || !Number.isFinite(endSec) || startSec < 0 || endSec <= startSec || i > 0 && startSec < series[i - 1].endSec)) {
      throw new Error("Invalid RAM occupancy timeline.");
    }
  }
  let i = 0, j = 0;
  const overlap = Object.fromEntries(ZONES.map(a => [a, Object.fromEntries(ZONES.map(b => [b, 0]))]));
  while (i < prediction.length && j < reference.length) {
    const actual = prediction[i], expected = reference[j];
    const duration = Math.min(actual.endSec, expected.endSec) - Math.max(actual.startSec, expected.startSec);
    if (duration > 0 && expected.zone !== "UNKNOWN") overlap[expected.zone][actual.zone] += duration;
    if (actual.endSec <= expected.endSec) i++;
    else j++;
  }
  let scoredSec = 0;
  for (const zone of ZONES) {
    if (zone === "UNKNOWN") continue;
    const total = reference.filter(span => span.zone === zone).reduce((sum, span) => sum + span.endSec - span.startSec, 0);
    const covered = ZONES.reduce((sum, predicted) => sum + overlap[zone][predicted], 0);
    overlap[zone].UNKNOWN += Math.max(0, total - covered);
    scoredSec += total;
  }
  const matching = ZONES.reduce((sum, zone) => sum + overlap[zone][zone], 0);
  const chance = ZONES.reduce((sum, zone) => sum + ZONES.reduce((s, other) => s + overlap[zone][other], 0)
    * ZONES.reduce((s, other) => s + overlap[other][zone], 0), 0);
  return { scoredSec, correctSec: matching, accuracy: scoredSec ? matching / scoredSec : null,
    cohenKappa: scoredSec && chance < scoredSec ** 2 ? (matching * scoredSec - chance) / (scoredSec ** 2 - chance) : null, confusionSec: overlap };
}

function sequenceDistance(actual: ArmId[], expected: ArmId[]) {
  let previous = Array.from({ length: expected.length + 1 }, (_, index) => index);
  for (const [i, arm] of actual.entries()) {
    const row = [i + 1];
    expected.forEach((referenceArm, j) => row.push(Math.min(row[j] + 1, previous[j + 1] + 1, previous[j] + Number(arm !== referenceArm))));
    previous = row;
  }
  return previous[expected.length];
}

/** Compare whole-recording outputs with an independent observer using one-to-one, within-arm event matching. */
export function compareRamBehavior(prediction: {
  eventLog: TimedPassage[];
  occupancySec: Partial<Record<string, number>>;
  occupancy?: RamOccupancySpan[];
  visits: Partial<Counts> & { definitive: boolean; choices?: { armId: ArmId; status: string }[] };
}, reference: RamBehaviorReference, toleranceSec: number) {
  const kinds: EventKind[] = ["investigation", "entry", "exit"];
  const countKeys = ["correct", "wme", "rme", "rwme"] as const;
  const expectedCounts = reference.memoryCountsScorable !== false ? reference.counts : undefined;
  if (!Number.isFinite(toleranceSec) || toleranceSec < 0 || !reference.scoredKinds.length
      || new Set(reference.scoredKinds).size !== reference.scoredKinds.length || reference.scoredKinds.some(kind => !kinds.includes(kind))
      || Object.entries(reference.occupancySec).some(([zone, seconds]) => !ZONES.some(item => item === zone) || !Number.isFinite(seconds) || seconds < 0)
      || reference.memoryCountsScorable === true && !expectedCounts
      || expectedCounts && countKeys.some(key => !Number.isInteger(expectedCounts[key]) || expectedCounts[key] < 0)
      || reference.visitSequence?.some(arm => !ARM_IDS.includes(arm))) throw new Error("Invalid RAM reference or time tolerance.");
  if ([...reference.events, ...prediction.eventLog].some(row => !Number.isFinite(row.timestampSec) || row.timestampSec < 0
    || !ARM_IDS.includes(row.armId) || !kinds.includes(row.kind))) throw new Error("Invalid RAM event timestamp or arm.");
  const select = (rows: TimedPassage[], kind: EventKind, armId: ArmId) => rows.filter(row => row.kind === kind && row.armId === armId)
    .map(row => row.timestampSec).sort((a, b) => a - b);
  const byEvent = Object.fromEntries(reference.scoredKinds.map(kind => {
    const errors = [];
    let predicted = 0;
    let annotated = 0;
    for (const armId of ARM_IDS) {
      const actual = select(prediction.eventLog, kind, armId);
      const expected = select(reference.events, kind, armId);
      predicted += actual.length;
      annotated += expected.length;
      let i = 0, j = 0;
      while (i < actual.length && j < expected.length) {
        const error = actual[i] - expected[j];
        if (error < -toleranceSec - 1e-9) i++;
        else if (error > toleranceSec + 1e-9) j++;
        else { errors.push(error); i++; j++; }
      }
    }
    return [kind, { annotated, predicted, matched: errors.length, falsePositive: predicted - errors.length, missed: annotated - errors.length,
      precision: predicted ? errors.length / predicted : null, recall: annotated ? errors.length / annotated : null,
      meanAbsoluteErrorSec: errors.length ? errors.reduce((sum, value) => sum + Math.abs(value), 0) / errors.length : null }];
  }));
  const occupancyErrorSec = Object.fromEntries(Object.entries(reference.occupancySec).map(([zone, seconds]) => [zone, (prediction.occupancySec[zone] ?? 0) - seconds]));
  const visitError = expectedCounts && countKeys.every(key => Number.isInteger(prediction.visits[key]))
    ? Object.fromEntries(countKeys.map(key => [key, prediction.visits[key]! - expectedCounts[key]])) : null;
  const observed = prediction.visits.choices?.filter(choice => choice.status === "confirmed").map(choice => choice.armId);
  const sequence = reference.memoryCountsScorable !== false && reference.visitSequence && observed
    ? { editDistance: sequenceDistance(observed, reference.visitSequence), annotated: reference.visitSequence, predicted: observed } : null;
  return { byEvent, occupancyErrorSec, unobservedOccupancySec: prediction.occupancySec.UNKNOWN ?? 0,
    zones: reference.occupancy ? compareZones(prediction.occupancy ?? [], reference.occupancy) : null,
    visitError, visitCountsDefinitive: prediction.visits.definitive, sequence };
}

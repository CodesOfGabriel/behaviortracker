import type { BehaviorAnnotation, BehaviorEvent } from "./types";
import { activeAnnotations, activePeaks } from "./validation";

export function reviewedSummary(events: BehaviorEvent[]) {
  const confirmed = events.filter(e => (e.reviewStatus === "confirmed" || e.reviewStatus === "corrected") && e.behavior.startsWith("REARING_"));
  return {count: confirmed.length, durationSec: confirmed.reduce((sum,e) => sum+e.durationSec,0),
    pending: events.filter(e => e.reviewStatus === "pending").length, rejected: events.filter(e => e.reviewStatus === "rejected").length};
}

export function manualRearingSummary(annotations: BehaviorAnnotation[]) {
  const intervals = activeAnnotations(annotations).filter(entry => entry.label?.startsWith("REARING_"));
  const peaks = activePeaks(annotations).filter(peak => peak.label?.startsWith("REARING_") &&
    !intervals.some(interval => interval.startSec! <= peak.timestampSec! && peak.timestampSec! < interval.endSec!));
  const confirmed = [...intervals, ...peaks];
  return {
    count: confirmed.length,
    supported: confirmed.filter(entry => entry.label === "REARING_SUPPORTED").length,
    unsupported: confirmed.filter(entry => entry.label === "REARING_UNSUPPORTED").length,
    withoutDuration: peaks.length,
    durationSec: intervals.length ? intervals.reduce((sum, interval) => sum + interval.endSec! - interval.startSec!, 0) : null,
  };
}

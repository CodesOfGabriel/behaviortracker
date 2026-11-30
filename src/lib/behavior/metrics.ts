import type { BehaviorAnnotation, BehaviorEvent } from "./types";
import { activeAnnotations, activePeaks, proposalReviews } from "./validation";

export function reviewedSummary(events: BehaviorEvent[]) {
  const confirmed = events.filter(e => (e.reviewStatus === "confirmed" || e.reviewStatus === "corrected") && e.behavior.startsWith("REARING_"));
  return {count: confirmed.length, durationSec: confirmed.reduce((sum,e) => sum+e.durationSec,0),
    pending: events.filter(e => e.reviewStatus === "pending").length, rejected: events.filter(e => e.reviewStatus === "rejected").length};
}

function manualEpisodes(annotations: BehaviorAnnotation[]) {
  const intervals = activeAnnotations(annotations).filter(entry => entry.label?.startsWith("REARING_"));
  const peaks = activePeaks(annotations).filter(peak => peak.label?.startsWith("REARING_") &&
    !intervals.some(interval => interval.startSec! <= peak.timestampSec! && peak.timestampSec! < interval.endSec!));
  return { intervals, peaks };
}

export function manualRearingSummary(annotations: BehaviorAnnotation[]) {
  const { intervals, peaks } = manualEpisodes(annotations);
  const confirmed = [...intervals, ...peaks];
  return {
    count: confirmed.length,
    supported: confirmed.filter(entry => entry.label === "REARING_SUPPORTED").length,
    unsupported: confirmed.filter(entry => entry.label === "REARING_UNSUPPORTED").length,
    withoutDuration: peaks.length,
    durationSec: intervals.length ? intervals.reduce((sum, interval) => sum + interval.endSec! - interval.startSec!, 0) : null,
  };
}

export function rearingEpisodeCounts(
  annotations: BehaviorAnnotation[],
  candidates: readonly { frameIndex: number; timestampSec: number }[],
  classified: BehaviorEvent[],
) {
  const { intervals, peaks } = manualEpisodes(annotations);
  const decisions = proposalReviews(annotations);
  const proposals = [...new Map(candidates.map(candidate => [candidate.frameIndex, candidate])).values()];
  const pending = proposals.filter(proposal => !decisions[proposal.frameIndex]);
  const inEpisode = (time: number, event: BehaviorEvent) => time >= event.startSec && time < event.endSec;
  const independent = classified.filter(event => event.behavior.startsWith("REARING_") &&
    !intervals.some(interval => event.startSec < interval.endSec! && event.endSec > interval.startSec!) &&
    !peaks.some(peak => inEpisode(peak.timestampSec!, event)));
  const reviewed = reviewedSummary(independent);
  const confirmedIntervals = independent.filter(event => event.reviewStatus === "confirmed" || event.reviewStatus === "corrected");
  return {
    confirmed: intervals.length + peaks.length + reviewed.count,
    pending: pending.filter(proposal => !confirmedIntervals.some(event => inEpisode(proposal.timestampSec, event))).length +
      independent.filter(event => event.reviewStatus === "pending" &&
        !pending.some(proposal => inEpisode(proposal.timestampSec, event))).length,
    rejected: Object.values(decisions).filter(decision => decision.decision === "reject").length +
      classified.filter(event => event.reviewStatus === "rejected" ||
        (event.reviewStatus !== "pending" && event.behavior === "NON_REARING")).length,
  };
}

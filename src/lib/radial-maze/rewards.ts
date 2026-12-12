import { t } from "../../i18n";
import type { ArmId, RadialMazeExperiment } from "../../types";
import type { RamChoice, RamFrame } from "./events";
import { pointInAnalyzableCup, spatialRegion } from "./geometry";

export type RewardState = "reward_present" | "reward_absent" | "occluded" | "uncertain";
export interface RewardObservation {
  frameIndex: number; timestampSec: number; armId: ArmId;
  state: RewardState; confidence: number; modelVersion: string;
}

export function rewardWindows(choices: RamChoice[], contextSec = 2) {
  if (!Number.isFinite(contextSec) || contextSec < 0 || contextSec > 30) throw new Error(t("Contexto de recompensa inválido"));
  return choices.map(c=>({ armId:c.armId, startSec:Math.max(0,c.timestampSec-contextSec), endSec:c.timestampSec+contextSec, choiceStatus:c.status }));
}

export function reviewRewardEvidence(choices: RamChoice[], observations: RewardObservation[], contextSec = 2) {
  for (const o of observations) {
    if (!Number.isInteger(o.frameIndex) || o.frameIndex < 0 || !Number.isFinite(o.timestampSec) || o.timestampSec < 0
      || ![1,2,3,4,5,6,7,8].includes(o.armId) || !["reward_present","reward_absent","occluded","uncertain"].includes(o.state)
      || !Number.isFinite(o.confidence) || o.confidence < 0 || o.confidence > 1 || !o.modelVersion) throw new Error(t("Observação de recompensa inválida"));
  }
  return rewardWindows(choices,contextSec).map((w,i)=>{
    const selected=observations.filter(o=>o.armId===w.armId && o.timestampSec>=w.startSec && o.timestampSec<=w.endSec);
    const before=selected.filter(o=>o.timestampSec<choices[i].timestampSec && o.confidence>=.8 && o.state==="reward_present");
    const after=selected.filter(o=>o.timestampSec>choices[i].timestampSec && o.confidence>=.8 && o.state==="reward_absent");
    return {...w, observations:selected, stateChangeCandidate:before.length>=2 && after.length>=2,
      removalStatus:"PENDING" as const, reason:selected.length ? t("Classificações auxiliares exigem revisão humana; aproximação não comprova retirada") : t("Sem evidência do classificador")};
  });
}

export type RamCupApproach = { potId: ArmId; timestampSec: number; frameIndex: number };
export type RamRewardSuggestion = {
  potId: ArmId; frameIndex: number; lastPresentSec: number; firstAbsentSec: number; supportedUntilSec: number;
};
export type RamRewardMoment = { potId: ArmId; startSec: number; endSec: number; confirmed: boolean };
export type RamRewardAssessment = {
  method: "ram-cup-appearance-1"; geometryRevision: number; status: "completed" | "unavailable";
  assessedPotIds: ArmId[]; suggestions: RamRewardSuggestion[];
};

export function ramRewardSuggestions(assessment: RamRewardAssessment | undefined, experiment: RadialMazeExperiment) {
  if (assessment?.method !== "ram-cup-appearance-1" || assessment.status !== "completed" || !Array.isArray(assessment.suggestions)) return [];
  const prior = assessment.geometryRevision === experiment.geometry.revision ? experiment.geometry
    : experiment.geometryHistory?.find(geometry => geometry.revision === assessment.geometryRevision);
  if (!prior) return [];
  return assessment.suggestions.filter(suggestion => {
    const oldPot = prior.arms.find(arm => arm.id === suggestion.potId && arm.baited);
    const currentPot = experiment.geometry.arms.find(arm => arm.id === suggestion.potId && arm.baited);
    return oldPot && currentPot && JSON.stringify(oldPot.cupPolygonPx) === JSON.stringify(currentPot.cupPolygonPx)
      && [suggestion.lastPresentSec, suggestion.firstAbsentSec, suggestion.supportedUntilSec].every(Number.isFinite)
      && suggestion.lastPresentSec >= 0 && suggestion.firstAbsentSec > suggestion.lastPresentSec
      && suggestion.supportedUntilSec >= suggestion.firstAbsentSec && suggestion.firstAbsentSec < experiment.video.durationSec;
  }).sort((a, b) => a.firstAbsentSec - b.firstAbsentSec);
}

/** Cue points for video review. An observed approach is not a removal event. */
export function ramCupApproaches(frames: RamFrame[], geometry: RadialMazeExperiment["geometry"], useArmRegions: boolean) {
  const baited = geometry.arms.filter(arm => arm.baited).map(arm => arm.id);
  const approaches: RamCupApproach[] = [];
  let previousPot: ArmId | undefined;
  let previousFrame: RamFrame | undefined;
  for (const frame of frames) {
    const point = Number.isFinite(frame.timestampSec) && frame.timestampSec >= 0 ? frame.center : null;
    const region = useArmRegions && point ? spatialRegion(point, geometry) : null;
    const pots = point ? baited.filter(potId => region === `DISTAL_${potId}` || pointInAnalyzableCup(point, geometry, potId)) : [];
    const potId = pots.length === 1 ? pots[0] : undefined;
    const contiguous = previousFrame && frame.frameIndex === previousFrame.frameIndex + 1
      && frame.timestampSec > previousFrame.timestampSec && frame.timestampSec - previousFrame.timestampSec <= .25;
    if (potId && (potId !== previousPot || !contiguous)) approaches.push({ potId, timestampSec: frame.timestampSec, frameIndex: frame.frameIndex });
    previousPot = potId;
    previousFrame = frame;
  }
  return approaches;
}

export function confirmedRamRewardRemovals(experiment: RadialMazeExperiment, videoSha256: string) {
  const revisions = new Map((experiment.geometryHistory ?? []).map(geometry => [geometry.revision, geometry]));
  revisions.set(experiment.geometry.revision, experiment.geometry);
  const currentPots = new Map(experiment.geometry.arms.filter(arm => arm.baited)
    .map(arm => [arm.id, JSON.stringify(arm.cupPolygonPx)]));
  const latest = new Map<ArmId, NonNullable<RadialMazeExperiment["rewardRemovals"]>[number]>();
  for (const event of experiment.rewardRemovals ?? []) {
    if (event.source !== "manual_video_review" || event.videoSha256 !== videoSha256 || !currentPots.has(event.potId)
      || !Number.isFinite(event.timestampSec) || event.timestampSec < 0 || event.timestampSec >= experiment.video.durationSec) continue;
    const markedPot = revisions.get(event.geometryRevision)?.arms.find(arm => arm.id === event.potId);
    if (!markedPot?.baited || JSON.stringify(markedPot.cupPolygonPx) !== currentPots.get(event.potId)) continue;
    if (event.retracted) latest.delete(event.potId);
    else latest.set(event.potId, event);
  }
  return [...latest.values()].sort((a, b) => a.timestampSec - b.timestampSec || a.potId - b.potId);
}

export function ramRewardReviewData(experiment: RadialMazeExperiment, run?: { videoSha256: string; rewardAssessment?: RamRewardAssessment } | null) {
  const removals = run ? confirmedRamRewardRemovals(experiment, run.videoSha256) : [];
  const suggestions = ramRewardSuggestions(run?.rewardAssessment, experiment).filter(suggestion => !removals.some(event => event.potId === suggestion.potId));
  const moments: RamRewardMoment[] = [
    ...removals.map(event => ({ potId: event.potId, startSec: event.timestampSec, endSec: event.timestampSec, confirmed: true })),
    ...suggestions.map(event => ({ potId: event.potId, startSec: event.lastPresentSec, endSec: event.firstAbsentSec, confirmed: false })),
  ];
  return { removals, suggestions, moments: moments.sort((a, b) => a.endSec - b.endSec) };
}

import { describe, expect, it } from "vitest";
import { correctedRamSamples, ramFrames, deriveRamResult } from "./review";
import { validateRamEventGeometry } from "./geometry";
import { confirmedRamRewardRemovals } from "./rewards";
import type { CorrectionEvent, PoseSample, RadialArm, RadialMazeExperiment, RamRewardRemoval } from "../../types";

const samples: PoseSample[] = [0,1,2].map(frameIndex=>({frameIndex,timestampSec:frameIndex*.04,keypoint:"box_center",xPx:100+frameIndex,yPx:100,source:"segmented",status:"valid",likelihood:0}));
const edit = (frameIndex: number): CorrectionEvent => ({id:`edit-${frameIndex}`,type:"SET_BOX",frameIndex,timestampSec:frameIndex*.04,keypoint:"box_center",afterBox:{x:90,y:90,width:20,height:20},source:"manual",createdAt:"2026-01-01"});
const experiment: RadialMazeExperiment = { id:"experiment",schemaVersion:"1.0",analysisMethodVersion:"ram-1.0",analysisEngine:"wistar_ram_hybrid_v1",modelBundleId:"wistar_df_v2",title:"Session",subjectId:"subject",testType:"radial_arm_maze",status:"draft",createdAt:"2026-01-01",updatedAt:"2026-01-01",corrections:[], geometry:{revision:1,walkablePolygonPx:[{x:0,y:0},{x:320,y:0},{x:320,y:240},{x:0,y:240}],centerPolygonPx:[],arms:[],referenceFrameSec:0,walkableMaskVersion:"mask"},video:{filename:"session.mov",sizeBytes:1,width:320,height:240,durationSec:1,fps:25,timingSource:"ffprobe"},visitPolicy:{minimumArmDwellSec:.1,minimumCenterDwellSec:.1,minimumDistalDwellSec:.1,unknownGapToleranceSec:0,choiceCriterion:"arm_entry"} };
const pot: RadialArm = { id: 1, baited: true, polygonPx: [], entryGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }],
  distalGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }], cupPolygonPx: [{ x: 90, y: 90 }, { x: 120, y: 90 }, { x: 120, y: 120 }, { x: 90, y: 120 }] };

describe("RAM review and temporal evidence",()=>{
  it("keeps raw samples immutable and never interpolates between manual boxes",()=>{
    const result=correctedRamSamples(samples,[edit(0),edit(2)]);
    expect(result[1]).toBe(samples[1]);
    expect(result[0].source).toBe("manual");
    expect(result[0].bodyBbox).toEqual(edit(0).afterBox);
    expect(samples[0].bbox).toBeUndefined();
    const undo:CorrectionEvent={...edit(0),id:"undo",type:"REVERT_EVENT",targetEventId:"edit-0"};
    expect(correctedRamSamples(samples,[edit(0),undo])[0].source).toBe("segmented");
  });
  it("excludes predictions and uncertain detections from metric evidence",()=>{
    const frames=ramFrames([{...samples[0],source:"predicted"},{...samples[1],status:"low_confidence"},samples[2]]);
    expect(frames.map(f=>f.center!==null)).toEqual([false,false,true]);
  });
  it("excludes a manual correction outside the spatial mask",()=>{
    const outside = [{...samples[0],xPx:500,source:"manual" as const},{...samples[1],xPx:501,source:"manual" as const}];
    expect(ramFrames(outside,experiment.geometry).every(f=>f.center===null)).toBe(true);
    expect(deriveRamResult(outside,{...experiment,spatialCalibration:{pixelsPerCm:10,method:"planar_uniform"}}).distanceCm).toBeNull();
  });
  it("does not publish events from mask-only geometry or bridge missing frames",()=>{
    expect(validateRamEventGeometry(experiment.geometry,320,240)).not.toBeNull();
    const result=deriveRamResult([samples[0],samples[2]],experiment);
    expect(result.metrics).toBeNull();
    expect(result.temporalQuality.observedSec).toBe(0);
    expect(result.distanceCm).toBeNull();
    expect(result.rewardRemoval).toBe("NOT_CONFIRMED");
  });
  it("retains coverage, distance and speed when arm references are unavailable", () => {
    const result = deriveRamResult(samples, { ...experiment, spatialCalibration: { pixelsPerCm: 10, method: "planar_uniform" } });
    expect(result.metrics).toBeNull();
    expect(result.temporalQuality.observedCoveragePct).toBe(100);
    expect(result.distanceCm).toBeCloseTo(0.2);
    expect(result.meanSpeedCmS).toBeCloseTo(2.5);
    const stationary = samples.map(sample => ({ ...sample, xPx: samples[0].xPx }));
    expect(deriveRamResult(stationary, { ...experiment, spatialCalibration: { pixelsPerCm: 10, method: "planar_uniform" } }).distanceCm).toBe(0);
  });
  it("starts the session at the first observed animal and retains interruptions after entry", () => {
    const result = deriveRamResult([
      { ...samples[0], status: "missing", xPx: null, yPx: null },
      { ...samples[1], trackingAccepted: false },
      samples[2],
      { ...samples[2], frameIndex: 3, timestampSec: .12, xPx: 105 },
      { ...samples[2], frameIndex: 4, timestampSec: .16, status: "missing" },
    ], experiment);
    expect(result.analysisStartSec).toBe(.08);
    expect(result.distancePx).toBe(3);
    expect(result.temporalQuality.observedSec).toBeCloseTo(.04);
    expect(result.temporalQuality.unknownSec).toBeCloseTo(.04);
  });
  it("converts observed motion using Wistar anatomical lengths when a measured scale is absent", () => {
    const reliable = Array.from({ length: 10 }, (_, frameIndex) => ({ ...samples[0], frameIndex,
      timestampSec: frameIndex * .04, xPx: 100 + frameIndex, ramBodyLengthPx: 190.9 }));
    const result = deriveRamResult(reliable, experiment);
    expect(result.spatialScale).toMatchObject({ method: "wistar_body_reference", pixelsPerCm: 10, framesUsed: 10 });
    expect(result.distanceCm).toBeCloseTo(.9);
    expect(result.meanSpeedCmS).toBeCloseTo(2.5);
    const partial = deriveRamResult(reliable.slice(0, 3), experiment);
    expect(partial.distanceCm).toBeNull();
    expect(partial.distancePx).toBe(2);
    expect(partial.meanSpeedPxS).toBeCloseTo(25);
  });
  it("groups observed cup approaches for review across consecutive frames", () => {
    const marked = { ...experiment, geometry: { ...experiment.geometry, arms: [pot] } };
    expect(deriveRamResult(samples, marked).cupApproaches).toEqual([{ potId: 1, frameIndex: 0, timestampSec: 0 }]);
    const result = deriveRamResult([samples[0], { ...samples[1], source: "predicted" }, samples[2]], marked);
    expect(result.cupApproaches.map(event => event.frameIndex)).toEqual([0, 2]);
    expect(result.rewardRemoval).toBe("NOT_CONFIRMED");
  });
  it("keeps the latest confirmed removal only for the matching video and pot marking", () => {
    const oldGeometry = { ...experiment.geometry, arms: [pot] };
    const event: RamRewardRemoval = { potId: 1, timestampSec: .4, source: "manual_video_review", videoSha256: "a".repeat(64),
      runId: "local", geometryRevision: 1, recordedAt: "2026-01-01T00:00:00Z" };
    const correction = { ...event, timestampSec: .44, geometryRevision: 2 };
    const updated = { ...experiment, geometry: { ...oldGeometry, revision: 2 }, geometryHistory: [oldGeometry], rewardRemovals: [event, correction] };
    expect(confirmedRamRewardRemovals(updated, event.videoSha256)).toEqual([correction]);
    expect(confirmedRamRewardRemovals(updated, "b".repeat(64))).toEqual([]);
    expect(confirmedRamRewardRemovals({ ...updated, rewardRemovals: [event, correction, { ...correction, retracted: true }] }, event.videoSha256)).toEqual([]);
    const moved = { ...updated, geometry: { ...updated.geometry, revision: 3, arms: [{ ...pot, cupPolygonPx: pot.cupPolygonPx.map(point => ({ ...point, x: point.x + 3 })) }] },
      geometryHistory: [oldGeometry, updated.geometry] };
    expect(confirmedRamRewardRemovals(moved, event.videoSha256)).toEqual([]);
  });
});

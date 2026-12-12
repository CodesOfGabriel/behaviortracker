import { expect, it } from "vitest";
import type { PoseSample, WistarLabObservation } from "../types";
import { prepareResnetPreview } from "./resnet-preview";

function row(index: number, x: number | null, time = index * .04): PoseSample {
  const sample: PoseSample = {
    frameIndex: index, timestampSec: time, source: "segmented", status: "valid", trackingAccepted: true,
    keypoint: "box_center", xPx: 30, yPx: 20, likelihood: .9,
    localQuality: { tracking: "observed", geometry: "floor", identity: "consistent", reasons: [] },
    arenaToVideo: [1, 0, 10, 0, 1, -5],
  };
  sample.wistarLab = {
    frameIndex: index, timestampSec: time, modelId: "oft_resnet50_d",
    landmarks: {
      nose: x == null ? { state: "unknown", point: null, raw: { x: 12, y: 20 }, score: .59, reason: "below_threshold" }
        : { state: "observed", point: { x, y: 20 }, score: .9 },
      head_midpoint: { state: "observed", point: { x: 30, y: 20 } },
      neck: { state: "observed", point: { x: 40, y: 20 } },
    },
  } as WistarLabObservation;
  return sample;
}

it("bridges a single confidence dropout in source pixels at its real timestamp without mutating the pose", () => {
  const samples = [row(0, 10), row(1, null, .03), row(2, 18, .08)];
  const preview = prepareResnetPreview(samples);
  expect(preview.get(1)?.nose).toEqual({ point: { x: 23, y: 15 }, state: "interpolated" });
  expect(preview.get(2)?.nose?.point.x).toBe(28);
  expect(samples[1].wistarLab?.landmarks.nose.point).toBeNull();
});

it("lightly filters small motion but follows a turn and resets on tracking loss or identity change", () => {
  const samples = [row(0, 10), row(1, 12), row(2, 30), row(3, 32), row(4, 33), row(5, 34), row(6, 35)];
  samples[3].reason = "occluded";
  samples[5].localQuality!.identity = "seeded";
  const preview = prepareResnetPreview(samples);
  expect(preview.get(1)?.nose?.point.x).toBeGreaterThan(21);
  expect(preview.get(1)?.nose?.point.x).toBeLessThan(22);
  expect(preview.get(2)?.nose?.point.x).toBe(40);
  expect(preview.get(3)?.nose).toBeUndefined();
  expect(preview.get(4)?.nose?.point.x).toBe(43);
  expect(preview.get(5)?.nose?.point.x).toBe(44);
});

it("does not bridge longer gaps, large jumps, or an uncertain body", () => {
  const samples = [row(0, 10), row(1, null), row(2, null), row(3, 8), row(4, null), row(5, 35), row(6, null), row(7, 36)];
  samples[6].trackingAccepted = false;
  const preview = prepareResnetPreview(samples);
  for (const index of [1, 2, 4, 6]) expect(preview.get(index)?.nose).toBeUndefined();
});

it("marks a single isolated high-confidence spike as interpolated when both adjacent points agree", () => {
  const samples = [row(0, 10), row(1, 51, .035), row(2, 14, .08)];
  const preview = prepareResnetPreview(samples);
  expect(preview.get(1)?.nose).toEqual({ point: { x: 21.75, y: 15 }, state: "interpolated" });
  expect(samples[1].wistarLab?.landmarks.nose).toMatchObject({ point: { x: 51, y: 20 }, score: .9 });
});

it("leaves a crop-edge spike between rejected frames blank and preserves a coordinated turn", () => {
  const clipped = [row(0, 10), row(1, null), row(2, 51), row(3, null), row(4, null), row(5, 14)];
  clipped[2].wistarLab!.anatomicalSearchBox = { x: 0, y: 19, width: 60, height: 60 };
  const preview = prepareResnetPreview(clipped);
  for (const index of [1, 2, 3, 4]) expect(preview.get(index)?.nose).toBeUndefined();
  const turning = [row(0, 10), row(1, 51), row(2, 14)];
  turning[1].wistarLab!.landmarks.head_midpoint!.point = { x: 67, y: 20 };
  turning[1].wistarLab!.landmarks.neck!.point = { x: 77, y: 20 };
  expect(prepareResnetPreview(turning).get(1)?.nose).toEqual({ point: { x: 61, y: 15 }, state: "observed" });
});

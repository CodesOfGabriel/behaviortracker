import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PoseSample, WistarLabObservation } from "../../types";
import { resnetBodyOverlay, WistarLabOverlay } from "./WistarLabOverlay";

const landmarks = Object.fromEntries(
  [["head_midpoint", 30], ["mid_back", 50], ["tail_base", 70]].map(([name, x]) =>
    [name, { point: { x, y: 45 }, state: "observed", score: .9 }]),
) as WistarLabObservation["landmarks"];
const unknown = { point: null, raw: null, state: "unknown", score: null, reason: "no_body_crop" } as const;
const missingLandmarks = { nose: unknown, head_midpoint: unknown, neck: unknown, mid_back: unknown, tail_base: unknown };
const pose: WistarLabObservation = {
  schemaVersion: "wistar-lab-anatomy-1", frameIndex: 0, timestampSec: 0, modelId: "oft_resnet50_d",
  modelVersion: "test", modelSha256: "a".repeat(64), region: "center", trackingBox: null, experimental: true,
  anatomicalSearchBox: { x: 5, y: 5, width: 90, height: 90 }, landmarks, skeleton: null,
  orientation: { level: 1, state: "observed", angleDeg: 0, uncertainty: "unknown", source: "test" },
};
const contour = [{ x: 10, y: 20 }, { x: 90, y: 25 }, { x: 85, y: 64 }, { x: 17, y: 70 }];
const sample: PoseSample = {
  frameIndex: 0, timestampSec: 0, keypoint: "box_center", xPx: 50, yPx: 50, likelihood: .9,
  status: "valid", source: "segmented", trackingAccepted: true, wistarLab: pose,
  bbox: { x: 10, y: 20, width: 80, height: 50 }, contour,
};

describe("ResNet-50 D body overlay", () => {
  it("keeps the observed full-body contour and rejects fragments or uncertain geometry", () => {
    expect(resnetBodyOverlay(sample).contour).toEqual(contour);
    expect(resnetBodyOverlay({ ...sample, wistarLab: { ...pose, landmarks: missingLandmarks } }).contour).toEqual(contour);
    expect(resnetBodyOverlay({ ...sample, bbox: { x: 20, y: 35, width: 20, height: 20 } }).contourReason).toContain("desacordo");
    expect(resnetBodyOverlay({ ...sample, status: "low_confidence", trackingAccepted: false }).contourReason).toContain("rejeitada");
    expect(resnetBodyOverlay({ ...sample, contour: undefined }).contourReason).toBe("Máscara não produzida");
  });

  it("marks a tracked wall outline as uncertain and leaves rejected frames blank", () => {
    const wall: PoseSample = { ...sample, status: "low_confidence", wistarLab: { ...pose, landmarks: missingLandmarks },
      localQuality: { tracking: "observed", geometry: "boundary", identity: "consistent", reasons: [] } };
    expect(resnetBodyOverlay(wall)).toMatchObject({ contour, uncertain: true });
    expect(resnetBodyOverlay({ ...wall, trackingAccepted: false }).contour).toBeUndefined();
    expect(resnetBodyOverlay({ ...wall, reason: "researcher_intervention" }).contour).toBeUndefined();
  });

  it("renders the pose crop only when its diagnostic layer is enabled", () => {
    const layers = { box: true, contour: true, landmarks: true, skeleton: true, direction: true,
      region: true, scores: false, raw: false, poseCrop: false };
    const render = (poseCrop: boolean) => renderToStaticMarkup(
      <svg><WistarLabOverlay pose={pose} layers={{ ...layers, poseCrop }} width={100} contour={contour} /></svg>,
    );
    expect(render(false)).toContain('aria-label="Contorno corporal"');
    expect(render(false)).not.toContain("Recorte de pose");
    expect(render(true)).toContain('aria-label="Recorte de pose (diagnóstico)"');
  });
});

import { describe, expect, it } from "vitest";
import type { ArmId, RadialMazeGeometry, RamVisitPolicy } from "../../types";
import { crossesGate, inferRamEventGeometry, newGeometryRevision, pointInAnalyzableCup, validateRadialArea, validateRadialCup, validateRadialCups, validateRadialGates, validateRadialGeometry, validateRadialRewards, validateRamEventGeometry, spatialRegion, walkableMaskVersion } from "./geometry";
import { detectRamChoices, type RamFrame } from "./events";
import { evaluateRamPassages } from "./experimental-events";
import { compareRamBehavior } from "./experimental-validation";
import { calculateRamMetrics } from "./metrics";
import { migrateExperiment } from "../../store/AppStore";
import type { RadialMazeExperiment } from "../../types";

const square = (x: number, y: number, size: number) => [
  { x, y }, { x: x + size, y }, { x: x + size, y: y + size }, { x, y: y + size },
];
const geometry: RadialMazeGeometry = { revision: 1, referenceFrameSec: 0, walkableMaskVersion: "test",
  centerPolygonPx: square(400, 400, 100),
  arms: Array.from({ length: 8 }, (_, index) => {
    const id = (index + 1) as ArmId;
    const x = 40 + index * 110;
    return { id, polygonPx: square(x, 100, 80), cupPolygonPx: square(x + 25, 125, 20),
      entryGatePx: [{ x: x + 5, y: 165 }, { x: x + 75, y: 165 }] as [{ x: number; y: number }, { x: number; y: number }],
      distalGatePx: [{ x: x + 5, y: 150 }, { x: x + 75, y: 150 }] as [{ x: number; y: number }, { x: number; y: number }],
      baited: [1, 3, 5, 7].includes(id) };
  }) };
const policy: RamVisitPolicy = { minimumArmDwellSec: 0.1, minimumCenterDwellSec: 0.1,
  minimumDistalDwellSec: 0.1, unknownGapToleranceSec: 0, choiceCriterion: "arm_entry" };
const frame = (frameIndex: number, timestampSec: number, x: number | null, y = 450): RamFrame => ({ frameIndex, timestampSec,
  center: x === null ? null : { x, y }, identity: x === null ? "uncertain" : "confirmed", source: x === null ? "missing" : "manual" });

it("distinguishes nose investigation, body entry, and posterior-confirmed passage on the same RAM track", () => {
  const center = { x: 440, y: 450 };
  const near = { x: 75, y: 173 };
  const inside = { x: 75, y: 145 };
  const sequence = [[center, center, center], [center, near, center], [near, inside, center], [inside, inside, near],
    [inside, inside, inside], [inside, inside, inside], [near, near, inside], [center, center, near], [center, center, center]];
  const frames = sequence.map(([body, nose, tailBase], index) => ({ ...frame(index, index / 8, body.x, body.y), nose, tailBase }));
  const shared = { ...policy, maxFrameGapSec: .25 };
  const body = evaluateRamPassages(frames, geometry, { ...shared, entryCriterion: "body_center", exitCriterion: "body_center" }, 1.125);
  const posterior = evaluateRamPassages(frames, geometry, { ...shared, entryCriterion: "body_and_posterior", exitCriterion: "body_and_posterior" }, 1.125);
  expect(body.eventLog.map(event => [event.kind, event.frameIndex])).toEqual([["investigation", 2], ["entry", 3], ["exit", 7]]);
  expect(posterior.eventLog.map(event => [event.kind, event.frameIndex])).toEqual([["investigation", 2], ["entry", 4], ["exit", 8]]);
  expect(posterior.visits).toMatchObject({ confirmedChoices: 1, correct: 1 });
  expect(posterior.occupancySec).toEqual({ CENTER: .5, ARM_1: .625 });
  const scored = compareRamBehavior(posterior, {
    events: [{ kind: "entry", armId: 1, timestampSec: .48 }, { kind: "entry", armId: 1, timestampSec: .51 },
      { kind: "exit", armId: 2, timestampSec: 1 }], scoredKinds: ["entry", "exit"],
    occupancySec: { CENTER: .5, ARM_1: .6 }, counts: { correct: 1, rme: 0, wme: 0, rwme: 0 }, visitSequence: [1, 3],
    occupancy: [{ zone: "CENTER", startSec: 0, endSec: .25 }, { zone: "ARM_2", startSec: .25, endSec: .375 },
      { zone: "ARM_1", startSec: .375, endSec: .875 }, { zone: "UNKNOWN", startSec: .875, endSec: 1.125 }],
  }, .05);
  expect(scored.byEvent.entry).toMatchObject({ matched: 1, precision: 1, recall: .5 });
  expect(scored.byEvent.exit).toMatchObject({ matched: 0, falsePositive: 1, missed: 1 });
  expect(scored.occupancyErrorSec.ARM_1).toBeCloseTo(.025);
  expect(scored.zones).toMatchObject({ scoredSec: .875, correctSec: .75 });
  expect(scored.sequence).toEqual({ editDistance: 1, annotated: [1, 3], predicted: [1] });
  const gap = evaluateRamPassages(frames.filter(({ frameIndex }) => frameIndex !== 3), geometry,
    { ...shared, entryCriterion: "body_and_posterior", exitCriterion: "body_and_posterior" }, 1.125);
  expect(gap.eventLog.map(({ kind }) => kind)).toEqual(["investigation"]);
  expect(gap.occupancySec.UNKNOWN).toBe(.25);
  expect(gap.historyUncertain).toBe(true);
  const recovered = evaluateRamPassages([frame(0, 0, null), ...frames.map(raw => ({
    ...raw, frameIndex: raw.frameIndex + 1, timestampSec: raw.timestampSec + .125,
  }))], geometry, { ...shared, entryCriterion: "body_and_posterior", exitCriterion: "body_and_posterior" }, 1.25);
  expect(recovered.eventLog.map(({ kind }) => kind)).toEqual(["investigation", "entry", "exit"]);
  expect(recovered.visits).toMatchObject({ definitive: false, confirmedChoices: 0, pendingChoices: 1 });
});

describe("RAM isolado por protocolo", () => {
  it("exige oito braços, potes internos, linhas válidas e quatro recompensas", () => {
    expect(validateRadialGeometry(geometry, 1000, 1000)).toBeNull();
    expect(validateRadialGeometry({ ...geometry, arms: geometry.arms.slice(1) }, 1000, 1000)).toMatch(/exatamente/);
    expect(validateRadialGeometry({ ...geometry, arms: geometry.arms.map(a => ({ ...a, baited: false })) }, 1000, 1000)).toMatch(/quatro/);
    expect(validateRadialGeometry({ ...geometry, arms: geometry.arms.map(a => a.id === 1 ? { ...a, cupPolygonPx: square(900, 900, 20) } : a) }, 1000, 1000)).toMatch(/P1/);
    expect(validateRadialGeometry({ ...geometry, arms: geometry.arms.map(a => a.id === 2 ? { ...geometry.arms[0], id: 2, baited: false } : a) }, 1000, 1000)).toMatch(/sobrepõem/);
    expect(spatialRegion({ x: 445, y: 445 }, geometry)).toBe("CENTER");
    expect(spatialRegion({ x: 70, y: 135 }, geometry)).toBe("DISTAL_1");
    expect(crossesGate({ x: 10, y: 10 }, { x: 30, y: 10 }, [{ x: 20, y: 0 }, { x: 20, y: 20 }])).toBe(true);
    expect(crossesGate({ x: 10, y: 30 }, { x: 30, y: 30 }, [{ x: 20, y: 0 }, { x: 20, y: 20 }])).toBe(false);
  });

  it("valida a área antes de exigir potes, recompensas e linhas", () => {
    const onlyArea = { ...geometry, arms: geometry.arms.map(arm => ({ ...arm, cupPolygonPx: [],
      entryGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }] as [typeof arm.entryGatePx[0], typeof arm.entryGatePx[1]],
      distalGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }] as [typeof arm.distalGatePx[0], typeof arm.distalGatePx[1]], baited: false })) };
    expect(validateRadialArea(onlyArea, 1000, 1000)).toBeNull();
    expect(validateRadialCups(onlyArea, 1000, 1000)).toMatch(/P1/);
    const withCups = { ...onlyArea, arms: onlyArea.arms.map((arm, index) => ({ ...arm, cupPolygonPx: geometry.arms[index].cupPolygonPx })) };
    expect(validateRadialCups(withCups, 1000, 1000)).toBeNull();
    expect(validateRadialRewards(withCups)).toMatch(/quatro/);
    expect(validateRadialGates({ ...withCups, arms: withCups.arms.map((arm, index) => ({ ...arm, baited: geometry.arms[index].baited })) })).toMatch(/B1/);
  });

  it("salva uma área única sem inferir braços ou eventos", async () => {
    const singleArea: RadialMazeGeometry = { ...geometry, walkablePolygonPx: square(20, 80, 900), centerPolygonPx: [],
      arms: geometry.arms.map(arm => ({ ...arm, polygonPx: [], entryGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }],
        distalGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }] })) };
    expect(validateRadialGeometry(singleArea, 1000, 1000)).toBeNull();
    expect(inferRamEventGeometry(singleArea, 1000, 1000)).toBeNull();
    expect(spatialRegion({ x: 75, y: 135 }, singleArea)).toBe("UNKNOWN");
    expect(() => detectRamChoices([frame(0, 0, 450), frame(1, 0.2, 75, 135)], singleArea, policy)).toThrow(/exigem limites/);
    expect(await walkableMaskVersion(singleArea)).toMatch(/^ram-walkable-polygon-1:[0-9a-f]{64}$/);
    expect(validateRadialGeometry({ ...singleArea, arms: singleArea.arms.map(arm => arm.id === 1
      ? { ...arm, cupPolygonPx: square(950, 900, 20) } : arm) }, 1000, 1000)).toMatch(/P1/);
    expect(validateRadialCup(singleArea, 1, 1000, 1000)).toBeNull();
    const cupOutsideArea = { ...singleArea, arms: singleArea.arms.map(arm => arm.id === 8
      ? { ...arm, cupPolygonPx: square(950, 900, 20) } : arm) };
    expect(validateRadialCup(cupOutsideArea, 8, 1000, 1000)).toMatch(/P8/);
    const partlyOutsideArea = { ...singleArea, arms: singleArea.arms.map(arm => arm.id === 8
      ? { ...arm, cupPolygonPx: square(910, 900, 20) } : arm) };
    expect(validateRadialCup(partlyOutsideArea, 8, 1000, 1000)).toBeNull();
    expect(validateRadialGeometry(partlyOutsideArea, 1000, 1000)).toBeNull();
    expect(pointInAnalyzableCup({ x: 915, y: 910 }, partlyOutsideArea, 8)).toBe(true);
    expect(pointInAnalyzableCup({ x: 925, y: 910 }, partlyOutsideArea, 8)).toBe(false);
    const touchesBorderOnly = { ...singleArea, arms: singleArea.arms.map(arm => arm.id === 8
      ? { ...arm, cupPolygonPx: square(920, 900, 20) } : arm) };
    expect(validateRadialCup(touchesBorderOnly, 8, 1000, 1000)).toMatch(/P8/);
  });

  it.each([false, true])("infere os oito braços pelos potes em ordem de contorno invertida=%s", async reverse => {
    // Distorted radial maze. The IDs are deliberately unrelated to angular order.
    const pixel = (x: number, y: number) => ({ x: Math.round(450 + x + 0.23 * y), y: Math.round(380 + 0.67 * y) });
    const angles = Array.from({ length: 8 }, (_, i) => i * Math.PI / 4);
    const contour = angles.flatMap(angle => [
      pixel(90 * Math.cos(angle - Math.PI / 8), 90 * Math.sin(angle - Math.PI / 8)),
      pixel(310 * Math.cos(angle) + 30 * Math.sin(angle), 310 * Math.sin(angle) - 30 * Math.cos(angle)),
      pixel(310 * Math.cos(angle) - 30 * Math.sin(angle), 310 * Math.sin(angle) + 30 * Math.cos(angle)),
    ]);
    const pots = angles.map(angle => pixel(280 * Math.cos(angle), 280 * Math.sin(angle)));
    const input = { ...geometry, centerPolygonPx: [], walkablePolygonPx: reverse ? contour.reverse() : contour,
      arms: geometry.arms.map((arm, i) => {
        const pot = pots[(i * 3) % 8];
        return { ...arm, polygonPx: [], cupPolygonPx: square(pot.x - 6, pot.y - 6, 12) };
      }),
    };
    const inferred = inferRamEventGeometry(input, 1000, 800);
    expect(inferred).not.toBeNull();
    if (!inferred) return;
    expect(inferred.eventGeometrySource).toBe("contour_cups_v1");
    expect(inferred.eventGeometryConfirmed).toBe(false);
    expect(validateRamEventGeometry(inferred, 1000, 800)).toBeNull();
    expect(await walkableMaskVersion(inferred)).toBe(await walkableMaskVersion(input));
    expect(spatialRegion(pixel(0, 0), inferred)).toBe("CENTER");
    expect(inferred.arms.map((arm, i) => spatialRegion(pots[(i * 3) % 8], inferred))).toEqual(geometry.arms.map(arm => `DISTAL_${arm.id}`));
    const center = pixel(0, 0), armStart = pixel(110, 0), pot = pots[0];
    expect(detectRamChoices([frame(0, 0, center.x, center.y), frame(1, 0.2, center.x, center.y),
      frame(2, 0.3, armStart.x, armStart.y), frame(3, 0.5, pot.x, pot.y)], inferred, policy))
      .toEqual([expect.objectContaining({ armId: 1, status: "confirmed" })]);
  });

  it("classifica escolhas conforme recompensa sem somar RWME duas vezes", () => {
    const armIds: ArmId[] = [1, 2, 1, 3, 2, 5, 7];
    const choices = armIds.map((armId, i) => ({ armId, frameIndex: i, timestampSec: i + 1, distalReached: true, status: "confirmed" as const }));
    const result = calculateRamMetrics(choices, [1, 3, 5, 7]);
    expect(result.choices.map(c => c.classification)).toEqual(["CORRECT", "RME", "WME", "CORRECT", "RWME", "CORRECT", "CORRECT"]);
    expect([result.correct, result.rme, result.wme, result.rwme]).toEqual([4, 1, 1, 1]);
    expect(result.definitive).toBe(true);
  });

  it("retém incerteza de uma entrada que atravessa lacuna de identidade", () => {
    const observations = [frame(0, 0, 450), frame(1, 0.2, 450), frame(2, 0.3, null),
      frame(3, 0.4, 75, 130), frame(4, 0.6, 75, 130)];
    const choices = detectRamChoices(observations, geometry, policy);
    expect(choices).toHaveLength(1);
    expect(choices[0].status).toBe("pending");
    const metrics = calculateRamMetrics(choices, [1, 3, 5, 7]);
    expect(metrics.definitive).toBe(false);
    expect(metrics.correct).toBe(0);
    expect(metrics.firstChoiceLatencySec).toBeNull();
  });

  it("confirma visita somente após centro, cruzamento da linha e permanência", () => {
    const nearby = { ...geometry, arms: geometry.arms.map(arm => arm.id === 1 ? { ...arm,
      polygonPx: square(500, 420, 100), cupPolygonPx: square(570, 445, 20),
      entryGatePx: [{ x: 520, y: 425 }, { x: 520, y: 515 }] as [{ x: number; y: number }, { x: number; y: number }],
      distalGatePx: [{ x: 560, y: 425 }, { x: 560, y: 515 }] as [{ x: number; y: number }, { x: number; y: number }],
    } : arm) };
    const frames = [frame(0, 0, 450), frame(1, 0.2, 450), frame(2, 0.3, 510), frame(3, 0.5, 540)];
    const choices = detectRamChoices(frames, nearby, policy);
    expect(choices).toHaveLength(1);
    expect(choices[0].status).toBe("confirmed");
    expect(choices[0].timestampSec).toBe(0.3);
  });

  it("mantém escolhas posteriores pendentes quando a lacuna pode esconder visitas", () => {
    const nearby = { ...geometry, arms: geometry.arms.map(arm => arm.id === 1 ? { ...arm,
      polygonPx: square(500, 420, 100), cupPolygonPx: square(570, 445, 20),
      entryGatePx: [{ x: 520, y: 425 }, { x: 520, y: 515 }] as [typeof arm.entryGatePx[0], typeof arm.entryGatePx[1]],
      distalGatePx: [{ x: 560, y: 425 }, { x: 560, y: 515 }] as [typeof arm.distalGatePx[0], typeof arm.distalGatePx[1]],
    } : arm) };
    const frames = [frame(0,0,450),frame(1,.1,null),frame(2,.2,450),frame(3,.4,450),frame(4,.5,510),frame(5,.7,540)];
    const result=detectRamChoices(frames,nearby,policy);
    expect(result).toHaveLength(1);
    expect(result[0].status).toBe("pending");
    expect(result[0].entryObserved).toBe(true);
    expect(calculateRamMetrics(result,[1,3,5,7]).correct).toBe(0);
  });

  it("não trata uma escolha posterior no mesmo braço incerto como revisita confirmada", () => {
    const choices = [
      { armId: 1 as ArmId, frameIndex: 10, timestampSec: 1, distalReached: false, status: "pending" as const },
      { armId: 1 as ArmId, frameIndex: 20, timestampSec: 2, distalReached: true, status: "confirmed" as const },
    ];
    const metrics = calculateRamMetrics(choices, [1, 3, 5, 7]);
    expect(metrics.choices.map(c => c.classification)).toEqual(["PENDING", "PENDING"]);
    expect(metrics.confirmedChoices).toBe(0);
  });

  it("carrega o contrato RAM sem migrá-lo como Campo Aberto", () => {
    const experiment: RadialMazeExperiment = { id: "ram", schemaVersion: "1.0", analysisMethodVersion: "ram-1.0",
      analysisEngine: "wistar_ram_hybrid_v1", modelBundleId: "wistar_df_v2", testType: "radial_arm_maze", status: "draft",
      title: "RAM", subjectId: "R1", createdAt: "now", updatedAt: "now", video: { filename: "sample.mov", sizeBytes: 1,
        width: 1000, height: 1000, durationSec: 10, fps: null, timingSource: "browser-estimate" },
      geometry, visitPolicy: policy, corrections: [] };
    const loaded = migrateExperiment(experiment);
    expect(loaded.testType).toBe("radial_arm_maze");
    if (loaded.testType === "radial_arm_maze") {
      expect(loaded.geometry).toEqual(geometry);
      expect(loaded.analysisMethodVersion).toBe("ram-1.0");
      expect("arena" in loaded).toBe(false);
      const revision = newGeometryRevision(loaded, { ...loaded.geometry, centerPolygonPx: square(410, 410, 90) });
      expect(revision.geometry.revision).toBe(2);
      expect(revision.geometryHistory).toEqual([loaded.geometry]);
      expect(revision.status).toBe("draft");
    }
  });
});

import { t } from "../../i18n";
import type { ArmId, Point, RadialMazeGeometry, RamVisitPolicy } from "../../types";
import { requireRamEventCalibration, type RamChoice, type RamFrame } from "./events";
import { crossesGate, spatialRegion } from "./geometry";
import { calculateRamMetrics } from "./metrics";

export type PassageCriterion = "body_center" | "body_and_posterior";

export interface RamPassagePolicy extends RamVisitPolicy {
  entryCriterion: PassageCriterion;
  exitCriterion: PassageCriterion;
  maxFrameGapSec: number;
}

export interface RamPerceptionFrame extends RamFrame {
  nose?: Point | null;
  tailBase?: Point | null;
}

export interface RamPassage {
  kind: "investigation" | "entry" | "exit";
  armId: ArmId;
  timestampSec: number;
  frameIndex: number;
}

type SpatialRegion = ReturnType<typeof spatialRegion>;
export type OccupancyRegion = "CENTER" | `ARM_${ArmId}` | "UNKNOWN";
export interface RamOccupancySpan {
  zone: OccupancyRegion;
  startSec: number;
  endSec: number;
}
type PositionedFrame = RamPerceptionFrame & { region: SpatialRegion };
type Gate = { armId: ArmId; line: [Point, Point]; beyond: (point: Point) => boolean };
type ActiveVisit = { armId: ArmId; start: PositionedFrame; uncertain: boolean; historyUncertain: boolean; exitsCrossed: Set<TrackedPoint>;
  distalSince: number | null; distalReached: boolean };
type TrackedPoint = "center" | "tailBase";

function armOf(region: SpatialRegion): ArmId | null {
  return region === "UNKNOWN" || region === "CENTER" ? null : Number(region.split("_")[1]) as ArmId;
}

function hasCrossed(from: Point | null | undefined, to: Point | null | undefined, gate: Gate, inward: boolean) {
  return !!from && !!to && gate.beyond(from) !== inward && gate.beyond(to) === inward && crossesGate(from, to, gate.line);
}

function tracked(criterion: PassageCriterion): TrackedPoint[] {
  return criterion === "body_and_posterior" ? ["center", "tailBase"] : ["center"];
}

function confirmedPoint(point?: Point | null) {
  return point && Number.isFinite(point.x) && Number.isFinite(point.y) ? point : null;
}

/** An experimental protocol evaluator for raw, identity-confirmed points in calibrated maze pixels. */
export function evaluateRamPassages(frames: RamPerceptionFrame[], geometry: RadialMazeGeometry, policy: RamPassagePolicy, endSec: number) {
  requireRamEventCalibration(geometry, policy);
  if (!frames.length || !Number.isFinite(endSec) || endSec <= frames.at(-1)!.timestampSec
      || !Number.isFinite(policy.maxFrameGapSec) || policy.maxFrameGapSec <= 0) throw new Error(t("Relógio RAM inválido."));
  const center = geometry.centerPolygonPx.reduce((sum, p, _, points) =>
    ({ x: sum.x + p.x / points.length, y: sum.y + p.y / points.length }), { x: 0, y: 0 });
  const gates = new Map<ArmId, Gate>();
  for (const arm of geometry.arms) {
    const line = arm.entryGatePx;
    const [a, b] = line;
    const side = (p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    const centerSide = side(center);
    if (Math.abs(centerSide) < 1e-6) throw new Error(t("Linha de entrada ambígua no braço B{0}.", arm.id));
    gates.set(arm.id, { armId: arm.id, line, beyond: point => side(point) * centerSide < 0 });
  }
  const eventLog: RamPassage[] = [];
  const choices: RamChoice[] = [];
  const occupancySec: Partial<Record<OccupancyRegion, number>> = {};
  const occupancy: RamOccupancySpan[] = [];
  let previous: PositionedFrame | null = null;
  let centerSince: number | null = null;
  let centerReady = false;
  let unknownSince: number | null = null;
  let historyUncertain = false;
  let active: ActiveVisit | null = null;
  const entryPoints = tracked(policy.entryCriterion);
  const exitPoints = tracked(policy.exitCriterion);

  function record(kind: RamPassage["kind"], armId: ArmId, frame: PositionedFrame) {
    eventLog.push({ kind, armId, timestampSec: frame.timestampSec, frameIndex: frame.frameIndex });
  }

  function finish(visit: ActiveVisit, frame: PositionedFrame, confirmedExit: boolean) {
    const confirmed = !visit.uncertain && !visit.historyUncertain && frame.timestampSec - visit.start.timestampSec >= policy.minimumArmDwellSec
      && (policy.choiceCriterion === "arm_entry" || visit.distalReached);
    choices.push({ armId: visit.armId, timestampSec: visit.start.timestampSec, frameIndex: visit.start.frameIndex,
      distalReached: visit.distalReached, status: confirmed ? "confirmed" : "pending", entryObserved: !visit.uncertain });
    if (confirmedExit && !visit.uncertain) record("exit", visit.armId, frame);
  }

  frames.forEach((raw, index) => {
    if (!Number.isInteger(raw.frameIndex) || raw.frameIndex < 0 || !Number.isFinite(raw.timestampSec) || raw.timestampSec < 0
        || previous && (raw.timestampSec <= previous.timestampSec || raw.frameIndex <= previous.frameIndex)) {
      throw new Error(t("Índices e PTS RAM precisam ser crescentes."));
    }
    const usable = raw.identity === "confirmed" && raw.source !== "missing";
    const centerPoint = usable ? confirmedPoint(raw.center) : null;
    const region = spatialRegion(centerPoint, geometry);
    const frame = { ...raw, center: centerPoint, tailBase: usable ? confirmedPoint(raw.tailBase) : null,
      nose: usable ? confirmedPoint(raw.nose) : null, region };
    const armId = armOf(region);
    const duration = (frames[index + 1]?.timestampSec ?? endSec) - frame.timestampSec;
    const contiguousNext = duration <= policy.maxFrameGapSec && (!frames[index + 1] || frames[index + 1].frameIndex === frame.frameIndex + 1);
    const zone: OccupancyRegion = contiguousNext && armId ? `ARM_${armId}`
      : contiguousNext && region === "CENTER" ? "CENTER" : "UNKNOWN";
    occupancySec[zone] = (occupancySec[zone] ?? 0) + duration;
    const last = occupancy.at(-1);
    const spanEnd = frames[index + 1]?.timestampSec ?? endSec;
    if (last?.zone === zone) last.endSec = spanEnd;
    else occupancy.push({ zone, startSec: frame.timestampSec, endSec: spanEnd });

    const contiguous = previous && frame.frameIndex === previous.frameIndex + 1 && frame.timestampSec - previous.timestampSec <= policy.maxFrameGapSec;
    if (region === "UNKNOWN" || previous && !contiguous) {
      unknownSince ??= previous && !contiguous ? previous.timestampSec : frame.timestampSec;
      if (active) active.uncertain = true;
      centerReady = false;
      centerSince = null;
    }
    const before = contiguous && previous?.region !== "UNKNOWN" ? previous : null;
    if (region !== "UNKNOWN" && unknownSince !== null) {
      historyUncertain ||= frame.timestampSec - unknownSince > policy.unknownGapToleranceSec;
      unknownSince = null;
    }

    if (before && !active && centerReady && region !== "UNKNOWN") {
      const noseArm = armOf(spatialRegion(frame.nose, geometry));
      if (noseArm && hasCrossed(before.nose, frame.nose, gates.get(noseArm)!, true)) record("investigation", noseArm, frame);
      const gate = armId ? gates.get(armId) : null;
      if (gate && (before.region === "CENTER" || armOf(before.region) === armId) && entryPoints.every(key => {
        const point = frame[key];
        return point && before[key] && armOf(spatialRegion(point, geometry)) === gate.armId && gate.beyond(point);
      }) && entryPoints.some(key => hasCrossed(before[key], frame[key], gate, true))) {
        active = { armId: gate.armId, start: frame, uncertain: false, historyUncertain, exitsCrossed: new Set(), distalSince: null, distalReached: false };
        record("entry", gate.armId, frame);
        centerReady = false;
      }
    }

    if (active) {
      const gate = gates.get(active.armId)!;
      if (region === `DISTAL_${active.armId}`) {
        active.distalSince ??= frame.timestampSec;
        active.distalReached ||= frame.timestampSec - active.distalSince >= policy.minimumDistalDwellSec;
      } else active.distalSince = null;
      if (before) for (const key of exitPoints) {
        if (hasCrossed(before[key], frame[key], gate, false)) active.exitsCrossed.add(key);
        if (frame[key] && gate.beyond(frame[key])) active.exitsCrossed.delete(key);
      }
      const returned = region === "CENTER" && exitPoints.every(key => spatialRegion(frame[key] ?? null, geometry) === "CENTER");
      if (returned || armId !== null && armId !== active.armId) {
        const visit = active;
        if (!returned) visit.uncertain = true;
        finish(visit, frame, returned && exitPoints.every(key => visit.exitsCrossed.has(key)));
        active = null;
      }
    }

    if (region === "CENTER" && !active) {
      centerSince ??= frame.timestampSec;
      centerReady ||= frame.timestampSec - centerSince >= policy.minimumCenterDwellSec;
    } else centerSince = null;
    previous = frame;
  });
  if (active && previous) finish(active, previous, false);
  const baited = geometry.arms.filter(arm => arm.baited).map(arm => arm.id);
  const missingHistory = historyUncertain || unknownSince !== null;
  const visits = calculateRamMetrics(choices, baited, frames[0].timestampSec);
  return { eventLog, occupancy, occupancySec, visits: { ...visits, definitive: visits.definitive && !missingHistory }, historyUncertain: missingHistory };
}

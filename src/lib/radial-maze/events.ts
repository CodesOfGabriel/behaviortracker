import { t } from "../../i18n";
import type { ArmId, Point, RadialMazeGeometry, RamVisitPolicy } from "../../types";
import { crossesGate, hasRamEventReferences, spatialRegion, validateRamEventGeometry } from "./geometry";

export interface RamFrame {
  frameIndex: number;
  timestampSec: number;
  center: Point | null;
  identity: "confirmed" | "uncertain";
  source: "anatomical" | "segmented" | "manual" | "missing";
}
export interface RamChoice {
  armId: ArmId;
  frameIndex: number;
  timestampSec: number;
  distalReached: boolean;
  status: "confirmed" | "pending";
  entryObserved?: boolean;
  reason?: string;
}

export function validateVisitPolicy(policy: RamVisitPolicy): string | null {
  if (![policy.minimumArmDwellSec, policy.minimumCenterDwellSec, policy.minimumDistalDwellSec, policy.unknownGapToleranceSec]
    .every(value => Number.isFinite(value) && value >= 0 && value <= 30)) return t("Os tempos de permanência devem estar entre 0 e 30 segundos.");
  return null;
}

export function requireRamEventCalibration(geometry: RadialMazeGeometry, policy: RamVisitPolicy): void {
  if (validateVisitPolicy(policy)) throw new Error(t("Política de visita inválida."));
  if (!hasRamEventReferences(geometry)) throw new Error(t("As visitas por braço exigem limites e linhas de entrada válidos para cada braço."));
  const vertices = [...geometry.centerPolygonPx, ...(geometry.walkablePolygonPx ?? []), ...geometry.arms.flatMap(a => [...a.polygonPx, ...a.cupPolygonPx, ...a.entryGatePx, ...a.distalGatePx])];
  const error = validateRamEventGeometry(geometry, Math.ceil(Math.max(80, ...vertices.map(p=>p.x))), Math.ceil(Math.max(80, ...vertices.map(p=>p.y))));
  if (error) throw new Error(error);
}

export function detectRamChoices(frames: RamFrame[], geometry: RadialMazeGeometry, policy: RamVisitPolicy): RamChoice[] {
  requireRamEventCalibration(geometry, policy);
  const choices: RamChoice[] = [];
  let lastTime = -Infinity;
  let lastIndex: number | null = null;
  const maxContinuousSec = .25;
  let centerSince: number | null = null;
  let centerReady = false;
  let candidate: { armId: ArmId; start: RamFrame; distalSince: number | null; distalReached: boolean; gateCrossed: boolean;
    uncertain: boolean; interrupted: boolean; counted: boolean } | null = null;
  let unknownSince: number | null = null;
  let previousPoint: Point | null = null;
  let historyUncertain = false;
  for (const frame of frames) {
    if (!Number.isFinite(frame.timestampSec) || frame.timestampSec <= lastTime) throw new Error(t("Frames RAM precisam ter timestamps crescentes."));
    if (lastIndex !== null && (frame.frameIndex !== lastIndex+1 || frame.timestampSec-lastTime > maxContinuousSec)) {
      unknownSince ??= lastTime;
      previousPoint = null;
      if (candidate) candidate.uncertain = candidate.interrupted = true;
      centerReady = false; centerSince = null;
    }
    if (!Number.isInteger(frame.frameIndex) || frame.frameIndex < 0 || lastIndex !== null && frame.frameIndex <= lastIndex) throw new Error(t("Índices de frames RAM precisam ser crescentes."));
    lastTime = frame.timestampSec;
    lastIndex = frame.frameIndex;
    const region = frame.identity === "confirmed" && frame.source !== "missing" ? spatialRegion(frame.center, geometry) : "UNKNOWN";
    if (region === "UNKNOWN") {
      unknownSince ??= frame.timestampSec;
      previousPoint = null;
      centerSince = null; centerReady = false;
      if (candidate) candidate.uncertain = candidate.interrupted = true;
      continue;
    }
    if (unknownSince !== null) {
      if (frame.timestampSec - unknownSince > policy.unknownGapToleranceSec) {
        historyUncertain = true;
        if (candidate && !candidate.counted) choices.push({ armId: candidate.armId, frameIndex: candidate.start.frameIndex,
          timestampSec: candidate.start.timestampSec, distalReached: candidate.distalReached, status: "pending", reason: t("Lacuna de identidade ou posição durante a escolha") });
        candidate = null; centerReady = false; centerSince = null; previousPoint = null;
      } else if (candidate) candidate.uncertain = candidate.interrupted = true;
      unknownSince = null;
    }
    if (region === "CENTER") {
      if (candidate && !candidate.counted) choices.push({ armId: candidate.armId, frameIndex: candidate.start.frameIndex,
        timestampSec: candidate.start.timestampSec, distalReached: candidate.distalReached, status: "pending", reason: t("Permanência insuficiente ou trecho incerto") });
      candidate = null;
      centerSince ??= frame.timestampSec;
      if (frame.timestampSec - centerSince >= policy.minimumCenterDwellSec) centerReady = true;
      previousPoint = frame.center;
      continue;
    }
    const armId = Number(region.split("_").at(-1)) as ArmId;
    if (!candidate || candidate.armId !== armId) {
      if (candidate && !candidate.counted) choices.push({ armId: candidate.armId, frameIndex: candidate.start.frameIndex,
        timestampSec: candidate.start.timestampSec, distalReached: candidate.distalReached, status: "pending", reason: t("Troca de braço sem retorno confirmado ao centro") });
      candidate = { armId, start: frame, distalSince: null, distalReached: false, gateCrossed: false,
        uncertain: !centerReady || historyUncertain, interrupted: false, counted: false };
      centerReady = false; centerSince = null;
    }
    if (previousPoint && frame.center && crossesGate(previousPoint, frame.center, geometry.arms.find(arm => arm.id === armId)!.entryGatePx)) candidate.gateCrossed = true;
    previousPoint = frame.center;
    if (region.startsWith("DISTAL")) {
      candidate.distalSince ??= frame.timestampSec;
      if (frame.timestampSec - candidate.distalSince >= policy.minimumDistalDwellSec) candidate.distalReached = true;
    } else candidate.distalSince = null;
    const qualifies = candidate.gateCrossed && frame.timestampSec - candidate.start.timestampSec >= policy.minimumArmDwellSec
      && (policy.choiceCriterion === "arm_entry" || candidate.distalReached);
    if (qualifies && !candidate.counted) {
      choices.push({ armId, frameIndex: candidate.start.frameIndex, timestampSec: candidate.start.timestampSec,
        distalReached: candidate.distalReached, status: candidate.uncertain ? "pending" : "confirmed", entryObserved: !candidate.interrupted,
        ...(candidate.uncertain ? { reason: t("Centro ou lacuna anterior não confirmado") } : {}) });
      candidate.counted = true;
    }
  }
  if (candidate && !candidate.counted) choices.push({ armId: candidate.armId, frameIndex: candidate.start.frameIndex,
    timestampSec: candidate.start.timestampSec, distalReached: candidate.distalReached, status: "pending", reason: t("Visita não concluída no fim do registro") });
  return choices;
}

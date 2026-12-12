import { t } from "../../i18n";
import type { ArmId, Point, RadialMazeExperiment, RadialMazeGeometry } from "../../types";

export const ARM_IDS: ArmId[] = [1, 2, 3, 4, 5, 6, 7, 8];

export async function walkableMaskVersion(geometry: RadialMazeGeometry): Promise<string> {
  const singleArea = geometry.walkablePolygonPx !== undefined;
  const encoded = new TextEncoder().encode(JSON.stringify(singleArea
    ? { walkablePolygonPx: geometry.walkablePolygonPx }
    : { centerPolygonPx: geometry.centerPolygonPx, arms: geometry.arms.map(arm => ({ id: arm.id, polygonPx: arm.polygonPx })) }));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return `${singleArea ? "ram-walkable-polygon-1" : "ram-polygon-mask-1"}:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function newGeometryRevision(current: RadialMazeExperiment, next: RadialMazeGeometry): Pick<RadialMazeExperiment, "geometry" | "geometryHistory" | "status" | "trackingSelection"> {
  return { geometry: { ...next, revision: current.geometry.revision + 1 },
    geometryHistory: [...(current.geometryHistory ?? []), current.geometry], status: "draft", trackingSelection: current.geometry.walkableMaskVersion === next.walkableMaskVersion ? current.trackingSelection : undefined };
}

export function pointInPolygon(point: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    const cross = (point.x - a.x) * (b.y - a.y) - (point.y - a.y) * (b.x - a.x);
    if (Math.abs(cross) < 1e-7 && point.x >= Math.min(a.x, b.x) && point.x <= Math.max(a.x, b.x)
      && point.y >= Math.min(a.y, b.y) && point.y <= Math.max(a.y, b.y)) return true;
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

export function pointInAnalyzableCup(point: Point, geometry: RadialMazeGeometry, id: ArmId): boolean {
  const arm = geometry.arms.find(item => item.id === id);
  return !!arm && pointInPolygon(point, arm.cupPolygonPx)
    && pointInPolygon(point, geometry.walkablePolygonPx ?? arm.polygonPx);
}

function signedArea(polygon: Point[]): number {
  return polygon.reduce((sum, p, i) => {
    const next = polygon[(i + 1) % polygon.length];
    return sum + p.x * next.y - next.x * p.y;
  }, 0) / 2;
}

function properCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const turn = (p: Point, q: Point, r: Point) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  return turn(a, b, c) * turn(a, b, d) < 0 && turn(c, d, a) * turn(c, d, b) < 0;
}

function overlaps(a: Point[], b: Point[]): boolean {
  const strictlyInside = (p: Point, polygon: Point[]) => pointInPolygon(p, polygon) && !polygon.some((q, i) => {
    const r = polygon[(i + 1) % polygon.length];
    return Math.abs((p.x - q.x) * (r.y - q.y) - (p.y - q.y) * (r.x - q.x)) < 1e-7
      && p.x >= Math.min(q.x, r.x) && p.x <= Math.max(q.x, r.x)
      && p.y >= Math.min(q.y, r.y) && p.y <= Math.max(q.y, r.y);
  });
  if (a.some(p => strictlyInside(p, b)) || b.some(p => strictlyInside(p, a))) return true;
  const center = (polygon: Point[]) => polygon.reduce((sum, p) => ({ x: sum.x + p.x / polygon.length, y: sum.y + p.y / polygon.length }), { x: 0, y: 0 });
  if (strictlyInside(center(a), b) || strictlyInside(center(b), a)) return true;
  return a.some((p, i) => b.some((q, j) => properCross(p, a[(i + 1) % a.length], q, b[(j + 1) % b.length])));
}

function containedInPolygon(inner: Point[], outer: Point[]): boolean {
  return inner.every((point, index) => {
    const next = inner[(index + 1) % inner.length];
    const midpoint = { x: (point.x + next.x) / 2, y: (point.y + next.y) / 2 };
    return pointInPolygon(point, outer) && pointInPolygon(midpoint, outer)
      && !outer.some((boundary, edge) => properCross(point, next, boundary, outer[(edge + 1) % outer.length]));
  });
}

function validPolygon(polygon: Point[], width: number, height: number): boolean {
  if (polygon.length < 3 || !polygon.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)
    && p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height) || Math.abs(signedArea(polygon)) < 10) return false;
  return !polygon.some((a, i) => polygon.some((b, j) =>
    Math.abs(i - j) > 1 && Math.abs(i - j) < polygon.length - 1
    && properCross(a, polygon[(i + 1) % polygon.length], b, polygon[(j + 1) % polygon.length])));
}

export function validateRadialArea(geometry: RadialMazeGeometry, width: number, height: number): string | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 80 || height < 80) return t("Dimensões do vídeo inválidas.");
  if (!Number.isInteger(geometry.revision) || geometry.revision < 1 || !Number.isFinite(geometry.referenceFrameSec) || geometry.referenceFrameSec < 0) return t("Revisão ou frame de referência inválido.");
  if (geometry.walkablePolygonPx !== undefined) {
    if (!validPolygon(geometry.walkablePolygonPx, width, height)) return t("Contorne toda a área transitável do labirinto com um polígono válido.");
    return geometry.arms.length === 8 && ARM_IDS.every(id => geometry.arms.filter(arm => arm.id === id).length === 1)
      ? null : t("Configure exatamente os potes P1 a P8.");
  }
  if (!validPolygon(geometry.centerPolygonPx, width, height)) return t("Marque um polígono central válido dentro do vídeo.");
  if (geometry.arms.length !== 8 || ARM_IDS.some(id => geometry.arms.filter(arm => arm.id === id).length !== 1)) return t("Configure exatamente os braços B1 a B8.");
  for (const arm of geometry.arms) {
    if (!validPolygon(arm.polygonPx, width, height)) return t("B{0}: polígono inválido.", arm.id);
    if (overlaps(geometry.centerPolygonPx, arm.polygonPx)) return t("B{0}: sobreposição com a plataforma central.", arm.id);
  }
  for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) {
    if (overlaps(geometry.arms[i].polygonPx, geometry.arms[j].polygonPx)) return t("B{0} e B{1} se sobrepõem.", geometry.arms[i].id, geometry.arms[j].id);
  }
  return null;
}

export function validateRadialCups(geometry: RadialMazeGeometry, width: number, height: number): string | null {
  const areaError = validateRadialArea(geometry, width, height);
  if (areaError) return areaError;
  for (const arm of geometry.arms) {
    const cupError = validateRadialCup(geometry, arm.id, width, height);
    if (cupError) return cupError;
  }
  return null;
}

export function validateRadialCup(geometry: RadialMazeGeometry, id: ArmId, width: number, height: number): string | null {
  const arm = geometry.arms.find(item => item.id === id);
  if (!arm || !validPolygon(arm.cupPolygonPx, width, height)
    || (geometry.walkablePolygonPx
      ? !overlaps(arm.cupPolygonPx, geometry.walkablePolygonPx)
      : !containedInPolygon(arm.cupPolygonPx, arm.polygonPx)))
    return t("P{0}: o quadrado deve ter alguma área sobre o labirinto.", id);
  return null;
}

export function validateRadialRewards(geometry: RadialMazeGeometry): string | null {
  return geometry.arms.filter(arm => arm.baited).length === 4 ? null : t("Selecione exatamente quatro potes com recompensa.");
}

export function validateRadialGates(geometry: RadialMazeGeometry): string | null {
  for (const arm of geometry.arms) {
    if (arm.entryGatePx.length !== 2 || arm.distalGatePx.length !== 2) return t("B{0}: marque duas linhas com dois pontos cada.", arm.id);
    if (![...arm.entryGatePx, ...arm.distalGatePx].every(p => pointInPolygon(p, arm.polygonPx))
      || arm.entryGatePx[0].x === arm.entryGatePx[1].x && arm.entryGatePx[0].y === arm.entryGatePx[1].y
      || arm.distalGatePx[0].x === arm.distalGatePx[1].x && arm.distalGatePx[0].y === arm.distalGatePx[1].y) return t("B{0}: linhas de entrada e distal precisam ter dois pontos distintos no braço.", arm.id);
    const average = (points: Point[]) => points.reduce((sum, p) => ({ x: sum.x + p.x / points.length, y: sum.y + p.y / points.length }), { x: 0, y: 0 });
    const center = average(geometry.centerPolygonPx), entry = average(arm.entryGatePx), distal = average(arm.distalGatePx), cup = average(arm.cupPolygonPx);
    const squaredDistance = (a: Point, b: Point) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
    const [a, b] = arm.distalGatePx;
    const side = (p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (squaredDistance(center, entry) >= squaredDistance(center, distal)
      || squaredDistance(cup, distal) >= squaredDistance(cup, entry)
      || side(entry) * side(cup) >= 0) return t("B{0}: a linha de entrada deve ser proximal e a distal deve separar o pote da entrada.", arm.id);
  }
  return null;
}

export function validateRadialGeometry(geometry: RadialMazeGeometry, width: number, height: number): string | null {
  return validateRadialCups(geometry, width, height) || validateRadialRewards(geometry)
    || (geometry.walkablePolygonPx === undefined ? validateRadialGates(geometry) : null);
}

export function hasRamEventReferences(geometry: RadialMazeGeometry): boolean {
  return geometry.walkablePolygonPx === undefined || geometry.eventGeometryConfirmed === true
    || geometry.eventGeometrySource === "contour_cups_v1";
}

export function spatialRegion(point: Point | null, geometry: RadialMazeGeometry): "CENTER" | `ARM_${ArmId}` | `DISTAL_${ArmId}` | "UNKNOWN" {
  if (!point) return "UNKNOWN";
  if (geometry.walkablePolygonPx && (!hasRamEventReferences(geometry) || !pointInPolygon(point, geometry.walkablePolygonPx))) return "UNKNOWN";
  if (pointInPolygon(point, geometry.centerPolygonPx)) return "CENTER";
  const arm = geometry.arms.find(item => pointInPolygon(point, item.polygonPx));
  if (!arm) return "UNKNOWN";
  const [a, b] = arm.distalGatePx;
  const side = (p: Point) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  const cup = arm.cupPolygonPx.reduce((sum, p) => ({ x: sum.x + p.x / arm.cupPolygonPx.length, y: sum.y + p.y / arm.cupPolygonPx.length }), { x: 0, y: 0 });
  return side(point) * side(cup) > 0 || pointInAnalyzableCup(point, geometry, arm.id) ? `DISTAL_${arm.id}` : `ARM_${arm.id}`;
}

export function crossesGate(from: Point, to: Point, gate: [Point, Point]): boolean {
  const [a, b] = gate;
  const dx = to.x - from.x, dy = to.y - from.y;
  const gx = b.x - a.x, gy = b.y - a.y;
  const determinant = dx * gy - dy * gx;
  if (Math.abs(determinant) < 1e-9) return false;
  const ax = a.x - from.x, ay = a.y - from.y;
  const alongMovement = (ax * gy - ay * gx) / determinant;
  const alongGate = (ax * dy - ay * dx) / determinant;
  return alongMovement >= 0 && alongMovement <= 1 && alongGate >= 0 && alongGate <= 1;
}

// The spatial mask and event references are separate contracts.
export function validateRamEventGeometry(geometry: RadialMazeGeometry, width: number, height: number, requireConfirmation = true): string | null {
  const events = { ...geometry, walkablePolygonPx: undefined };
  const error = validateRadialArea(events, width, height) || validateRadialCups(geometry, width, height)
    || validateRadialRewards(geometry) || validateRadialGates(events);
  if (error) return error;
  if (geometry.arms.some(a => !overlaps(a.cupPolygonPx, a.polygonPx))) return t("Cada pote precisa se sobrepor ao braço correspondente.");
  if (geometry.walkablePolygonPx && [geometry.centerPolygonPx, ...geometry.arms.map(a => a.polygonPx)]
    .some(polygon => !containedInPolygon(polygon, geometry.walkablePolygonPx!))) return t("As regiões precisam estar dentro da área transitável.");
  if (requireConfirmation && !hasRamEventReferences(geometry)) return t("As referências dos oito braços ainda não estão disponíveis.");
  return null;
}

function crossSection(polygon: Point[], depthOf: (point: Point) => number, depth: number): [Point, Point] | null {
  const intersections: Point[] = [];
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const aDepth = depthOf(a), bDepth = depthOf(b);
    if ((aDepth < depth) === (bDepth < depth)) continue;
    const fraction = (depth - aDepth) / (bDepth - aDepth);
    const point = { x: a.x + fraction * (b.x - a.x), y: a.y + fraction * (b.y - a.y) };
    if (!intersections.some(other => Math.hypot(point.x - other.x, point.y - other.y) < 1e-7)) intersections.push(point);
  }
  return intersections.length === 2 ? [intersections[0], intersections[1]] : null;
}

export function inferRamEventGeometry(geometry: RadialMazeGeometry, width: number, height: number): RadialMazeGeometry | null {
  const contour = geometry.walkablePolygonPx;
  if (!contour || validateRadialGeometry(geometry, width, height)) return null;
  if (!validateRamEventGeometry(geometry, width, height)) return geometry;

  // Pot positions locate the arms roughly. Concave corners between them supply
  // the actual endpoints of the platform edges in the marked contour.
  const cupCenters = geometry.arms.map(arm => arm.cupPolygonPx.reduce((sum, p) => ({
    x: sum.x + p.x / arm.cupPolygonPx.length, y: sum.y + p.y / arm.cupPolygonPx.length,
  }), { x: 0, y: 0 }));
  const center = cupCenters.reduce((sum, p) => ({ x: sum.x + p.x / 8, y: sum.y + p.y / 8 }), { x: 0, y: 0 });
  const fullTurn = 2 * Math.PI;
  const angle = (p: Point) => Math.atan2(p.y - center.y, p.x - center.x);
  const distance = (p: Point) => Math.hypot(p.x - center.x, p.y - center.y);
  const angularGap = (from: number, to: number) => (to - from + fullTurn) % fullTurn;
  const cups = cupCenters.map(p => ({ angle: angle(p), distance: distance(p) })).sort((a, b) => a.angle - b.angle);
  const winding = Math.sign(signedArea(contour));
  const corners = contour.flatMap((point, i) => {
    const previous = contour[(i + contour.length - 1) % contour.length], next = contour[(i + 1) % contour.length];
    const turn = (point.x - previous.x) * (next.y - point.y) - (point.y - previous.y) * (next.x - point.x);
    return turn * winding < 0 ? [{ i, angle: angle(point), distance: distance(point) }] : [];
  }).sort((a, b) => a.distance - b.distance);
  const cuts: number[] = [];
  for (let i = 0; i < cups.length; i++) {
    const a = cups[i], b = cups[(i + 1) % cups.length];
    const gap = angularGap(a.angle, b.angle);
    if (gap < Math.PI / 18 || gap >= Math.PI) return null;
    const corner = corners.find(candidate => {
      const offset = angularGap(a.angle, candidate.angle);
      return offset > 0.1 * gap && offset < 0.9 * gap && candidate.distance < 0.75 * Math.min(a.distance, b.distance);
    });
    if (!corner) return null;
    cuts.push(corner.i);
  }
  cuts.sort((a, b) => a - b);
  const centerPolygonPx = cuts.map(i => contour[i]);
  if (!pointInPolygon(center, centerPolygonPx)) return null;

  const arms = new Map<ArmId, RadialMazeGeometry["arms"][number]>();
  for (let i = 0; i < cuts.length; i++) {
    const start = cuts[i], end = cuts[(i + 1) % cuts.length];
    const polygonPx = end > start ? contour.slice(start, end + 1) : [...contour.slice(start), ...contour.slice(0, end + 1)];
    const matchingCups = geometry.arms.flatMap((arm, index) => overlaps(polygonPx, arm.cupPolygonPx) ? [index] : []);
    if (matchingCups.length !== 1) return null;
    const cupIndex = matchingCups[0], arm = geometry.arms[cupIndex];
    const a = contour[start], b = contour[end];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (arms.has(arm.id) || length < 4) return null;
    // The contour and each arm follow the same winding, so its closing edge
    // points back to the start and the inward normal faces the cup.
    const depthOf = (point: Point) => winding * ((b.y - a.y) * (point.x - a.x) - (b.x - a.x) * (point.y - a.y)) / length;
    const cupDepth = depthOf(cupCenters[cupIndex]);
    if (cupDepth < 8 || depthOf(center) >= 0) return null;
    const nearCup = Math.min(...arm.cupPolygonPx.map(depthOf));
    const distalDepth = Math.min(0.85 * cupDepth, Math.max(0.55 * cupDepth, nearCup));
    const entryGatePx = crossSection(polygonPx, depthOf, Math.min(3, 0.1 * cupDepth));
    const distalGatePx = crossSection(polygonPx, depthOf, distalDepth);
    if (!entryGatePx || !distalGatePx) return null;
    arms.set(arm.id, { ...arm, polygonPx, entryGatePx, distalGatePx });
  }

  const candidate: RadialMazeGeometry = { ...geometry, centerPolygonPx,
    arms: geometry.arms.map(arm => arms.get(arm.id)!), eventGeometryConfirmed: false, eventGeometrySource: "contour_cups_v1" };
  return validateRamEventGeometry(candidate, width, height) ? null : candidate;
}

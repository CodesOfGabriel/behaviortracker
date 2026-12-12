import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";

const mazeModules = new URL("../../src/lib/radial-maze/", import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.startsWith(mazeModules.href) && /^\.\/[^./]+$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});
const { evaluateRamPassages } = await import("../../src/lib/radial-maze/experimental-events.ts");
const { compareRamBehavior } = await import("../../src/lib/radial-maze/experimental-validation.ts");
const { calculateRamMetrics } = await import("../../src/lib/radial-maze/metrics.ts");
hooks.deregister();

const { values: paths } = parseArgs({ options: Object.fromEntries(
  ["predictions", "transfer-report", "calibration", "reference", "output"].map(name => [name, { type: "string" }]),
) });
for (const name of ["predictions", "transfer-report", "calibration", "reference", "output"]) {
  if (!paths[name]) throw new Error(`Provide --${name}.`);
}

const [raw, transferRaw, calibrationRaw, referenceRaw] = await Promise.all(
  ["predictions", "transfer-report", "calibration", "reference"].map(name => readFile(paths[name])),
);
const sha = value => createHash("sha256").update(value).digest("hex");
const transfer = JSON.parse(transferRaw);
const calibration = JSON.parse(calibrationRaw);
const review = JSON.parse(referenceRaw);
const references = (Array.isArray(review) ? review : [review]).map(reference => {
  if (reference.memoryCountsScorable !== true || reference.counts) return reference;
  const baited = calibration.geometry.arms.filter(arm => arm.baited).map(arm => arm.id);
  const visits = reference.visits.map(visit => ({ ...visit, status: "confirmed", distalReached: false }));
  if (visits.length !== reference.visitSequence.length || visits.some((visit, index) => visit.armId !== reference.visitSequence[index]
      || !Number.isInteger(visit.armId) || visit.armId < 1 || visit.armId > 8 || !Number.isFinite(visit.timestampSec))) {
    throw new Error("The independent visits do not match the reference sequence.");
  }
  const { correct, wme, rme, rwme } = calculateRamMetrics(visits, baited);
  return { ...reference, counts: { correct, wme, rme, rwme } };
});
if (transfer.scope !== "whole recording" || transfer.predictionsSha256 !== sha(raw)
    || !/^[a-f0-9]{64}$/.test(transfer.sourceSha256) || calibration.sourceSha256 !== transfer.sourceSha256
    || !references.length || references.some(reference => reference.sourceSha256 !== transfer.sourceSha256
      || reference.calibrationSha256 !== sha(calibrationRaw) || !reference.reviewer?.trim() || reference.scope !== "whole recording")
    || new Set(references.map(reference => reference.reviewer.trim().toLowerCase())).size !== references.length) {
  throw new Error("Predictions, calibrated geometry and independent references must identify the same whole recording.");
}
const rows = raw.toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
if (rows.length !== transfer.modes.ram_color.frames || rows.some((row, index) => row.frameIndex !== index)) {
  throw new Error("Prediction rows do not include every source frame in order.");
}
const policy = calibration.policy;
if (!Array.isArray(policy) || !policy.length || policy.some(item => typeof item.id !== "string" || !item.id.trim())
    || new Set(policy.map(item => item.id)).size !== policy.length) throw new Error("Provide distinct labeled protocol policies.");

const results = Object.fromEntries(Object.keys(transfer.modes).map(mode => {
  const frames = rows.map(({ frameIndex, timestampSec, observations }) => {
    const observation = observations[mode];
    const box = observation?.box;
    const point = name => observation?.landmarks?.[name]?.point ?? null;
    return {
      frameIndex, timestampSec, center: box ? { x: box.x + box.width/2, y: box.y + box.height/2 } : null,
      nose: point("nose"), tailBase: point("tail_base"), identity: box ? "confirmed" : "uncertain",
      source: box ? "segmented" : "missing",
    };
  });
  const scores = Object.fromEntries(policy.map(definition => {
    if (!["body_center", "body_and_posterior"].includes(definition.entryCriterion)
        || !["body_center", "body_and_posterior"].includes(definition.exitCriterion)) throw new Error("Invalid passage criteria.");
    const output = evaluateRamPassages(frames, calibration.geometry, definition, calibration.endSec);
    const comparisons = references.map(reference => [reference.reviewer, compareRamBehavior(output, reference, calibration.eventToleranceSec)]);
    return [definition.id, { ...output, comparison: comparisons[0][1], comparisonsByReviewer: Object.fromEntries(comparisons) }];
  }));
  return [mode, scores];
}));
const humanAgreement = references.flatMap((a, index) => references.slice(index + 1).flatMap(b => {
  const scoredKinds = b.scoredKinds.filter(kind => a.scoredKinds.includes(kind));
  if (!scoredKinds.length) return [];
  const metrics = compareRamBehavior({ eventLog: a.events, occupancySec: a.occupancySec, occupancy: a.occupancy,
    visits: { ...a.counts, definitive: a.memoryCountsScorable !== false,
      choices: a.memoryCountsScorable === false ? undefined : a.visitSequence?.map(armId => ({ armId, status: "confirmed" })) } },
  { ...b, scoredKinds }, calibration.eventToleranceSec);
  return [{ reviewers: [a.reviewer, b.reviewer], metrics }];
}));
await writeFile(paths.output, JSON.stringify({
  stage: "experimental", sourceSha256: transfer.sourceSha256, transferReportSha256: sha(transferRaw),
  calibrationSha256: sha(calibrationRaw), referenceSha256: sha(referenceRaw), eventToleranceSec: calibration.eventToleranceSec,
  policy, results, humanAgreement, observerCriteria: references.map(({ reviewer, visitDefinition, memoryCountsScorable }) => (
    { reviewer, visitDefinition: visitDefinition ?? null, memoryCountsScorable: memoryCountsScorable ?? null }
  )),
}, null, 2));

import { t } from "../i18n";
import type { BoundingBox, PoseSample, PoseSource, PoseStatus } from "../types";
import { validBox } from "./corrections";
import { parseLayeredObservation } from "./oft-layers";

function csvRows(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else if (quoted || cell === "") quoted = !quoted;
      else throw new Error(t("Aspas inválidas no CSV."));
    } else if (c === "," && !quoted) { row.push(cell.trim()); cell = ""; }
    else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim()); if (row.some(Boolean)) rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (quoted) throw new Error(t("Campo CSV incompleto."));
  row.push(cell.trim()); if (row.some(Boolean)) rows.push(row);
  return rows;
}

const validStatuses = new Set<PoseStatus>([
  "valid",
  "low_confidence",
  "jump",
  "missing",
  "out_of_arena",
]);

export function parseCanonicalPoseCsv(text: string): PoseSample[] {
  const lines = csvRows(text.replace(/^\uFEFF/, ""));
  if (lines.length < 2) throw new Error(t("O CSV não contém observações."));
  const headers = lines[0];
  const required = ["frame_index", "timestamp_sec", "keypoint", "x_px", "y_px", "likelihood", "status"];
  required.forEach((column) => {
    if (!headers.includes(column)) throw new Error(t("Coluna obrigatória ausente: {0}", column));
  });
  const indexOf = (column: string) => headers.indexOf(column);
  const samples = lines.slice(1).map((values, rowIndex) => {
    if (values.length !== headers.length) throw new Error(t("Colunas inválidas na linha {0}.", rowIndex + 2));
    const number = (column: string) => Number(values[indexOf(column)]);
    const nullableNumber = (column: string) => {
      const raw = values[indexOf(column)];
      return raw === "" ? null : Number(raw);
    };
    const readBox = (prefix = ""): BoundingBox | undefined => {
      const columns = ["bbox_x", "bbox_y", "bbox_width", "bbox_height"].map(name => prefix + name);
      if (columns.every(name => indexOf(name) < 0 || !values[indexOf(name)])) return undefined;
      if (columns.some(name=>indexOf(name)<0 || !values[indexOf(name)])) throw new Error(t("Caixa incompleta na linha {0}.", rowIndex + 2));
      const box = { x: number(columns[0]), y: number(columns[1]), width: number(columns[2]), height: number(columns[3]) };
      if (!validBox(box)) throw new Error(t("Caixa inválida na linha {0}.", rowIndex + 2));
      return box;
    };
    const statusRaw = values[indexOf("status")] as PoseStatus;
    const sample: PoseSample = {
      frameIndex: number("frame_index"),
      timestampSec: number("timestamp_sec"),
      keypoint: values[indexOf("keypoint")],
      xPx: nullableNumber("x_px"),
      yPx: nullableNumber("y_px"),
      likelihood: number("likelihood"),
      status: statusRaw,
    };
    if (
      !validStatuses.has(statusRaw) || !sample.keypoint || sample.frameIndex < 0 || sample.timestampSec < 0 ||
      !Number.isInteger(sample.frameIndex) ||
      !Number.isFinite(sample.timestampSec) ||
      !Number.isFinite(sample.likelihood) ||
      (sample.xPx != null && !Number.isFinite(sample.xPx)) ||
      (sample.yPx != null && !Number.isFinite(sample.yPx))
    ) {
      throw new Error(t("Valor inválido na linha {0}.", rowIndex + 2));
    }
    // Arquivos antigos podem conter (-1, -1, -1): sentinelas do modelo, não coordenadas.
    if (sample.likelihood < 0 || sample.likelihood > 1 || sample.xPx == null || sample.yPx == null || sample.xPx < 0 || sample.yPx < 0 || sample.status === "missing") {
      sample.xPx = null;
      sample.yPx = null;
      sample.status = "missing";
      if (sample.likelihood < 0 || sample.likelihood > 1) sample.likelihood = 0;
    }
    const region = values[indexOf("spatial_region")];
    if (["floor", "wall_projection", "outside", "unknown"].includes(region)) sample.spatialRegion = region as PoseSample["spatialRegion"];
    for (const [column, field] of [["support_count", "supportCount"], ["support_total", "supportTotal"]] as const) {
      if (indexOf(column) < 0 || values[indexOf(column)] === "") continue;
      const value = number(column);
      if (!Number.isInteger(value) || value < 0) throw new Error(t("Suporte anatômico inválido na linha {0}.", rowIndex + 2));
      sample[field] = value;
    }
    if (sample.supportCount != null && sample.supportTotal != null && sample.supportCount > sample.supportTotal) throw new Error(t("Suporte anatômico inconsistente na linha {0}.", rowIndex + 2));
    const source = values[indexOf("source")];
    if (source) {
      if (!["detected", "recovered", "predicted", "manual", "segmented"].includes(source)) throw new Error(t("Origem inválida na linha {0}.", rowIndex + 2));
      sample.source = source as PoseSource;
    }
    const reference = values[indexOf("metric_reference")];
    if (["silhouette_centroid", "box_center"].includes(reference)) sample.metricReference = reference as PoseSample["metricReference"];
    sample.bbox = readBox();
    if (indexOf("reference_approved") >= 0 && values[indexOf("reference_approved")]) sample.referenceApproved = values[indexOf("reference_approved")] === "true";
    if (indexOf("raw_status") >= 0 && values[indexOf("raw_status")]) {
      const rawStatus = values[indexOf("raw_status")] as PoseStatus;
      const x = nullableNumber("raw_x_px"), y = nullableNumber("raw_y_px"), score = number("raw_likelihood");
      if (!validStatuses.has(rawStatus) || !Number.isFinite(score) || score < 0 || score > 1
        || (x != null && (!Number.isFinite(x) || x < 0)) || (y != null && (!Number.isFinite(y) || y < 0))
        || (rawStatus !== "missing" && (x == null || y == null))) throw new Error(t("Observação original inválida na linha {0}.", rowIndex + 2));
      sample.original = { xPx: rawStatus === "missing" ? null : x, yPx: rawStatus === "missing" ? null : y,
        likelihood: score, status: rawStatus, spatialRegion: values[indexOf("raw_spatial_region")] as PoseSample["spatialRegion"], bbox: readBox("raw_") };
      const rawSource=values[indexOf("raw_source")];
      if(rawSource&&!['detected','recovered','predicted','manual','segmented'].includes(rawSource))throw new Error(t("Origem original inválida na linha {0}.", rowIndex + 2));
      sample.original.source = rawSource as PoseSource || "detected";
      const rawReference=values[indexOf("raw_metric_reference")];
      if(["silhouette_centroid","box_center"].includes(rawReference))sample.original.metricReference=rawReference as PoseSample["metricReference"];
      if(values[indexOf("raw_reference_approved")])sample.original.referenceApproved=values[indexOf("raw_reference_approved")]==="true";
      for (const [column, field] of [["raw_support_count", "supportCount"], ["raw_support_total", "supportTotal"]] as const) {
        if (indexOf(column) < 0 || !values[indexOf(column)]) continue;
        const value = number(column);
        if (!Number.isInteger(value) || value < 0) throw new Error(t("Suporte original inválido na linha {0}.", rowIndex + 2));
        sample.original[field] = value;
      }
    }
    const recoveryState = values[indexOf("recovery_state")];
    if (recoveryState && ["ready", "unavailable", "limited", "not_needed"].includes(recoveryState)) sample.recoveryState = recoveryState as PoseSample["recoveryState"];
    if (indexOf("tracking_reason") >= 0 && values[indexOf("tracking_reason")]) sample.reason = values[indexOf("tracking_reason")];
    if (indexOf("processing_version") >= 0 && values[indexOf("processing_version")]) sample.processingVersion = values[indexOf("processing_version")];
    const layered = values[indexOf("layered_observation")];
    if (layered) Object.assign(sample, parseLayeredObservation(layered, sample));
    const arenaMotion = values[indexOf("arena_to_video")];
    if (arenaMotion) {
      const matrix: unknown = JSON.parse(arenaMotion);
      if (!Array.isArray(matrix) || matrix.length !== 6 || !matrix.every(Number.isFinite)
        || matrix[0]*matrix[4] - matrix[1]*matrix[3] <= 0) throw new Error(t("Transformação da arena inválida na linha {0}.", rowIndex + 2));
      sample.arenaToVideo = matrix as NonNullable<PoseSample["arenaToVideo"]>;
    }
    for (const [column, field] of [["tracking_accepted", "trackingAccepted"], ["kalman_updated", "kalmanUpdated"]] as const) {
      const value = values[indexOf(column)];
      if (!value) continue;
      if (value !== "true" && value !== "false") throw new Error(t("Qualidade local inválida na linha {0}.", rowIndex + 2));
      sample[field] = value === "true";
    }
    const tracking = values[indexOf("tracking_state")];
    const geometry = values[indexOf("geometry_state")];
    const identity = values[indexOf("identity_state")];
    const qualityReasons = values[indexOf("quality_reasons")];
    if (tracking || geometry || identity || qualityReasons) {
      if (!["observed", "uncertain", "missing"].includes(tracking)
        || !["floor", "boundary", "wall_projection", "unknown"].includes(geometry)
        || identity && !["unverified", "consistent", "seeded"].includes(identity)) throw new Error(t("Qualidade local inválida na linha {0}.", rowIndex + 2));
      sample.localQuality = { tracking: tracking as NonNullable<PoseSample["localQuality"]>["tracking"],
        geometry: geometry as NonNullable<PoseSample["localQuality"]>["geometry"],
        ...(identity ? { identity: identity as NonNullable<PoseSample["localQuality"]>["identity"] } : {}),
        reasons: qualityReasons ? qualityReasons.split("|").map(value => decodeURIComponent(value)) : [] };
    }
    if (sample.source === "recovered" && !sample.original) throw new Error(t("Recuperação sem observação original na linha {0}.", rowIndex + 2));
    return sample;
  });
  if (!samples.length) throw new Error(t("O CSV não contém observações válidas."));
  return samples;
}

function csvCell(value: unknown) {
  const text = value == null ? "" : String(value);
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function poseToCsv(samples: PoseSample[]) {
  const header = "frame_index,timestamp_sec,animal_id,keypoint,x_px,y_px,likelihood,status,spatial_region,support_count,support_total,source,raw_x_px,raw_y_px,raw_likelihood,raw_status,raw_spatial_region,raw_support_count,raw_support_total,recovery_state,metric_reference,reference_approved,bbox_x,bbox_y,bbox_width,bbox_height,raw_source,raw_bbox_x,raw_bbox_y,raw_bbox_width,raw_bbox_height,raw_metric_reference,raw_reference_approved,tracking_reason,processing_version,tracking_accepted,tracking_state,geometry_state,identity_state,quality_reasons,kalman_updated,layered_observation,arena_to_video";
  const rows = samples.map((sample) =>
    [
      sample.frameIndex,
      sample.timestampSec.toFixed(6),
      "animal_1",
      sample.keypoint,
      sample.xPx?.toFixed(3) ?? "",
      sample.yPx?.toFixed(3) ?? "",
      sample.likelihood.toFixed(4),
      sample.status,
      sample.spatialRegion ?? "unknown",
      sample.supportCount ?? "",
      sample.supportTotal ?? "",
      sample.source ?? "detected",
      (sample.original ?? sample).xPx ?? "",
      (sample.original ?? sample).yPx ?? "",
      (sample.original ?? sample).likelihood,
      (sample.original ?? sample).status,
      (sample.original ?? sample).spatialRegion ?? "unknown",
      (sample.original ?? sample).supportCount ?? "",
      (sample.original ?? sample).supportTotal ?? "",
      sample.recoveryState ?? "",
      sample.metricReference ?? "",
      sample.referenceApproved ?? "",
      sample.bbox?.x, sample.bbox?.y, sample.bbox?.width, sample.bbox?.height,
      sample.original ? sample.original.source ?? "detected" : sample.source ?? "detected",
      (sample.original ?? sample).bbox?.x, (sample.original ?? sample).bbox?.y,
      (sample.original ?? sample).bbox?.width, (sample.original ?? sample).bbox?.height,
      (sample.original ?? sample).metricReference ?? "", (sample.original ?? sample).referenceApproved ?? "", sample.reason ?? "", sample.processingVersion ?? "",
      sample.trackingAccepted ?? "", sample.localQuality?.tracking ?? "", sample.localQuality?.geometry ?? "",
      sample.localQuality?.identity ?? "", sample.localQuality?.reasons.map(value => encodeURIComponent(value)).join("|") ?? "", sample.kalmanUpdated ?? "",
      sample.oftLayers && sample.bodyAxis ? JSON.stringify({bodyAxis: sample.bodyAxis, oftLayers: sample.oftLayers}) : "",
      sample.arenaToVideo ? JSON.stringify(sample.arenaToVideo) : "",
    ]
      .map(csvCell)
      .join(","),
  );
  return [header, ...rows].join("\n");
}

export function downloadText(filename: string, contents: string, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([contents], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}


import { t } from "../../i18n";
import { chartIndicatorIds, type ChartVideo, type Metric, type Protocol } from "./summary-data";

export type Observation = { key: string; video: ChartVideo; subject: string; animalId?: string; values: Map<string, number> };
export type Indicator = Omit<Metric, "value">;

export function plotData(protocol: Protocol, videos: ChartVideo[]) {
  const allowed = chartIndicatorIds[protocol];
  const indicators = new Map<string, Indicator>();
  const observations = videos.flatMap(video => video.rows.map((row, index): Observation => {
    const values = new Map<string, number>();
    for (const { id, label, unit, value } of row.metrics) {
      if (!allowed.has(id) || value === null || !Number.isFinite(value)) continue;
      indicators.set(id, { id, label: t(label), unit: t(unit) });
      values.set(id, value);
    }
    return { key: `${video.experimentId}:${index}`, video, subject: row.subject, animalId: row.animalId, values };
  }));
  return { indicators: [...indicators.values()], observations };
}

export function groupedValues(observations: Observation[], indicator: string, grouping: "group" | "video" | "all") {
  const groups = new Map<string, { label: string; points: { observation: Observation; value: number }[] }>();
  for (const observation of observations) {
    const value = observation.values.get(indicator);
    if (value === undefined) continue;
    const { video } = observation;
    const key = grouping === "group" ? video.group : grouping === "video" ? video.experimentId : "all";
    const label = grouping === "group" ? (video.group === "Sem grupo" ? t(video.group) : video.group) : grouping === "video" ? video.title : t("Todos");
    let group = groups.get(key);
    if (!group) groups.set(key, group = { label, points: [] });
    group.points.push({ observation, value });
  }
  return [...groups.entries()].map(([key, group]) => ({ key, ...group }));
}

export function average(values: number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function standardDeviation(values: number[], mean: number) {
  return values.length > 1 ? Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)) : 0;
}

export function quantile(sorted: number[], probability: number) {
  const index = (sorted.length - 1) * probability;
  const left = Math.floor(index);
  return sorted[left] + (sorted[Math.ceil(index)] - sorted[left]) * (index - left);
}

function csvCell(value: string | number | undefined) {
  const text = value === undefined ? "" : String(value);
  const safe = typeof value === "string" && /^[\s]*[=+\-@\t\r\n]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function summaryCsv(observations: Observation[], indicators: Indicator[]) {
  return [
    [...["Experimento", "Arquivo", "ID do experimento", "Sujeito", "ID do animal", "Grupo", "Motor", "Execução"].map(label => t(label)),
      ...indicators.map(item => `${item.label} (${item.unit})`)],
    ...observations.map(({ video, subject, animalId, values }) => [video.title, video.filename, video.experimentId,
      subject, animalId, video.group, video.selection?.engine, video.selection?.jobId, ...indicators.map(item => values.get(item.id))]),
  ].map(row => row.map(csvCell).join(",")).join("\r\n");
}

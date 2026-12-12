import { getAppLanguage, t } from "../../i18n";
import { useId, type ReactNode, type Ref } from "react";
import { average, groupedValues, quantile, standardDeviation, type Indicator, type Observation } from "./plot-data";

export const chartTypes = [
  { value: "points", label: "Pontos individuais" },
  { value: "bars", label: "Barras · média ± DP" },
  { value: "grouped", label: "Barras agrupadas" },
  { value: "box", label: "Caixa e bigodes" },
  { value: "violin", label: "Violino" },
  { value: "histogram", label: "Histograma" },
  { value: "cumulative", label: "Distribuição acumulada" },
  { value: "scatter", label: "Dispersão XY" },
  { value: "line", label: "Linhas XY" },
  { value: "heatmap", label: "Mapa de calor" },
] as const;
export type ChartType = typeof chartTypes[number]["value"];
export type Grouping = "group" | "video" | "all";
type Group = ReturnType<typeof groupedValues>[number];
type Domain = [number, number];
const colors = ["#185477", "#bc503b", "#33765e", "#72519c", "#8f6427", "#4265ad", "#a4446e", "#64743f"];
const number = (value: number) => value.toLocaleString(getAppLanguage(), { maximumSignificantDigits: 4 });
const short = (label: string, limit = 22) => label.length > limit ? `${label.slice(0, limit - 1)}…` : label;
const axisLabel = (indicator: Indicator) => `${indicator.label} (${indicator.unit})`;
const pointLabel = (point: Group["points"][number]) => `${point.observation.video.title} · ${point.observation.subject}: ${number(point.value)}`;

function domain(values: number[], zero = false): Domain {
  let low = zero ? 0 : Infinity;
  let high = zero ? 0 : -Infinity;
  for (const value of values) { low = Math.min(low, value); high = Math.max(high, value); }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [0, 1];
  const pad = high > low ? (high - low) * .07 : Math.abs(high || 1) * .12;
  return [low === 0 ? 0 : low - pad, high === 0 && low !== 0 ? 0 : high + pad];
}

function ticks([low, high]: Domain) {
  const step = (high - low) / 5;
  const power = 10 ** Math.floor(Math.log10(step));
  const interval = ([1, 2, 2.5, 5, 10].find(value => value >= step / power) ?? 10) * power;
  const first = Math.ceil(low / interval - 1e-10);
  const end = Math.floor(high / interval + 1e-10);
  return Array.from({ length: Math.max(0, end - first + 1) }, (_, index) => (first + index) * interval);
}

function spreadPoints(points: Group["points"], y: (value: number) => number, width: number) {
  const lanes: number[] = [];
  return [...points].sort((a, b) => a.value - b.value).map(point => {
    const pos = y(point.value);
    let lane = lanes.findIndex(last => last - pos >= 9);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = pos;
    const offset = lane % 2 ? -Math.ceil(lane / 2) : lane / 2;
    return { point, pos, offset: Math.max(-width, Math.min(width, 8 * offset)) };
  });
}

function meanAndSd(values: number[]) {
  const mean = average(values);
  return { mean, sd: standardDeviation(values, mean) };
}

function distributionMarks(kind: ChartType, values: number[], x: number, y: (value: number) => number, width: number, color: string) {
  if (kind === "bars") {
    const { mean, sd } = meanAndSd(values);
    return <g stroke={color} strokeWidth="1.8">
      <rect x={x - width} y={Math.min(y(0), y(mean))} width={width * 2} height={Math.abs(y(0) - y(mean))} fill={color} fillOpacity=".18"/>
      {values.length > 1 && <path d={`M${x},${y(mean - sd)}V${y(mean + sd)}m-6,0h12M${x - 6},${y(mean - sd)}h12`} fill="none"/>}
    </g>;
  }
  if (kind === "points") return <path d={`M${x - width},${y(average(values))}h${width * 2}`} stroke={color} strokeWidth="2.3"/>;
  const sorted = [...values].sort((a, b) => a - b);
  const low = sorted[0], high = sorted[sorted.length - 1];
  const q1 = quantile(sorted, .25), median = quantile(sorted, .5), q3 = quantile(sorted, .75);
  if (kind === "box" && values.length >= 2) {
    return <g stroke={color} strokeWidth="1.8">
      <path d={`M${x},${y(low)}V${y(q1)}M${x},${y(q3)}V${y(high)}M${x - 7},${y(low)}h14M${x - 7},${y(high)}h14`}/>
      <rect x={x - width} y={y(q3)} width={width * 2} height={y(q1) - y(q3)} fill={color} fillOpacity=".13"/>
      <path d={`M${x - width},${y(median)}h${width * 2}`}/>
    </g>;
  }
  if (kind !== "violin" || values.length < 3 || high === low) return null;
  const bandwidth = Math.max((high - low) / 28, standardDeviation(values, average(values)) * 1.06 * values.length ** -.2);
  const samples = Array.from({ length: 49 }, (_, index) => {
    const value = low + (high - low) * index / 48;
    return { y: y(value), density: values.reduce((sum, point) => sum + Math.exp(-.5 * ((point - value) / bandwidth) ** 2), 0) };
  });
  const peak = Math.max(...samples.map(point => point.density));
  const left = samples.map(point => `${x - width * point.density / peak},${point.y}`);
  const right = [...samples].reverse().map(point => `${x + width * point.density / peak},${point.y}`);
  return <g stroke={color} strokeWidth="1.8">
    <polygon points={[...left, ...right].join(" ")} fill={color} fillOpacity=".16"/>
    <path d={`M${x},${y(q1)}V${y(q3)}M${x - width / 2},${y(median)}h${width}`} fill="none"/>
  </g>;
}

function componentGroups(observations: Observation[], indicators: Indicator[], grouping: Grouping) {
  const byIndicator = indicators.map(indicator => groupedValues(observations, indicator.id, grouping));
  const groups = new Map<string, { key: string; label: string; series: { indicator: Indicator; points: Group["points"]; value: number }[] }>();
  byIndicator.forEach((component, index) => {
    for (const group of component) {
      let combined = groups.get(group.key);
      if (!combined) groups.set(group.key, combined = { key: group.key, label: group.label, series: [] });
      combined.series.push({ indicator: indicators[index], points: group.points, value: average(group.points.map(point => point.value)) });
    }
  });
  return [...groups.values()];
}

const numberScale = ([low, high]: Domain, start: number, end: number) => (value: number) => start + (end - start) * (value - low) / (high - low);

function GroupedPlot({ observations, indicators, grouping }: {
  observations: Observation[]; indicators: Indicator[]; grouping: Grouping;
}) {
  const groups = componentGroups(observations, indicators, grouping);
  const indexOf = (indicator: Indicator) => indicators.findIndex(item => item.id === indicator.id);
  const values = groups.flatMap(group => group.series.map(series => series.value));
  const size = plotSize(groups.length);
  const yd = domain(values, true);
  const y = numberScale(yd, size.bottom, size.top);
  const slot = (size.right - size.left) / Math.max(groups.length, 1);
  return { size, elements: <>
    <Axes size={size} yd={yd} y={y} yLabel={t("Média ({0})", indicators[0].unit)}/>
    {groups.map((group, column) => {
      const x = size.left + (column + .5) * slot;
      const width = Math.min(52, slot / (indicators.length + 1));
      return <g key={group.key}>
        {group.series.map(series => {
          const index = indexOf(series.indicator);
          const offset = (index - (indicators.length - 1) / 2) * width;
          const yBase = y(0);
          const yEnd = y(series.value);
          return <rect key={series.indicator.id} x={x + offset - width * .43} y={Math.min(yBase, yEnd)} width={width * .86}
            height={Math.max(1, Math.abs(yEnd - yBase))} stroke={colors[index % colors.length]} fill={colors[index % colors.length]} fillOpacity=".5">
            <title>{`${group.label} · ${series.indicator.label}: ${number(series.value)} (n=${series.points.length})`}</title>
          </rect>;
        })}
        <CategoryLabel x={x} y={size.bottom + 22} label={group.label}/>
      </g>;
    })}
    <Legend labels={indicators.map(indicator => indicator.label)} y={size.height - 22} x={size.left}/>
  </> };
}

type PlotSize = ReturnType<typeof plotSize>;
function plotSize(columns = 1) {
  const width = Math.max(760, columns * 104 + 134);
  return { width, height: 460, left: 100, right: width - 34, top: 78, bottom: 358 };
}

function CategoryLabel({ x, y, label, n }: { x: number; y: number; label: string; n?: number }) {
  return <text x={x} y={y} textAnchor="middle" fontSize="12"><title>{label}</title>{short(label, 15)}
    {n !== undefined && <tspan x={x} dy="17" fill="#515860">n = {n}</tspan>}</text>;
}

function Legend({ labels, x, y }: { labels: string[]; x: number; y: number }) {
  const columns = Math.min(labels.length, 3);
  return <g>{labels.map((label, index) => {
    const left = x + index % columns * 202;
    const top = y - (Math.ceil(labels.length / columns) - 1 - Math.floor(index / columns)) * 18;
    return <g key={`${label}:${index}`}><title>{label}</title><circle cx={left + 5} cy={top - 4} r="4" fill={colors[index % colors.length]}/>
      <text x={left + 15} y={top} fontSize="11">{short(label, 30)}</text></g>;
  })}</g>;
}

function Axes({ size, yd, y, yLabel, xd, x, xLabel }: {
  size: PlotSize; yd: Domain; y: (number: number) => number; yLabel: string;
  xd?: Domain; x?: (number: number) => number; xLabel?: string;
}) {
  const { left, right, top, bottom } = size;
  return <g>
    {ticks(yd).map(value => <g key={value}>
      <path d={`M${left - 6},${y(value)}h6`} stroke="#171923" strokeWidth="1.5"/>
      <text x={left - 11} y={y(value) + 4} textAnchor="end" fontSize="12">{number(value)}</text>
    </g>)}
    {xd && x && ticks(xd).map(value => <g key={value}>
      <path d={`M${x(value)},${bottom}v6`} stroke="#171923" strokeWidth="1.5"/>
      <text x={x(value)} y={bottom + 23} textAnchor="middle" fontSize="12">{number(value)}</text>
    </g>)}
    <path d={`M${left},${top}V${bottom}H${right}`} stroke="#171923" strokeWidth="1.9" fill="none"/>
    <text transform={`translate(27 ${(top + bottom) / 2}) rotate(-90)`} fontSize="13" textAnchor="middle"><title>{yLabel}</title>{short(yLabel, 45)}</text>
    {xLabel && <text x={(left + right) / 2} y={bottom + 48} textAnchor="middle" fontSize="13"><title>{xLabel}</title>{short(xLabel, 74)}</text>}
  </g>;
}

function CategoricalPlot({ groups, kind, indicator }: { groups: Group[]; kind: ChartType; indicator: Indicator }) {
  const size = plotSize(groups.length);
  const values = groups.flatMap(group => {
    const points = group.points.map(point => point.value);
    if (kind === "bars") {
      const { mean, sd } = meanAndSd(points);
      return [...points, mean - sd, mean + sd];
    }
    return points;
  });
  const yd = domain(values, kind === "bars");
  const y = numberScale(yd, size.bottom, size.top);
  const slot = (size.right - size.left) / Math.max(groups.length, 1);
  return { size, elements: <>
    <Axes size={size} yd={yd} y={y} yLabel={axisLabel(indicator)}/>
    {groups.map((group, index) => {
      const x = size.left + (index + .5) * slot;
      const width = Math.min(47, slot * .3);
      const color = colors[index % colors.length];
      return <g key={group.key}>
        {distributionMarks(kind, group.points.map(point => point.value), x, y, width, color)}
        {spreadPoints(group.points, y, width - 2).map(({ point, pos, offset }) => <circle key={point.observation.key}
          cx={x + offset} cy={pos} r="3.8" fill={color} stroke="#fff" strokeWidth=".9" fillOpacity=".86"><title>{pointLabel(point)}</title></circle>)}
        <CategoryLabel x={x} y={size.bottom + 22} label={group.label} n={group.points.length}/>
      </g>;
    })}
  </> };
}

function NumericPlot({ groups, kind, indicator, second }: { groups: Group[]; kind: ChartType; indicator: Indicator; second?: Indicator }) {
  const paired = (kind === "scatter" || kind === "line") ? second : undefined;
  const groupsWithValues = paired ? groups.map(group => ({ ...group, points: group.points.filter(point => point.observation.values.has(paired.id)) }))
    .filter(group => group.points.length) : groups;
  const size = { ...plotSize(), height: Math.max(460, 426 + 18 * Math.ceil(groupsWithValues.length / 3)) };
  const xValues = groupsWithValues.flatMap(group => group.points.map(point => point.value));
  const xd = domain(xValues);
  const x = numberScale(xd, size.left, size.right);
  const bins = Math.max(1, Math.min(24, Math.ceil(Math.sqrt(xValues.length))));
  const step = (xd[1] - xd[0]) / bins;
  const frequencies = groupsWithValues.map(group => {
    const counts = Array<number>(bins).fill(0);
    for (const point of group.points) counts[Math.min(bins - 1, Math.max(0, Math.floor((point.value - xd[0]) / step)))]++;
    return counts;
  });
  const yd: Domain = kind === "cumulative" ? [0, 100] : kind === "histogram" ? domain(frequencies.flat(), true) :
    domain(groupsWithValues.flatMap(group => group.points.map(point => point.observation.values.get(second!.id)!)));
  const y = numberScale(yd, size.bottom, size.top);
  const yLabel = kind === "histogram" ? t("Frequência (observações)") : kind === "cumulative" ? t("Frequência acumulada (%)") : axisLabel(second!);
  if (paired && !xValues.length) return { size, elements: <text x={size.width / 2} y="210" textAnchor="middle">{t("Nenhuma observação contém os dois indicadores.")}</text> };
  return { size, elements: <>
    <Axes size={size} yd={yd} y={y} xd={xd} x={x} xLabel={axisLabel(indicator)} yLabel={yLabel}/>
    {groupsWithValues.map((group, index) => {
      const color = colors[index % colors.length];
      if (paired) {
        const levels = new Map<number, number[]>();
        if (kind === "line") for (const point of group.points) {
          const values = levels.get(point.value) ?? [];
          values.push(point.observation.values.get(paired.id)!);
          levels.set(point.value, values);
        }
        return <g key={group.key}>
          {levels.size > 1 && <polyline points={[...levels].sort(([a], [b]) => a - b).map(([value, ys]) => `${x(value)},${y(average(ys))}`).join(" ")}
            fill="none" stroke={color} strokeWidth="1.8"/>}
          {group.points.map(point => <circle key={point.observation.key} cx={x(point.value)}
            cy={y(point.observation.values.get(paired.id)!)} r="4.5" fill={color} stroke="#fff" strokeWidth="1"><title>{`${pointLabel(point)} · ${number(point.observation.values.get(paired.id)!)}`}</title></circle>)}
        </g>;
      }
      if (kind === "histogram") return <g key={group.key}>{frequencies[index].map((count, bin) => count > 0 && <rect key={bin}
        x={x(xd[0] + step * bin) + 1} y={y(count)} width={Math.max(1, x(xd[0] + step) - x(xd[0]) - 2)} height={y(0) - y(count)}
        fill={color} fillOpacity=".24" stroke={color}><title>{`${group.label}: ${count}`}</title></rect>)}</g>;
      const sorted = group.points.map(point => point.value).sort((a, b) => a - b);
      const path = sorted.map((value, i) => `H${x(value)}V${y(100 * (i + 1) / sorted.length)}`).join("");
      return <path key={group.key} d={`M${size.left},${y(0)}${path}H${size.right}`} stroke={color} strokeWidth="2" fill="none"/>;
    })}
    <Legend labels={groupsWithValues.map(group => `${group.label} (n=${group.points.length})`)} x={size.left} y={size.height - 14}/>
  </> };
}

function Heatmap({ observations, indicators }: { observations: Observation[]; indicators: Indicator[] }) {
  const rows = observations.filter(row => row.values.size);
  const cell = 51, height = 31, left = 169, top = 167;
  const size = { ...plotSize(), width: Math.max(760, left + indicators.length * cell + 32), height: Math.max(420, top + rows.length * height + 56) };
  const columnRanges = indicators.map(indicator => {
    const values = rows.flatMap(row => { const value = row.values.get(indicator.id); return value === undefined ? [] : [value]; });
    return values.reduce<Domain>((range, value) => [Math.min(range[0], value), Math.max(range[1], value)], [Infinity, -Infinity]);
  });
  return { size, elements: <>
    {indicators.map((indicator, index) => <text key={indicator.id} transform={`translate(${left + index * cell + 10} ${top - 12}) rotate(-38)`} fontSize="11">
      <title>{axisLabel(indicator)}</title>{short(indicator.label, 19)}</text>)}
    {rows.map((row, index) => <g key={row.key}>
      <text x={left - 10} y={top + index * height + 19} textAnchor="end" fontSize="12"><title>{`${row.video.title} · ${row.subject}`}</title>{short(`${row.video.title} · ${row.subject}`, 24)}</text>
      {indicators.map((indicator, column) => {
        const value = row.values.get(indicator.id);
        const [low, high] = columnRanges[column];
        const range = value === undefined || low === high ? .5 : (value - low) / (high - low);
        return <rect key={indicator.id} x={left + column * cell} y={top + index * height} width={cell - 2} height={height - 2}
          fill={value === undefined ? "#e6e8eb" : `hsl(204 57% ${93 - range * 58}%)`}>
          <title>{`${row.subject} · ${axisLabel(indicator)} · ${value === undefined ? t("indisponível") : number(value)}`}</title>
        </rect>;
      })}
    </g>)}
    <text x={left} y={top + rows.length * height + 24} fill="#515860" fontSize="12">{t("Claro → escuro · mínimo a máximo em cada indicador")}</text>
  </> };
}

export function ChartFigure({ type, indicator, second, indicators, observations, grouping, svgRef }: {
  type: ChartType; indicator: Indicator; second?: Indicator; indicators: Indicator[];
  observations: Observation[]; grouping: Grouping; svgRef: Ref<SVGSVGElement>;
}) {
  const id = useId();
  const groups = groupedValues(observations, indicator.id, grouping);
  const { size, elements } = type === "heatmap" ? Heatmap({ observations, indicators })
    : type === "grouped" && second ? GroupedPlot({ observations, indicators: [indicator, second], grouping })
    : type === "histogram" || type === "cumulative" || (type === "scatter" || type === "line") && second ? NumericPlot({ groups, kind: type, indicator, second })
    : CategoricalPlot({ groups, kind: type, indicator });
  const title = type === "heatmap" ? t("Resumo por observação")
    : (type === "scatter" || type === "line") && second ? `${second.label} × ${indicator.label}` : indicator.label;
  return <svg ref={svgRef} className="charts-figure" data-compact={size.width <= 760} xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby={id}
    viewBox={`0 0 ${size.width} ${size.height}`} width={size.width} height={size.height} fontFamily="Arial, sans-serif" fill="#171923">
    <title id={id}>{`${title} · ${t(chartTypes.find(item => item.value === type)?.label ?? "")}`}</title>
    <rect width={size.width} height={size.height} fill="#fff"/>
    <text x={size.left} y="43" fontSize="22" fontWeight="700">{short(title, 65)}</text>
    {elements}
  </svg>;
}

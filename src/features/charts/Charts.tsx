import { getAppLanguage, t, useAppLanguage } from "../../i18n";
import { ArrowLeft, ChartNoAxesColumnIncreasing, Check, Download, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { downloadText } from "../../lib/csv";
import { useAppStore } from "../../store/AppStore";
import { ExperimentCardContent } from "../dashboard/ExperimentCardContent";
import { resultProtocolLabel } from "../results/ResultHeader";
import { ChartFigure, chartTypes, type ChartType, type Grouping } from "./ChartFigure";
import { groupedValues, plotData, summaryCsv } from "./plot-data";
import { loadSummaryVideo, selectedProtocol, type ChartVideo, type Protocol } from "./summary-data";
import "./charts.css";

const STORAGE_KEY = "behavetracker.chart-analyses.v1";
const number = (value: number) => value.toLocaleString(getAppLanguage(), { maximumSignificantDigits: 5 });
const formatTimestamp = (value: Date) => value.toLocaleString(getAppLanguage(), { dateStyle: "medium", timeStyle: "short" });

type ChartAnalysis = { id: string; createdAt: string; protocol: Protocol; videos: ChartVideo[] };

function readAnalyses(): ChartAnalysis[] {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]") as ChartAnalysis[];
    if (!Array.isArray(data)) return [];
    return data.filter(item => item && typeof item.id === "string" && Number.isFinite(Date.parse(item.createdAt))
      && ["open_field", "forced_swim", "radial_arm_maze"].includes(item.protocol)
      && Array.isArray(item.videos) && item.videos.every(video => video && Array.isArray(video.rows)
        && video.rows.every(row => row && Array.isArray(row.metrics))));
  } catch { return []; }
}

function analysisTitle(analysis: ChartAnalysis) {
  return `${resultProtocolLabel(analysis.protocol)} · ${analysis.videos.length} ${analysis.videos.length === 1 ? t("vídeo") : t("vídeos")}`;
}

function ChartAnalysisView({ analysis }: { analysis: ChartAnalysis }) {
  const language = useAppLanguage();
  const { indicators, observations } = useMemo(() => plotData(analysis.protocol, analysis.videos), [analysis, language]);
  const [metricId, setMetric] = useState("");
  const [secondId, setSecond] = useState("");
  const [type, setType] = useState<ChartType>("points");
  const [grouping, setGrouping] = useState<Grouping>(analysis.videos.some(video => video.group !== "Sem grupo") ? "group" : "all");
  const svg = useRef<SVGSVGElement>(null);
  const indicator = indicators.find(item => item.id === metricId) ?? indicators[0];
  const groups = indicator ? groupedValues(observations, indicator.id, grouping) : [];
  const sameUnit = indicators.filter(item => item.id !== indicator?.id && item.unit === indicator?.unit);
  const paired = indicators.filter(item => item.id !== indicator?.id && indicator
    && observations.some(row => row.values.has(indicator.id) && row.values.has(item.id)));
  const lineIndicators = paired.filter(item => groups.some(group =>
    new Set(group.points.filter(point => point.observation.values.has(item.id)).map(point => point.value)).size >= 2));
  const unavailable = new Set<ChartType>();
  if (!sameUnit.length) unavailable.add("grouped");
  if (!paired.length) unavailable.add("scatter");
  if (!lineIndicators.length) unavailable.add("line");
  if (!groups.some(group => group.points.length >= 2)) unavailable.add("box");
  if (!groups.some(group => group.points.length >= 3 && new Set(group.points.map(point => point.value)).size > 1)) unavailable.add("violin");
  if (indicators.length < 2) unavailable.add("heatmap");
  const currentType = unavailable.has(type) ? "points" : type;
  const isXY = currentType === "scatter" || currentType === "line";
  const secondaryOptions = currentType === "line" ? lineIndicators : isXY ? paired : sameUnit;
  const second = secondaryOptions.find(item => item.id === secondId) ?? secondaryOptions[0];
  const selectedIndicators = currentType === "heatmap" ? indicators
    : isXY || currentType === "grouped" ? [indicator, second].filter(item => item !== undefined)
      : indicator ? [indicator] : [];
  const missing = indicator ? observations.filter(row => !row.values.has(indicator.id)).length : observations.length;
  const caption = currentType === "bars" ? t("Barras de média com desvio padrão amostral. Cada ponto é uma observação do resumo.")
    : currentType === "box" ? t("Mediana, quartis e bigodes do mínimo ao máximo.")
    : currentType === "violin" ? t("Densidade estimada em grupos com pelo menos três valores e variação. Os pontos mostram os valores observados.")
    : currentType === "points" ? t("Cada ponto é uma observação do resumo. O traço horizontal indica a média.")
    : currentType === "line" ? t("As linhas unem as médias no eixo Y em cada valor de X, dentro de cada grupo.") : null;

  function exportFigure() {
    if (!svg.current) return;
    downloadText(`grafico-${currentType}.svg`, new XMLSerializer().serializeToString(svg.current), "image/svg+xml;charset=utf-8");
  }

  return <div className="charts-analysis-view">
    {analysis.videos.some(video => video.issue) && <div className="validation-box" role="status"><div>
      <strong>{t("Alguns vídeos têm dados indisponíveis")}</strong>
      <ul>{analysis.videos.filter(video => video.issue).map(video => <li key={video.experimentId}>{video.title} · {t(video.issue ?? "")}</li>)}</ul>
    </div></div>}
    {!indicator ? <section className="panel charts-empty"><h2>{t("Sem indicadores para gerar gráficos")}</h2>
      <p>{t("Os vídeos selecionados precisam de um resultado disponível no Resumo.")}</p></section> : <>
      <section className="panel charts-plot-panel" aria-label={t("Configuração e gráfico")}>
        <div className="charts-controls">
          <SelectMenu label={t("Tipo de gráfico")} value={currentType} options={chartTypes.map(item => ({ ...item, label: t(item.label), disabled: unavailable.has(item.value) }))}
            onChange={value => setType(value as ChartType)}/>
          {currentType !== "heatmap" && <SelectMenu label={isXY ? t("Eixo X") : t("Indicador")}
            value={indicator.id} options={indicators.map(item => ({ value: item.id, label: `${item.label} (${item.unit})` }))}
            onChange={id => { setMetric(id); setSecond(""); }}/>}
          {(isXY || currentType === "grouped") && <SelectMenu label={isXY ? t("Eixo Y") : t("Segundo indicador")}
            value={second?.id ?? ""} options={secondaryOptions.map(item => ({ value: item.id, label: `${item.label} (${item.unit})` }))} onChange={setSecond}/>}
          {currentType !== "heatmap" && <SelectMenu label={t("Agrupar por")} value={grouping}
            options={[{ value: "group", label: t("Grupo experimental") }, { value: "video", label: t("Vídeo") }, { value: "all", label: t("Todos") }]}
            onChange={value => setGrouping(value as Grouping)}/>}
        </div>
        <div className="charts-figure-scroll">
          <ChartFigure type={currentType} indicator={indicator} second={second} indicators={indicators}
            observations={observations} grouping={grouping} svgRef={svg}/>
        </div>
        <div className="charts-plot-footer">
          <div>{caption && <p>{caption}</p>}
            {currentType !== "heatmap" && missing > 0 && <p>{missing} {missing === 1 ? t("observação sem valor para este indicador") : t("observações sem valor para este indicador")}.</p>}
            {analysis.protocol === "forced_swim" && <p>{t("Uma observação por animal e cilindro em cada vídeo.")}</p>}
          </div>
          <div className="charts-actions">
            <Button variant="secondary" size="sm" icon={<Download size={15}/>} onClick={exportFigure}>{t("Exportar SVG")}</Button>
            <Button variant="secondary" size="sm" icon={<Download size={15}/>} onClick={() => downloadText("dados-do-resumo.csv", summaryCsv(observations, indicators), "text/csv;charset=utf-8")}>{t("Exportar CSV")}</Button>
          </div>
        </div>
      </section>
      <section className="panel charts-data-panel" aria-label={t("Dados do Resumo")}>
        <h2>{t("Dados do Resumo")}</h2>
        <div className="charts-table-scroll"><table>
          <thead><tr><th scope="col">{t("Vídeo")}</th><th scope="col">{t("Sujeito")}</th><th scope="col">{t("Grupo")}</th>
            {selectedIndicators.map(item => <th key={item.id} scope="col">{item.label} ({item.unit})</th>)}</tr></thead>
          <tbody>{observations.map(row => <tr key={row.key}><th scope="row">{row.video.title}<small>{row.video.filename}</small></th>
            <td>{row.subject}</td><td>{row.video.group}</td>{selectedIndicators.map(item => <td key={item.id}>
              {row.values.has(item.id) ? number(row.values.get(item.id)!) : "—"}</td>)}</tr>)}</tbody>
        </table></div>
      </section>
    </>}
  </div>;
}

export function Charts() {
  const { experiments, analysisActivity, trackingData } = useAppStore();
  const [analyses, setAnalyses] = useState(readAnalyses);
  const [view, setView] = useState<"library" | "picker" | "analysis">("library");
  const [selected, setSelected] = useState<string[]>([]);
  const [active, setActive] = useState<ChartAnalysis | null>(null);
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState(0);
  const [storageError, setStorageError] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const chosen = experiments.filter(experiment => selected.includes(experiment.id));
  const protocol = selectedProtocol(chosen);

  async function finish() {
    if (working || !protocol) return;
    setWorking(true);
    setProgress(0);
    const videos: ChartVideo[] = [];
    for (const experiment of chosen) {
      videos.push(await loadSummaryVideo(experiment, trackingData[experiment.id]));
      if (!live.current) return;
      setProgress(videos.length);
      await new Promise(resolve => window.setTimeout(resolve, 0));
    }
    if (!live.current) return;
    const analysis = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), protocol, videos };
    const next = [analysis, ...analyses];
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)); }
    catch { setStorageError(t("Não foi possível salvar a análise neste dispositivo. Você pode exportar o gráfico e os dados agora.")); }
    setAnalyses(next);
    setActive(analysis);
    setWorking(false);
    setView("analysis");
  }

  return <div className="page charts-page">
    {view !== "library" && <button type="button" className="back-link" disabled={working} onClick={() => setView("library")}><ArrowLeft size={16}/>{t(" Voltar a gráficos")}</button>}
    <section className="page-heading charts-heading">
      <div><h1>{view === "analysis" && active ? analysisTitle(active) : t("Gráficos")}</h1>
        {view === "library" && <p>{t("Compare os resultados da aba Resumo dos seus experimentos.")}</p>}
        {view === "picker" && <p>{t("Selecione vídeos do mesmo tipo de experimento.")}</p>}
        {view === "analysis" && active && <p>{t("Dados do Resumo coletados em ")}{formatTimestamp(new Date(active.createdAt))}</p>}
      </div>
      {view !== "picker" && <Button icon={<Plus size={17}/>} onClick={() => { setSelected([]); setStorageError(null); setView("picker"); }}>{t("Criar análise")}</Button>}
    </section>
    {storageError && <p className="validation-box" role="alert">{storageError}</p>}
    {view === "picker" && <section className="panel charts-picker" aria-label={t("Selecionar vídeos")}>
      <div className="charts-picker-header"><h2>{t("Seus experimentos")}</h2><span>{chosen.length} {chosen.length === 1 ? t("vídeo selecionado") : t("vídeos selecionados")}</span></div>
      {experiments.length ? <div className="charts-picker-grid">
        {experiments.map(experiment => <label key={experiment.id} className="experiment-row charts-video-card" data-selected={selected.includes(experiment.id)}>
          <input type="checkbox" aria-label={t("Selecionar {0}", experiment.title)} checked={selected.includes(experiment.id)} disabled={working}
            onChange={event => { const checked = event.target.checked; setSelected(previous => checked ? [...previous, experiment.id] : previous.filter(id => id !== experiment.id)); }}/>
          <ExperimentCardContent experiment={experiment} running={analysisActivity[experiment.id]?.starting} showProtocol/>
        </label>)}
      </div> : <p>{t("Crie um experimento para ter vídeos disponíveis aqui.")}</p>}
      <div className="charts-picker-footer"><div>
        {chosen.length > 0 && !protocol && <p role="status">{t("Selecione vídeos de um único tipo de experimento para concluir.")}</p>}
        {working && <p role="status">{t("Carregando resultados · ")}{progress}{t(" de ")}{chosen.length}{t(" vídeos")}</p>}
      </div><Button icon={<Check size={16}/>} loading={working} disabled={working || !protocol} onClick={() => void finish()}>{t("Concluir")}</Button></div>
    </section>}
    {view === "library" && (analyses.length ? <section className="panel charts-library" aria-label={t("Análises salvas")}>
      <h2>{t("Análises salvas")}</h2>
      <div className="charts-library-list">{analyses.map(analysis => <button type="button" key={analysis.id} onClick={() => { setActive(analysis); setView("analysis"); }}>
        <ChartNoAxesColumnIncreasing size={21}/><span><strong>{analysisTitle(analysis)}</strong>
          <small>{analysis.videos.map(video => video.title).join(" · ")}</small><small>{formatTimestamp(new Date(analysis.createdAt))}</small></span>
      </button>)}</div>
    </section> : <section className="panel charts-empty"><ChartNoAxesColumnIncreasing size={31}/><h2>{t("Nenhuma análise de gráficos")}</h2>
      <p>{t("Use Criar análise para selecionar os vídeos.")}</p></section>)}
    {view === "analysis" && active && <ChartAnalysisView key={active.id} analysis={active}/>}
  </div>;
}

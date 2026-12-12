import { t } from "../../i18n";
import { ExperimentVideos } from "../results/ExperimentVideos";
import { Download } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { ResultTabs, ResultPanel, type ResultView } from "../results/ResultTabs";
import { ResultHeader } from "../results/ResultHeader";
import { useState } from "react";
import { downloadText } from "../../lib/csv";
import { ramRewardReviewData } from "../../lib/radial-maze/rewards";
import { useAppStore } from "../../store/AppStore";
import type { ArmId } from "../../types";
import { RamColabPanel } from "./RamColabPanel";
import { RamLocalPanel } from "./RamLocalPanel";
import { RadialMazeSummary } from "./RadialMazeSummary";
import { RamRewardVideoReview } from "./RamRewardVideoReview";
import { AnalysisWorkspace } from "../results/AnalysisWorkspace";

export function RadialMazeResults({ experimentId }: { experimentId: string }) {
  const { getExperiment, navigate } = useAppStore();
  const [view, setView] = useState<ResultView>("summary");
  const [rewardTarget, setRewardTarget] = useState<{ startSec: number; potId?: ArmId } | null>(null);
  const candidate = getExperiment(experimentId);
  const experiment = candidate?.testType === "radial_arm_maze" ? candidate : null;
  if (!experiment) return <div className="page not-found"><h1>{t("Experimento RAM não encontrado")}</h1><Button onClick={() => navigate({ name: "dashboard" })}>{t("Voltar")}</Button></div>;
  const { geometry, video, visitPolicy } = experiment;
  const exportConfiguration = () => {
    const document = { schemaVersion: experiment.schemaVersion, analysisMethodVersion: experiment.analysisMethodVersion,
      testType: experiment.testType, experimentId: experiment.id, subjectId: experiment.subjectId,
      video, modelBundleId: experiment.modelBundleId, geometry, geometryHistory: experiment.geometryHistory ?? [], visitPolicy,
      analysisStatus: "configuration_only", trackingValidated: false, behaviorValidated: false,
      analysisRegionPolicy: { outsideWalkableArea: "excluded", cupRegion: "cup_intersection_walkable_area" } };
    downloadText(`${experiment.id}-ram-configuration.json`, JSON.stringify(document, null, 2), "application/json");
  };
  return <RamLocalPanel experiment={experiment}>{local => <RamColabPanel experiment={experiment}>{colab => {
    const activeAnalysis = experiment.trackingSelection?.engine === "colab" ? colab : local;
    const activeRun = activeAnalysis.summaryRun;
    return <div className="page results-page ram-results">
    <ResultHeader experiment={experiment} onBack={() => navigate({ name: "dashboard" })}
      description={[experiment.subjectId, experiment.group, ...(view === "summary" ? [] : [video.filename, t("Geometria {0}", geometry.revision)])].filter(Boolean).join(" · ")} actions={<>
        <Button variant="secondary" onClick={() => navigate({ name: "edit-ram", experimentId })}>{t("Revisar geometria")}</Button>
        <Button variant="secondary" icon={<Download size={16}/>} onClick={exportConfiguration}>{t("Exportar configuração")}</Button>
      </>}/>
    <ResultTabs id="ram-view" label={t("Áreas do labirinto radial")} value={view} behavior="Recompensas" onChange={next => {
      if (next === "behavior") setRewardTarget(null);
      setView(next);
    }}/>
    <ResultPanel id="ram-view" view="summary" active={view}>
      {view === "summary" && <RadialMazeSummary experiment={experiment} run={activeRun}
        onOpenRewards={(startSec, potId) => { setRewardTarget({ startSec, potId }); setView("behavior"); }}/>}
    </ResultPanel>
    <ResultPanel id="ram-view" view="behavior" active={view}>
      {view === "behavior" && (activeRun && /^[a-f0-9]{64}$/i.test(activeRun.videoSha256) && geometry.arms.some(arm => arm.baited)
        ? <RamRewardVideoReview key={activeRun.jobId} experiment={experiment} jobId={activeRun.jobId} videoSha256={activeRun.videoSha256}
          samples={activeRun.trackingSamples}
          initialPot={rewardTarget?.potId} startSec={rewardTarget?.startSec ?? 0} moments={ramRewardReviewData(experiment, activeRun).moments}
          pending={activeRun.rewardPending} assessmentError={activeRun.rewardError ?? (activeRun.rewardAssessment?.status === "unavailable"
            ? t("A observação automática dos potes ficou indisponível nesta execução.") : undefined)}/>
        : <section className="panel results-empty-state"><p>{t("As sugestões de retirada ficam disponíveis após a análise de um vídeo com potes recompensados.")}</p></section>)}
    </ResultPanel>
    {(["video","trajectory","exports"] as const).map(tab => <ResultPanel key={tab} id="ram-view" view={tab} active={view}>
      {tab==="video" ? view==="video"&&<ExperimentVideos experiment={experiment}/>
        : activeAnalysis.resultPanels?.[tab]}
    </ResultPanel>)}
    <ResultPanel id="ram-view" view="details" active={view}>
      {activeAnalysis.resultPanels?.details}
    </ResultPanel>
    <ResultPanel id="ram-view" view="runs" active={view}>
      <AnalysisWorkspace experimentId={experimentId} protocol="radial_arm_maze"
        defaultEngine={experiment.trackingSelection?.engine ?? "opencv"} local={local} colab={colab}/>
    </ResultPanel>
  </div>;
  }}</RamColabPanel>}</RamLocalPanel>;
}

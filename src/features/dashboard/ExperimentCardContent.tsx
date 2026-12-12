import { t } from "../../i18n";
import { FileVideo } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "../../components/ui/Badge";
import { formatDate, formatDuration } from "../../lib/format";
import type { Experiment, ExperimentStatus } from "../../types";
import { resultProtocolLabel } from "../results/ResultHeader";
import { isTauriRuntime } from "../colab/connection";
import { cachedLocalJobs, listLocalJobs, type LocalJob } from "../local/api";
import { localTrackingWarning } from "../local/tracking-status";

const statuses = {
  draft: { label: "Rascunho", tone: "neutral" },
  processing: { label: "Processando", tone: "info" },
  review: { label: "Resultado disponível", tone: "warning" },
  completed: { label: "Concluído", tone: "success" },
  blocked: { label: "Bloqueado", tone: "danger" },
  failed: { label: "Falhou", tone: "danger" },
} as const satisfies Record<ExperimentStatus, { label: string; tone: string }>;

export function ExperimentCardContent({ experiment, running, showProtocol }: {
  experiment: Experiment;
  running?: boolean;
  showProtocol?: boolean;
}) {
  const status = statuses[running ? "processing" : experiment.status];
  const jobId = !running && (experiment.status === "review" || experiment.status === "completed")
    && experiment.trackingSelection?.engine === "opencv" ? experiment.trackingSelection.jobId : undefined;
  const [loaded, setLoaded] = useState<LocalJob>();
  useEffect(() => {
    if (!jobId || !isTauriRuntime()) return;
    let live = true;
    void listLocalJobs(experiment.id, false).then(jobs => {
      if (live) setLoaded(jobs.find(job => job.jobId === jobId));
    }).catch(() => undefined);
    return () => { live = false; };
  }, [experiment.id, jobId]);
  const job = jobId ? cachedLocalJobs(experiment.id)?.find(item => item.jobId === jobId)
    ?? (loaded?.experimentId === experiment.id && loaded.jobId === jobId ? loaded : undefined) : undefined;
  const warning = localTrackingWarning(job);
  const subjects = experiment.testType === "forced_swim" ? experiment.subjects.map(subject => subject.subjectId).join(" · ") : experiment.subjectId;
  const protocol = showProtocol || experiment.testType === "radial_arm_maze" ? resultProtocolLabel(experiment.testType) : null;
  return <>
    <div className={`experiment-thumb${experiment.calibrationThumbnailDataUrl ? " has-image" : ""}`}>
      {experiment.calibrationThumbnailDataUrl
        ? <img src={experiment.calibrationThumbnailDataUrl} alt={t("Frame de calibração de {0}", experiment.title)} />
        : <><FileVideo size={20} /><span>{t("Sem prévia")}</span></>}
    </div>
    <div className="experiment-main">
      <div className="experiment-title-row">
        <h3>{experiment.title}</h3>
        <Badge tone={warning ? "warning" : status.tone} dot>{warning?.label ?? (running ? t("Processando em segundo plano") : t(status.label))}</Badge>
      </div>
      <p>{[subjects, experiment.group, protocol].filter(Boolean).join(" · ")}</p>
      <div className="experiment-meta">
        <span>{formatDate(experiment.updatedAt)}</span>
        <span>{formatDuration(experiment.video.durationSec)}{t(" de vídeo")}</span>
        <span>{experiment.video.width} × {experiment.video.height}</span>
      </div>
    </div>
  </>;
}

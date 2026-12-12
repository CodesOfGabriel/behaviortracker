import { getAppLanguage, t } from "../../i18n";
import { ArrowRight, Check, CircleAlert, Clock3, CloudDownload, Cpu, FileVideo, LoaderCircle, ScanSearch, ShieldCheck, UploadCloud, WandSparkles } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatElapsedClock } from "../../lib/format";
import type { LocalVideoProgress } from "../../store/AppStore";
import type { ColabJob } from "./analysis";
import { loadColabLog } from "./analysis";
import type { LocalJob } from "../local/api";
import { localTrackingWarning, noTrackingMessage } from "../local/tracking-status";
import { checkpoints, diaryEvents, displayAnalysisMessage, gpuMessage, localCheckpoints, reportedFrameProgress, stageIndex, type WorkflowProtocol } from "./workflow";

const icons = [FileVideo, Cpu, UploadCloud, ShieldCheck, WandSparkles, ScanSearch, CloudDownload];
const localIcons = [FileVideo, Cpu, WandSparkles, ScanSearch, CloudDownload];

export function AnalysisWorkflow({ job, preparing, message, localError, elapsedSec, startedAt, localProgress,
  protocol: requestedProtocol = "open_field", logOnly = false, engine = "colab", localJob = null, controls }: {
  job: ColabJob | null;
  preparing: boolean;
  message: string;
  localError: string | null;
  elapsedSec: number;
  startedAt?: number | null;
  localProgress?: LocalVideoProgress | null;
  protocol?: WorkflowProtocol;
  logOnly?: boolean;
  engine?: "colab" | "opencv";
  localJob?: LocalJob | null;
  controls?: ReactNode;
}) {
  const protocol = job?.protocol ?? requestedProtocol;
  const isLocal = engine === "opencv";
  const succeeded = job?.status === "succeeded" || localJob?.state === "succeeded";
  const cancelled = localJob?.state === "cancelled";
  const waiting = localJob?.state === "queued";
  const failed = job?.status === "failed" || localJob?.state === "failed" || cancelled || Boolean(!job && localError);
  const active = preparing || job?.status === "running" || job?.status === "queued"
    || localJob?.state === "running" || localJob?.state === "queued";
  const warning = isLocal && !active && (!failed || localError === noTrackingMessage) ? localTrackingWarning(localJob) : null;
  const steps = isLocal ? localCheckpoints(localJob, preparing, failed, protocol)
    : checkpoints(job, preparing, Boolean(!job && localError), protocol);
  const events = job?.events ?? [];
  const progress = job?.status === "succeeded" ? 100 : Math.min(100, Math.max(0, job?.progress ?? 0, ...events.map((event) => event.progress)));
  const anatomyPass=localJob?.report.phase==="anatomy";
  const recoveryPass = localJob?.report.phase === "orientation_recovery";
  const processed = recoveryPass ? localJob?.report.orientationRecoveryFramesProcessed
    : anatomyPass ? localJob?.report.anatomyFramesProcessed : localJob?.report.framesProcessed;
  const total = recoveryPass ? localJob?.report.orientationRecoveryFramesTotal : localJob?.report.totalFrames;
  const renderingLocalVideo = localJob?.report.phase === "rendering";
  const framePercent = !renderingLocalVideo && processed != null && total != null && total > 0 ? Math.min(100, 100 * processed / total) : null;
  const shownProgress = succeeded ? 100 : job ? Math.round(progress) : localJob ? framePercent == null ? localJob.report.queuePercent ?? null : Math.round(framePercent)
    : localProgress?.percent ?? null;
  const progressLabel = anatomyPass ? t("Reconhecimento anatômico") : localJob && framePercent != null && !succeeded ? t("Frames analisados")
    : !job && localProgress?.phase === "staging" ? t("Cópia local do vídeo")
    : !job && localProgress ? t("Preparação do vídeo") : t("Progresso da análise");
  const compactEvents = diaryEvents(events, protocol);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);
  const startedJob = job ?? localJob;
  const startTime = waiting ? Date.parse(localJob.createdAt) : localJob?.startedAt ? Date.parse(localJob.startedAt)
    : Math.min(startedAt ?? Infinity, startedJob ? Date.parse(startedJob.createdAt) : Infinity);
  const durationLabel = waiting ? t("Tempo na fila") : t("Tempo de execução");
  const duration = active && Number.isFinite(startTime)
    ? Math.max(0, (now - startTime) / 1_000) : elapsedSec;
  const frameProgress = reportedFrameProgress(job, protocol);
  const gpu = gpuMessage(events);
  const localStep = steps.find(step => step.state === "active");
  const anatomyFps = anatomyPass ? localJob?.report.anatomyProcessingFps : null;
  const anatomyBackend = anatomyPass ? localJob?.report.anatomyBackend : null;
  const localStatus = waiting ? t("Aguardando a análise anterior")
    : active && localJob?.report.queueMessage ? t(localJob.report.queueMessage)
    : anatomyPass && localJob?.report.anatomyCalibrating ? t("Medindo o desempenho da CPU e das GPUs disponíveis")
    : localJob && localStep && !renderingLocalVideo && processed != null
    ? `${localStep.title} · ${processed.toLocaleString(getAppLanguage())}${total ? ` / ${total.toLocaleString(getAppLanguage())}` : ""} frames${anatomyFps ? ` · ${anatomyFps.toLocaleString(getAppLanguage(), { maximumFractionDigits: 1 })} FPS` : ""}${anatomyBackend ? ` · ${anatomyBackend}` : ""}`
    : localStep?.title;
  const [technicalLog, setTechnicalLog] = useState<string | null>(null);
  const [loadingLog, setLoadingLog] = useState(false);
  const selectedJob = useRef(job?.jobId);
  selectedJob.current = job?.jobId;
  useEffect(() => { setTechnicalLog(null); setLoadingLog(false); }, [job?.jobId]);
  const showTechnicalLog = async () => {
    if (!job) return;
    const jobId = job.jobId;
    setLoadingLog(true);
    try {
      const log = await loadColabLog(jobId);
      if (selectedJob.current === jobId) setTechnicalLog(log);
    } catch (error) {
      if (selectedJob.current === jobId) setTechnicalLog(String(error));
    } finally {
      if (selectedJob.current === jobId) setLoadingLog(false);
    }
  };
  return (
    <section className="analysis-workflow" aria-label={logOnly ? t("Diário da execução") : t("Etapas do processamento")}>
      <div className="workflow-heading">
        <div className="workflow-heading-copy">
          <span className={`workflow-status ${warning ? "workflow-status-warning" : failed ? "workflow-status-failed" : active ? "workflow-status-active" : "workflow-status-complete"}`}>
            <span className="workflow-status-dot" />{warning?.label ?? (cancelled ? t("Cancelada") : failed ? t("Interrompida") : waiting ? t("Na fila") : active ? t("Em execução") : succeeded ? t("Concluída") : t("Aguardando"))}
          </span>
          <h3>{warning?.heading ?? (failed ? t("Execução interrompida") : succeeded ? t("Resultado pronto") : waiting ? t("Análise na fila") : active ? t("Análise em andamento") : t("Tudo pronto para começar"))}</h3>
          {!warning && <p>{waiting ? t("A análise começa automaticamente quando chegar a sua vez.") : active ? t("A análise continua em segundo plano enquanto você navega pelo aplicativo.") : failed ? t("Veja abaixo em que etapa a execução parou.") : succeeded ? t("Os resultados estão disponíveis para revisão.") : t("Acompanhe aqui as etapas do processamento.")}</p>}
        </div>
        {(job || active) && <div className="workflow-duration">
          <div className="workflow-duration-label"><Clock3 size={15} /><span>{durationLabel}</span></div>
          <time aria-label={`${durationLabel}: ${formatElapsedClock(duration)}`}>{formatElapsedClock(duration)}</time>
        </div>}
      </div>
      {controls}
      {(job || active || (localJob && shownProgress != null)) && <div className="workflow-progress-overview">
        <div className="workflow-progress-label"><span>{progressLabel}</span><strong>{shownProgress == null ? active ? t("Em andamento") : "—" : `${shownProgress}%`}</strong></div>
        <div className={`workflow-progress ${shownProgress == null && active ? "workflow-progress-indeterminate" : ""}`} role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={100} aria-valuenow={shownProgress ?? undefined}>
          <span style={shownProgress == null ? undefined : { width: `${shownProgress}%` }} />
        </div>
        {!job && localProgress?.phase === "encoding" && localProgress.remainingSec != null &&
          <p className="workflow-progress-eta">{t("Conversão: tempo restante estimado de ")}{formatElapsedClock(localProgress.remainingSec)}</p>}
      </div>}
      {frameProgress && <div className="workflow-frames" aria-label={t("Frames reportados pelo Colab para {0}", frameProgress.scope)}>
        <div><span>{t("Frames analisados · ")}{frameProgress.scope}</span><strong>{frameProgress.processed.toLocaleString(getAppLanguage())} <small>/ {frameProgress.total.toLocaleString(getAppLanguage())}</small></strong></div>
        <div><span>{t("Restantes nesta etapa")}</span><strong>{frameProgress.remaining.toLocaleString(getAppLanguage())}</strong></div>
        <p>{t("Contagem informada pelo Colab para esta etapa.")}</p>
      </div>}
      {!logOnly && <div className="workflow-steps">
        <ol className={`workflow-checkpoints${isLocal ? " workflow-checkpoints-local"
          : protocol === "forced_swim" ? " workflow-checkpoints-fst" : ""}`}>
          {steps.map((step, index) => {
            const Icon = (isLocal ? localIcons : icons)[index] ?? CloudDownload;
            const description = index === 1 && gpu ? gpu : step.description;
            return (
              <li key={step.title} className={`checkpoint checkpoint-${step.state}`} aria-current={step.state === "active" ? "step" : undefined}>
                <div className="checkpoint-path"><span className="checkpoint-icon">{step.state === "done" ? <Check size={20} /> : step.state === "failed" ? <CircleAlert size={20} /> : step.state === "active" ? <LoaderCircle size={20} className="animate-spin" /> : <Icon size={20} />}</span>{index < steps.length - 1 && <ArrowRight size={15} className="checkpoint-arrow" />}</div>
                <span className="checkpoint-number">{t("Etapa ")}{index + 1}</span>
                <strong>{t(step.title)}</strong>
                <p>{t(description)}</p>
                <small>{step.state === "done" ? t("Concluído") : step.state === "failed" ? t("Falhou nesta etapa") : step.state === "active" ? t("Em andamento") : t("Aguardando")}</small>
              </li>
            );
          })}
        </ol>
      </div>}
      {job && <div className="workflow-technical">
        <button type="button" className="button button-ghost" onClick={showTechnicalLog} disabled={loadingLog}>
          {loadingLog ? t("Carregando log…") : technicalLog === null ? t("Ver log técnico") : t("Atualizar log técnico")}
        </button>
        {technicalLog !== null && <details open className="workflow-log"><summary>{t("Saída técnica do runtime")}</summary><pre>{technicalLog}</pre></details>}
      </div>}
      <div className={`workflow-current ${warning ? "workflow-current-warning" : failed ? "workflow-current-error" : ""}`} role="status" aria-live="polite">
        {warning || failed ? <CircleAlert size={17} /> : active ? <LoaderCircle size={17} className="animate-spin" /> : <ScanSearch size={17} />}
        <span>{warning ? warning.message : failed ? displayAnalysisMessage(job?.error || localJob?.error || localError || (cancelled ? t("A análise foi cancelada.") : t("A execução foi interrompida.")))
          : isLocal && localJob ? localStatus ?? (succeeded ? t("Resultados locais prontos para revisão.") : localJob.state === "queued" ? t("Aguardando a execução local.") : t("Análise em andamento"))
          : job ? t(steps[stageIndex(job.stage, protocol)]?.title || "Análise em andamento")
          : (isLocal ? t(message) : displayAnalysisMessage(message)) || t("As etapas serão atualizadas durante a análise.")}</span>
      </div>
      {job ? (
        <details className="workflow-log">
          <summary>{t("Diário da execução")}</summary>
          {compactEvents.length > 0 && <ol aria-label={t("Eventos da análise")}>
            {[...compactEvents].reverse().map((event) => (
              <li key={event.id} className={event.status === "failed" ? "log-failed" : ""}>
                <time>{new Date(event.createdAt).toLocaleTimeString(getAppLanguage())}</time>
                <span className="log-dot" />
                <span>{t(event.message)}</span>
              </li>
            ))}
          </ol>}
        </details>
      ) : null}
    </section>
  );
}

import { t } from "../../i18n";
import {
  ChevronLeft,
  CheckCircle2,
  ChevronRight,
  Clock3,
  FlaskConical,
  Plus,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../store/AppStore";
import { Button } from "../../components/ui/Button";
import { ExperimentCardContent } from "./ExperimentCardContent";
import { cancelLocalJob } from "../local/api";

export function Dashboard() {
  const { experiments, navigate, openDemo, deleteExperiment, analysisActivity, openFieldDraft, localQueue } = useAppStore();
  const waitingJobs = localQueue.filter(job => job.state === "queued");
  const [queueError, setQueueError] = useState<string | null>(null);
  const [pendingDeletion, setPendingDeletion] = useState<{ id: string; title: string } | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const recentPanel=useRef<HTMLElement>(null);
  const [columns,setColumns]=useState(1);
  const pageSize=columns*2;
  useEffect(()=>{
    const panel=recentPanel.current;if(!panel)return;
    const resize=()=>{const next=Math.max(1,Math.min(3,Math.floor((panel.clientWidth-40+12)/(260+12))));setColumns(next);};
    resize();const observer=new ResizeObserver(resize);observer.observe(panel);
    return()=>observer.disconnect();
  },[]);
  const available = experiments.filter((experiment) => experiment.status === "review").length;
  const completed = experiments.filter((experiment) => experiment.status === "completed").length;
  const pageCount = Math.max(1, Math.ceil(experiments.length / pageSize));
  const visiblePage = Math.min(pageIndex, pageCount - 1);

  useEffect(() => {
    if (!pendingDeletion) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPendingDeletion(null);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [pendingDeletion]);

  const queuedDeletion = pendingDeletion && (experiments.some(experiment => experiment.id === pendingDeletion.id && experiment.localAnalysisSubmission)
    || localQueue.some(job => job.experimentId === pendingDeletion.id));
  const confirmDeletion = () => {
    if (!pendingDeletion) return;
    if (queuedDeletion) return;
    deleteExperiment(pendingDeletion.id);
    setPendingDeletion(null);
  };

  return (
    <>
      <div className="page dashboard-page">
      <section className="page-heading dashboard-heading">
        <div>
          <div className="eyebrow">{t("Laboratório local")}</div>
          <h1>{t("Seus experimentos")}</h1>
          <p>{t("Prepare e documente análises de Campo Aberto, Nado Forçado e Labirinto Radial com rastreabilidade.")}</p>
        </div>
        {openFieldDraft && <Button size="sm" variant="secondary"
          onClick={() => navigate({ name: "new-experiment", resumePreparation: true })}>{t("Retomar rascunho de Campo Aberto")}</Button>}
      </section>

      <section className="stats-grid" aria-label={t("Resumo dos experimentos")}>
        <article className="stat-card">
          <div className="stat-icon stat-icon-green"><FlaskConical size={20} /></div>
          <div><span>{t("Experimentos locais")}</span><strong>{experiments.length}</strong></div>
          <small>{t("neste dispositivo")}</small>
        </article>
        <article className="stat-card">
          <div className="stat-icon stat-icon-amber"><Clock3 size={20} /></div>
          <div><span>{t("Resultados disponíveis")}</span><strong>{available}</strong></div>
          <small>{available ? t("abra a Análise Completa") : t("nenhum resultado")}</small>
        </article>
        <article className="stat-card">
          <div className="stat-icon stat-icon-blue"><CheckCircle2 size={20} /></div>
          <div><span>{t("Análises concluídas")}</span><strong>{completed}</strong></div>
          <small>{t("neste dispositivo")}</small>
        </article>
      </section>

      {(localQueue.length > 0 || queueError) && <section className="panel local-queue-panel" aria-label={t("Fila de análises locais")}>
        <div className="panel-header compact"><h2>{t("Fila de análises locais")}</h2></div>
        {queueError && <p role="alert">{t(queueError)}</p>}
        <ol className="local-queue-list">
          {localQueue.map(job => {
            const experiment = experiments.find(item => item.id === job.experimentId);
            const title = experiment?.title ?? job.experimentId;
            const position = waitingJobs.findIndex(item => item.jobId === job.jobId) + 1;
            return <li key={job.jobId}>
              <div>
                {experiment ? <button type="button" className="text-button"
                  onClick={() => navigate({ name: "results", experimentId: experiment.id })}>{title}</button> : <strong>{title}</strong>}
                <small>{job.state === "queued" ? t("Na fila · posição {0}", position)
                  : job.report.phase ? t("Em andamento") : t(job.report.queueMessage ?? "Em andamento")}</small>
              </div>
              <Button type="button" size="sm" variant="secondary" aria-label={t("Cancelar análise de {0}", title)}
                onClick={() => {
                  setQueueError(null);
                  void cancelLocalJob(job.jobId).catch(error => setQueueError(String(error)));
                }}>{t("Cancelar")}</Button>
            </li>;
          })}
        </ol>
      </section>}

      <div className="dashboard-grid">
        <section ref={recentPanel} className="panel recent-panel">
          <div className="panel-header">
            <div><h2>{t("Experimentos recentes")}</h2><p>{t("Arquivos persistidos localmente neste navegador.")}</p></div>
            {experiments.length > 0 && <div className="experiment-header-actions"><button type="button" className="text-button" onClick={openDemo}><Sparkles size={14} />{t(" Demonstração")}</button>
            {pageCount > 1 && <div className="experiment-pagination" aria-label={t("Páginas de experimentos")}>
              <button type="button" aria-label={t("Página anterior")} disabled={visiblePage === 0} onClick={() => setPageIndex(visiblePage - 1)}><ChevronLeft size={16} /></button>
              <span>{visiblePage + 1} / {pageCount}</span>
              <button type="button" aria-label={t("Próxima página")} disabled={visiblePage >= pageCount - 1} onClick={() => setPageIndex(visiblePage + 1)}><ChevronRight size={16} /></button>
            </div>}</div>}
          </div>
          {experiments.length === 0 ? (
            <div className="empty-experiments">
              <div className="empty-illustration">
                <div className="arena-mini"><span /><span /><span /><span /><i /></div>
              </div>
              <h3>{t("Comece pelo primeiro experimento")}</h3>
              <p>{t("Importe um vídeo e configure a geometria do protocolo escolhido.")}</p>
              <div className="empty-actions">
                <Button icon={<Plus size={17} />} onClick={() => navigate({ name: "new-experiment" })}>{t("Criar experimento")}</Button>
                <Button variant="secondary" icon={<Sparkles size={17} />} onClick={openDemo}>{t("Explorar demonstração")}</Button>
              </div>
            </div>
          ) : (
            <div className="experiment-list" style={{gridTemplateColumns:`repeat(${columns}, minmax(0, 1fr))`}}>
              {experiments.slice(visiblePage * pageSize, visiblePage * pageSize + pageSize).map((experiment) => (
                <article
                  key={experiment.id}
                  className="experiment-row"
                  onClick={() => navigate({ name: "results", experimentId: experiment.id })}
                >
                  <ExperimentCardContent experiment={experiment} running={analysisActivity[experiment.id]?.starting} />
                  <button
                    className="icon-button"
                    title={t("Excluir experimento")}
                    onClick={(event) => {
                      event.stopPropagation();
                      setPendingDeletion({ id: experiment.id, title: experiment.title });
                    }}
                  ><Trash2 size={17} /></button>
                  <ChevronRight size={18} className="row-chevron" />
                </article>
              ))}
            </div>
          )}
        </section>

        <aside className="dashboard-side">
          <section className="panel workflow-card">
            <div className="panel-header compact"><div><h2>{t("Fluxo recomendado")}</h2><p>{t("Do vídeo ao resultado auditável.")}</p></div></div>
            <ol className="workflow-list">
              {[
                ["01", t("Configure"), t("Vídeo, sujeito e protocolo")],
                ["02", t("Configure"), t("Geometria própria de cada protocolo")],
                ["03", t("Analise"), t("Tracking e métricas")],
                ["04", t("Exporte"), t("Métricas e proveniência")],
              ].map(([number, title, description]) => (
                <li key={number}><span>{number}</span><div><strong>{title}</strong><small>{description}</small></div></li>
              ))}
            </ol>
          </section>
          <section className="integrity-card">
            <div className="integrity-icon"><ShieldCheck size={22} /></div>
            <div><h3>{t("Dados sob seu controle")}</h3><p>{t("Nenhum vídeo é enviado sem uma ação explícita. Correções não alteram o tracking bruto.")}</p></div>
          </section>
        </aside>
      </div>
      </div>
      {pendingDeletion && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPendingDeletion(null);
          }}
        >
          <section
            className="confirm-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-experiment-title"
            aria-describedby="delete-experiment-description"
          >
            <div className="confirm-modal-icon"><Trash2 size={20} /></div>
            <div>
              <h2 id="delete-experiment-title">{t("Excluir experimento?")}</h2>
              <p id="delete-experiment-description">
                {queuedDeletion ? t("Cancele a análise local deste experimento antes de excluí-lo.")
                  : <>{t("Tem certeza que deseja excluir ")}<strong>{pendingDeletion.title}</strong>{t("? O experimento será removido da lista local. Arquivos de análise e registros associados ainda podem permanecer no dispositivo.")}</>}
              </p>
            </div>
            <div className="confirm-modal-actions">
              <Button variant="secondary" onClick={() => setPendingDeletion(null)}>{t("Cancelar")}</Button>
              <Button variant="danger" icon={<Trash2 size={15} />} onClick={confirmDeletion}
                disabled={Boolean(queuedDeletion)}>{t("Excluir experimento")}</Button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}

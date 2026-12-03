import {
  ChevronLeft,
  CheckCircle2,
  ChevronRight,
  ClipboardCheck,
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
import { isTauriRuntime } from "../colab/connection";

export function Dashboard() {
  const { experiments, navigate, openDemo, deleteExperiment, analysisActivity } = useAppStore();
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

  const confirmDeletion = () => {
    if (!pendingDeletion) return;
    deleteExperiment(pendingDeletion.id);
    setPendingDeletion(null);
  };

  return (
    <>
      <div className="page dashboard-page">
      <section className="page-heading dashboard-heading">
        <div>
          <div className="eyebrow">Laboratório local</div>
          <h1>Seus experimentos</h1>
          <p>Prepare e documente análises de Campo Aberto, Nado Forçado e Labirinto Radial com rastreabilidade.</p>
        </div>
        <div className="dashboard-heading-actions">
          {isTauriRuntime() && <Button size="lg" variant="secondary" icon={<ClipboardCheck size={18} />}
            onClick={() => navigate({ name: "validation-collection" })}>Anotar conjunto de vídeos</Button>}
          <Button size="lg" icon={<Plus size={18} />} onClick={() => navigate({ name: "new-experiment" })}>
            Novo experimento
          </Button>
        </div>
      </section>

      <section className="stats-grid" aria-label="Resumo dos experimentos">
        <article className="stat-card">
          <div className="stat-icon stat-icon-green"><FlaskConical size={20} /></div>
          <div><span>Experimentos locais</span><strong>{experiments.length}</strong></div>
          <small>neste dispositivo</small>
        </article>
        <article className="stat-card">
          <div className="stat-icon stat-icon-amber"><Clock3 size={20} /></div>
          <div><span>Resultados disponíveis</span><strong>{available}</strong></div>
          <small>{available ? "abra a Análise Completa" : "nenhum resultado"}</small>
        </article>
        <article className="stat-card">
          <div className="stat-icon stat-icon-blue"><CheckCircle2 size={20} /></div>
          <div><span>Análises concluídas</span><strong>{completed}</strong></div>
          <small>neste dispositivo</small>
        </article>
      </section>

      <div className="dashboard-grid">
        <section ref={recentPanel} className="panel recent-panel">
          <div className="panel-header">
            <div><h2>Experimentos recentes</h2><p>Arquivos persistidos localmente neste navegador.</p></div>
            {experiments.length > 0 && <div className="experiment-header-actions"><button type="button" className="text-button" onClick={openDemo}><Sparkles size={14} /> Demonstração</button>
            {pageCount > 1 && <div className="experiment-pagination" aria-label="Páginas de experimentos">
              <button type="button" aria-label="Página anterior" disabled={visiblePage === 0} onClick={() => setPageIndex(visiblePage - 1)}><ChevronLeft size={16} /></button>
              <span>{visiblePage + 1} / {pageCount}</span>
              <button type="button" aria-label="Próxima página" disabled={visiblePage >= pageCount - 1} onClick={() => setPageIndex(visiblePage + 1)}><ChevronRight size={16} /></button>
            </div>}</div>}
          </div>
          {experiments.length === 0 ? (
            <div className="empty-experiments">
              <div className="empty-illustration">
                <div className="arena-mini"><span /><span /><span /><span /><i /></div>
              </div>
              <h3>Comece pelo primeiro experimento</h3>
              <p>Importe um vídeo e configure a geometria do protocolo escolhido.</p>
              <div className="empty-actions">
                <Button icon={<Plus size={17} />} onClick={() => navigate({ name: "new-experiment" })}>Criar experimento</Button>
                <Button variant="secondary" icon={<Sparkles size={17} />} onClick={openDemo}>Explorar demonstração</Button>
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
                    title="Excluir experimento"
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
            <div className="panel-header compact"><div><h2>Fluxo recomendado</h2><p>Do vídeo ao resultado auditável.</p></div></div>
            <ol className="workflow-list">
              {[
                ["01", "Configure", "Vídeo, sujeito e protocolo"],
                ["02", "Configure", "Geometria própria de cada protocolo"],
                ["03", "Analise", "Tracking e métricas"],
                ["04", "Exporte", "Métricas e proveniência"],
              ].map(([number, title, description]) => (
                <li key={number}><span>{number}</span><div><strong>{title}</strong><small>{description}</small></div></li>
              ))}
            </ol>
          </section>
          <section className="integrity-card">
            <div className="integrity-icon"><ShieldCheck size={22} /></div>
            <div><h3>Dados sob seu controle</h3><p>Nenhum vídeo é enviado sem uma ação explícita. Correções não alteram o tracking bruto.</p></div>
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
              <h2 id="delete-experiment-title">Excluir experimento?</h2>
              <p id="delete-experiment-description">
                Tem certeza que deseja excluir <strong>{pendingDeletion.title}</strong>? O experimento será removido da lista local. Arquivos de análise e registros associados ainda podem permanecer no dispositivo.
              </p>
            </div>
            <div className="confirm-modal-actions">
              <Button variant="secondary" onClick={() => setPendingDeletion(null)}>Cancelar</Button>
              <Button variant="danger" icon={<Trash2 size={15} />} onClick={confirmDeletion}>Excluir experimento</Button>
            </div>
          </section>
        </div>
      )}
    </>
  );
}

import { t } from "../i18n";
import { Activity, ChartNoAxesColumnIncreasing, CircleHelp, ExternalLink, FlaskConical, LayoutDashboard, LogOut, Plus, RefreshCw, Settings } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useAppStore } from "../store/AppStore";
import { BrandMark } from "./BrandMark";
import { WindowChrome } from "./WindowChrome";
import { cn } from "../lib/format";
import { COLAB_PROFILE_ID, isTauriRuntime, publishColabSummary, type OAuthProfileSummary } from "../features/colab/connection";
import type { AppRoute } from "../types";

const COLAB_HOME = "https://colab.research.google.com/";

function colabPlan(tier: string | null) {
  switch (tier) {
    case "SUBSCRIPTION_TIER_FREE": return t("Colab gratuito");
    case "SUBSCRIPTION_TIER_PRO": return "Colab Pro";
    case "SUBSCRIPTION_TIER_PRO_PLUS": return "Colab Pro+";
    default: return t("Plano indisponível");
  }
}

function ColabAccountIndicator({ summary }: { summary: OAuthProfileSummary }) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!indicatorRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const plan = colabPlan(summary.subscriptionTier);

  async function refresh() {
    setRefreshing(true);
    setError(null);
    try {
      publishColabSummary(await invoke<OAuthProfileSummary>("check_colab_eligibility", { profileId: COLAB_PROFILE_ID }));
    } catch (reason) {
      setError(typeof reason === "string" ? reason : reason instanceof Error ? reason.message : t("Não foi possível atualizar o plano."));
    } finally {
      setRefreshing(false);
    }
  }

  async function openColab() {
    if (!isTauriRuntime()) {
      window.open(COLAB_HOME, "_blank", "noopener,noreferrer");
      return;
    }
    try {
      await invoke("open_colab_home");
    } catch (reason) {
      setError(typeof reason === "string" ? reason : t("Não foi possível abrir o Colab."));
    }
  }

  return (
    <div className="topbar-colab" ref={indicatorRef}>
      <button type="button" className="topbar-colab-trigger" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? "topbar-colab-details" : undefined} onClick={() => { setOpen(value => !value); setError(null); }}>{t("Informações do Colab")}</button>
      {open && <div className="topbar-colab-popover" id="topbar-colab-details" role="dialog" aria-label={t("Assinatura do Colab")}>
        <strong>{summary.connected ? plan : t("Conta do Colab desconectada")}</strong>
        {summary.connected && <><dl>
          <div><dt>{t("Unidades totais")}</dt><dd>—</dd></div>
          <div><dt>{t("Unidades restantes")}</dt><dd>—</dd></div>
        </dl>
        <p>{t("A API oficial informa o plano, mas não fornece o total nem o saldo de unidades. Confira os valores atuais no Colab.")}</p></>}
        {summary.providerError && <p className="topbar-colab-error" role="alert">{summary.providerError}</p>}
        {error && <p className="topbar-colab-error" role="alert">{error}</p>}
        <div className="topbar-colab-actions">
          {summary.connected && <button type="button" disabled={refreshing} onClick={() => void refresh()}><RefreshCw size={13} className={refreshing ? "login-spinner" : undefined} /> {refreshing ? t("Atualizando…") : t("Atualizar plano")}</button>}
          <button type="button" onClick={() => void openColab()}>{t("Abrir Colab ")}<ExternalLink size={13} /></button>
        </div>
      </div>}
    </div>
  );
}

export function experimentsSidebarRoute(draftPreparationActive: boolean, runningAnalysisIds: string[]): AppRoute {
  if (runningAnalysisIds.length > 0) return { name: "results", experimentId: runningAnalysisIds[0] };
  if (draftPreparationActive) return { name: "new-experiment", resumePreparation: true };
  return { name: "dashboard" };
}

function isActive(routeName: string, current: string) {
  if (routeName === "dashboard") return current === "dashboard";
  if (routeName === "experiments") return ["new-experiment", "results"].includes(current);
  return current === routeName;
}

export function AppShell({ children, colabSummary, accountEmail, onLogout }: {
  children: ReactNode;
  colabSummary: OAuthProfileSummary;
  accountEmail: string | null;
  onLogout: () => Promise<void>;
}) {
  const { route, navigate, analysisActivity, draftPreparationActive, getExperiment } = useAppStore();
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    workspaceRef.current?.scrollTo(0, 0);
  }, [route]);
  const displayName = accountEmail || t("Pesquisador");
  const researcherInitials = displayName.trim().split(/\s+|@/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join("") || "P";
  const runningAnalysisIds = Object.entries(analysisActivity)
    .filter(([id, activity]) => activity.starting && getExperiment(id))
    .map(([id]) => id);
  const runningCount = runningAnalysisIds.length + Number(draftPreparationActive);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  const navItems = [
    { id: "dashboard", label: t("Visão geral"), icon: LayoutDashboard, action: () => navigate({ name: "dashboard" }) },
    { id: "experiments", label: t("Experimentos"), icon: FlaskConical, action: () => navigate(experimentsSidebarRoute(draftPreparationActive, runningAnalysisIds)) },
    { id: "charts", label: t("Gráficos"), icon: ChartNoAxesColumnIncreasing, action: () => navigate({ name: "charts" }) },
    { id: "about", label: t("Sobre"), icon: CircleHelp, action: () => navigate({ name: "about" }) },
  ];

  async function logout() {
    setLoggingOut(true);
    setLogoutError(null);
    try {
      await onLogout();
      setMenuOpen(false);
    } catch (error) {
      setLogoutError(typeof error === "string" ? error : error instanceof Error ? error.message : t("Não foi possível sair da conta."));
    } finally {
      setLoggingOut(false);
    }
  }

  const desktop = isTauriRuntime();
  const topbarInfo = <div className="topbar-info">
    <span>{t("Dados locais")}</span>
    <ColabAccountIndicator summary={colabSummary} />
  </div>;
  const newExperiment = <button type="button" className="topbar-new" onClick={() => navigate({ name: "new-experiment" })}>
    <Plus size={15} aria-hidden="true" />{t(" Novo experimento")}</button>;
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-row">
          <BrandMark size={26} />
        </div>

        <nav className="sidebar-nav" aria-label={t("Navegação principal")}>
          <div className="nav-section-label">Workspace</div>
          {navItems.map((item) => {
            const Icon = item.icon;
            const label = item.id === "experiments" && runningCount > 0
              ? t("{0} · abrir {1} em andamento ({2} {3})", item.label,
                runningAnalysisIds.length > 0 ? t("análise") : t("preparação do vídeo"), runningCount,
                runningCount === 1 ? t("processo") : t("processos"))
              : item.label;
            return (
              <button
                key={item.id}
                onClick={item.action}
                className={cn("nav-item", isActive(item.id, route.name) && "nav-item-active")}
                aria-label={label}
                aria-current={isActive(item.id, route.name) ? "page" : undefined}
                title={label}
              >
                <Icon size={18} strokeWidth={1.8} />
                <span>{item.label}</span>
                {item.id === "experiments" && runningCount > 0 && <span className="nav-analysis-indicator" aria-hidden="true"><Activity size={11} strokeWidth={2.5} /></span>}
              </button>
            );
          })}
        </nav>

        <div className="sidebar-footer" ref={menuRef}>
          <div id="profile-menu" className={cn("profile-menu", menuOpen && "profile-menu-open")} inert={!menuOpen}>
            <div className="profile-menu-identity" title={accountEmail ?? undefined}>{displayName}</div>
            {desktop && <button type="button" onClick={() => { navigate({ name: "validation-collection" }); setMenuOpen(false); }}>
              <FlaskConical size={16} />{t(" Anotar conjunto de vídeos")}</button>}
            <button type="button" onClick={() => { navigate({ name: "colab" }); setMenuOpen(false); }}>
              <Settings size={16} />{t(" Configurações")}</button>
            <button type="button" onClick={() => void logout()} disabled={loggingOut}>
              <LogOut size={16} /> {loggingOut ? t("Saindo…") : t("Logoff")}
            </button>
            {logoutError && <p className="profile-menu-error" role="alert">{logoutError}</p>}
          </div>
          <button
            type="button"
            className={cn("profile-trigger", menuOpen && "profile-trigger-active")}
            aria-label={t("Abrir menu do usuário")}
            aria-expanded={menuOpen}
            aria-controls="profile-menu"
            onClick={() => { setMenuOpen((open) => !open); setLogoutError(null); }}
          >
            <span className="profile-avatar">{researcherInitials}</span>
          </button>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          {desktop ? <WindowChrome leading={topbarInfo}>{newExperiment}</WindowChrome>
            : <div className="topbar-actions">{topbarInfo}{newExperiment}</div>}
        </header>
        <main className="main-content" ref={workspaceRef}>{children}</main>
      </div>
    </div>
  );
}

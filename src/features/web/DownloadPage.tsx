import { t } from "../../i18n";
import { useEffect, useState } from "react";
import { Download, LogIn } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "../../components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { fallbackDesktopRelease, fetchLatestDesktopRelease } from "./downloads";
import { ProjectCredits } from "../../components/ProjectCredits";
import { SoftwareCitation } from "../../components/SoftwareCitation";

function SystemIcon({ system }: { system: "mac" | "windows" | "linux" }) {
  if (system === "mac") return <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M16.4 3.1c.7-.9 1.2-2.1 1-3.1-1.1.1-2.5.8-3.3 1.7-.7.8-1.3 2-1.1 3.1 1.3.1 2.6-.6 3.4-1.7ZM20.5 17.3c-.5 1.1-.7 1.6-1.3 2.6-.9 1.4-2.1 3.2-3.7 3.2-1.4 0-1.7-.9-3.6-.9s-2.3.9-3.7.9c-1.5 0-2.7-1.6-3.6-3-2.5-3.9-2.8-8.4-1.3-10.7 1.1-1.7 2.7-2.7 4.3-2.7 1.6 0 2.6.9 3.9.9 1.2 0 2-.9 3.9-.9 1.4 0 2.9.8 4 2.1-3.5 1.9-3 6.9 1.1 8.5Z" />
  </svg>;
  if (system === "windows") return <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="m1 3 9-1.3v9.8H1V3Zm10.5-1.5L23 0v11.5H11.5v-10ZM1 13h9v9.3L1 21V13Zm10.5 0H23v11l-11.5-1.5V13Z" />
  </svg>;
  return <svg viewBox="0 0 32 32" aria-hidden="true">
    <path d="M11 11c-2 3-5 7-5 12 0 5 20 5 20 0 0-5-3-9-5-12 1-9-11-9-10 0Z" fill="currentColor" />
    <ellipse cx="16" cy="21" rx="6.5" ry="7" fill="#1a1f25" />
    <ellipse cx="13.5" cy="10" rx="2" ry="3" fill="#1a1f25" /><ellipse cx="18.5" cy="10" rx="2" ry="3" fill="#1a1f25" />
    <circle cx="14" cy="10" r=".8" fill="currentColor" /><circle cx="18" cy="10" r=".8" fill="currentColor" />
    <path d="m12 14 4-2 4 2-4 3-4-3ZM9 23l-6 4 8 2 2-4-4-2Zm14 0 6 4-8 2-2-4 4-2Z" fill="currentColor" />
  </svg>;
}

export function DownloadPage() {
  const [macChip, setMacChip] = useState("silicon");
  const [release, setRelease] = useState(fallbackDesktopRelease);
  useEffect(() => {
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      const timeout = window.setTimeout(() => request.abort(), 5000);
      void fetchLatestDesktopRelease(request.signal).then(current => {
        if (request.signal.aborted) return;
        setRelease(current);
      }).catch(() => {
        // Keep the current links if GitHub cannot provide a complete release.
      }).finally(() => window.clearTimeout(timeout));
    };
    const onVisibility = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  return <div className="download-page">
    <a className="download-skip" href="#downloads">{t("Ir para downloads")}</a>
    <header className="download-header">
      <a className="download-brand" href="#" aria-label={t("Behavior Tracker, página inicial")}>
        <img src="/RatLogo_white.png" alt="" width="40" height="40" />
        <span>Behavior Tracker</span>
      </a>
      <a className="download-login" href="#/login"><LogIn size={18} aria-hidden="true" /><span>{t("Entrar")}</span></a>
    </header>
    <main id="downloads" className="download-main">
      <div className="download-intro">
        <div className="download-logo"><img src="/RatLogo_white.png" alt={t("Logo do Behavior Tracker")} width="112" height="112" /></div>
        <p className="download-eyebrow">Behavior Tracker · Desktop</p>
        <h1>{t("Software para pesquisa")}</h1>
        <p className="download-description">{t("Ferramenta para análise comportamental de roedores.")}<br />{t("Selecione o instalador compatível com seu sistema operacional.")}</p>
      </div>
      <div className="download-platforms" aria-label={t("Instaladores por sistema operacional")}>
        <Card className="download-card">
          <CardHeader className="download-card-heading">
            <span className="download-system-icon"><SystemIcon system="mac" /></span>
            <CardTitle><h2>macOS</h2><p>{t("Escolha o chip do seu Mac")}</p></CardTitle>
          </CardHeader>
          <CardContent className="download-card-body">
            <Tabs value={macChip} onValueChange={setMacChip} className="download-mac-tabs">
              <TabsList className="download-chip-tabs" aria-label={t("Processador do Mac")}>
                <TabsTrigger value="silicon">Apple Silicon</TabsTrigger>
                <TabsTrigger value="intel">Intel</TabsTrigger>
              </TabsList>
              {(["silicon", "intel"] as const).map(chip => <TabsContent key={chip} value={chip}>
                <a className="download-button" href={release.installers[chip === "intel" ? "mac-intel" : "mac-silicon"]}
                  aria-label={t("Baixar para macOS {0}", chip === "intel" ? "Intel" : "Apple Silicon")}>
                  <Download size={17} aria-hidden="true" />{t("Baixar para Mac")}<span>.dmg</span>
                </a>
              </TabsContent>)}
            </Tabs>
            <p className="download-card-note">{t("Veja o chip em ")}<strong>{t(" → Sobre Este Mac")}</strong>.</p>
          </CardContent>
        </Card>
        <Card className="download-card">
          <CardHeader className="download-card-heading">
            <span className="download-system-icon"><SystemIcon system="windows" /></span>
            <CardTitle><h2>Windows</h2><p>{t("Para computadores de 64 bits")}</p></CardTitle>
          </CardHeader>
          <CardContent className="download-card-body">
            <div className="download-format">{t("Instalador para Windows ")}<span>x64</span></div>
            <a className="download-button" href={release.installers.windows} aria-label={t("Baixar para Windows x64")}>
              <Download size={17} aria-hidden="true" />{t("Baixar para Windows")}<span>.exe</span>
            </a>
            <p className="download-card-note">{t("Instale e abra o aplicativo no seu computador.")}</p>
          </CardContent>
        </Card>
        <Card className="download-card">
          <CardHeader className="download-card-heading">
            <span className="download-system-icon"><SystemIcon system="linux" /></span>
            <CardTitle><h2>Linux</h2><p>{t("Para distribuições de 64 bits")}</p></CardTitle>
          </CardHeader>
          <CardContent className="download-card-body">
            <div className="download-format">{t("Aplicativo para Linux ")}<span>x64</span></div>
            <a className="download-button" href={release.installers["linux-appimage"]} aria-label={t("Baixar para Linux x64 AppImage")}>
              <Download size={17} aria-hidden="true" />{t("Baixar para Linux")}<span>.AppImage</span>
            </a>
            <p className="download-card-note">{t("Ubuntu ou Debian? ")}<a href={release.installers["linux-deb"]}>{t("Baixar .deb")}</a></p>
          </CardContent>
        </Card>
      </div>
      <p className="download-release"><span>{t("Versão para download ")}{release.version}</span><span aria-hidden="true">·</span><a href={release.releaseUrl} target="_blank" rel="noopener noreferrer">{t("Notas da versão")}</a></p>
      <ProjectCredits showAuthorRoles={false} showYuriAcknowledgment={false}>
        <div className="download-institutions" role="group" aria-label={t("Instituições")}>
          <span className="download-institution download-institution-ufpel"><img src="/ufpel.png" alt="Universidade Federal de Pelotas (UFPel)" width="72" height="72" /></span>
          <span className="download-institution"><img src="/neurocell.png" alt="NeuroCell" width="168" height="56" /></span>
          <span className="download-institution download-institution-neurolab"><img src="/neurolab.png" alt="NeuroLab" width="192" height="192" /></span>
        </div>
      </ProjectCredits>
      <SoftwareCitation />
    </main>
    <footer className="download-footer">
      <span>{t("Análise comportamental de roedores")}</span>
      <nav aria-label={t("Documentos legais")}><a href="/privacy/">{t("Privacidade")}</a><a href="/terms/">{t("Termos de serviço")}</a></nav>
    </footer>
  </div>;
}

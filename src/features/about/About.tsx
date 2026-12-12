import { t } from "../../i18n";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../colab/connection";
import { version as packageVersion } from "../../../package.json";
import { ProjectCredits } from "../../components/ProjectCredits";
import { SoftwareCitation } from "../../components/SoftwareCitation";

export function About() {
  const [version, setVersion] = useState(packageVersion);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    void invoke<{ app_version: string }>("app_info")
      .then((info) => {
        if (active && info.app_version) setVersion(info.app_version);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  return (
    <div className="page narrow-page about-page">
      <header className="about-intro">
        <div className="about-intro-copy">
          <span className="about-overline">{t("SOBRE")}</span>
          <h1>Behavior Tracker</h1>
          <p>{t("Aplicativo para organização de experimentos e análise de comportamento animal em vídeo.")}</p>
          <div className="about-version"><span>{t("Versão em execução")}</span><strong>{version}</strong></div>
        </div>
        <div className="about-intro-mark">
          <img src="/RatLogo_white.png" alt={t("Logo do Behavior Tracker")} />
        </div>
      </header>

      <ProjectCredits />

      <div className="about-institutions" role="group" aria-label={t("Instituições")}>
        <div className="about-logo-frame"><img className="about-logo-neurolab" src="/neurolab.png" alt="NeuraLab" /></div>
        <div className="about-logo-frame"><img className="about-logo-neurocell" src="/neurocell.png" alt={t("Laboratório Neurocell")} /></div>
        <div className="about-logo-frame"><img className="about-logo-ufpel" src="/ufpel.png" alt="Universidade Federal de Pelotas (UFPel)" /></div>
      </div>

      <SoftwareCitation />
    </div>
  );
}

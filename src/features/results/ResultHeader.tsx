import { t } from "../../i18n";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import type { Experiment } from "../../types";

const protocolLabels = { open_field: "Campo Aberto", forced_swim: "Nado Forçado", radial_arm_maze: "Labirinto Radial" };

export function resultProtocolLabel(protocol: Experiment["testType"]) {
  return t(protocolLabels[protocol ?? "open_field"]);
}

export function ResultHeader({ experiment, description, onBack, actions }: {
  experiment: Experiment;
  description: string;
  onBack: () => void;
  actions?: ReactNode;
}) {
  return <>
    <button type="button" className="back-link" onClick={onBack}><ArrowLeft size={16}/>{t(" Experimentos")}</button>
    <section className="page-heading results-heading">
      <div><div className="eyebrow">{t("Resultados · ")}{resultProtocolLabel(experiment.testType)}</div>
        <h1>{experiment.title}</h1><p>{description}</p></div>
      {actions && <div className="results-actions">{actions}</div>}
    </section>
  </>;
}

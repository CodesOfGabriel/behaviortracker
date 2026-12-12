import { t } from "../../i18n";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../../components/ui/card";

export type SummaryMetric = {
  label: string;
  value: ReactNode;
  detail: string;
  icon: LucideIcon;
  tone: "distance" | "speed" | "center-time" | "entries";
};

export function ResultSummary({ metrics, extraMetric, analysisInfo, children }: {
  metrics: SummaryMetric[];
  extraMetric?: ReactNode;
  analysisInfo: ReactNode;
  children?: ReactNode;
}) {
  return <div className="result-summary" aria-label={t("Indicadores da execução selecionada")}>
    <section className={`metric-grid${extraMetric ? " metric-grid-with-extra" : ""}`} aria-label={t("Principais métricas")}>
      {metrics.map(({ label, value, detail, icon: Icon, tone }) => <article key={label} className="metric-card">
        <div className={`metric-icon ${tone}`}><Icon size={20} aria-hidden="true"/></div>
        <span>{label}</span><strong>{value ?? t("Não mensurável")}</strong><small>{detail}</small>
      </article>)}
      {extraMetric}
    </section>
    {analysisInfo}
    {children}
  </div>;
}

export function SummaryDetailCard({ title, description, control, children }: {
  title: string;
  description?: string;
  control?: ReactNode;
  children: ReactNode;
}) {
  return <Card className="summary-detail-card">
    <CardHeader className={control ? "summary-detail-header-controls" : undefined}>
      <div><CardTitle><h2>{title}</h2></CardTitle>
        {description && <CardDescription>{description}</CardDescription>}</div>
      {control}
    </CardHeader>
    <CardContent>{children}</CardContent>
  </Card>;
}

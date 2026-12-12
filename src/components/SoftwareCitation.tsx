import { t } from "../i18n";
import { scientificPublication, scientificReference } from "../lib/scientific-publication";

export function SoftwareCitation() {
  return <section className="software-citation" aria-labelledby="software-citation-title">
    <h2 id="software-citation-title">{t("Publicação científica")}</h2>
    <p className="software-citation-meta">{t("Versão científica arquivada: ")}<strong>{scientificPublication.version}</strong>
      <span aria-hidden="true"> · </span>
      Release: <time dateTime={scientificPublication.releasedAt}>{scientificPublication.displayDate}</time>
    </p>
    <blockquote>
      <p>{scientificReference} <a href={scientificPublication.url} target="_blank" rel="noopener noreferrer">{scientificPublication.url}</a></p>
    </blockquote>
  </section>;
}

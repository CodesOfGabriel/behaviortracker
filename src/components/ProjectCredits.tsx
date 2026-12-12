import { t } from "../i18n";
import type { ReactNode } from "react";

const authors = [
  { name: "Gabriel Silva Santos", role: "Criador, primeiro autor e desenvolvedor principal" },
  { name: "Thiago Alves Vargas", role: "Coautor, responsável pela metodologia científica" },
  { name: "Fermina Francesca Alves Vargas", role: "Coautora, contribuição com dados de pesquisa" },
];

export function ProjectCredits({ children, showAuthorRoles = true, showYuriAcknowledgment = true }: {
  children?: ReactNode;
  showAuthorRoles?: boolean;
  showYuriAcknowledgment?: boolean;
}) {
  return <div className="project-credits">
    <section className="project-authorship" aria-labelledby="project-authors-title">
      <h2 id="project-authors-title">{t("Autoria")}</h2>
      <ol className="project-credit-list" role="list">
        {authors.map(({ name, role }) => <li key={name}>
          <p>{name}</p>
          {showAuthorRoles && <span>{t(role)}</span>}
        </li>)}
      </ol>
    </section>

    <section className="project-acknowledgements" aria-labelledby="project-acknowledgements-title">
      <h2 id="project-acknowledgements-title">{t("Agradecimentos")}</h2>
      <div>
        <ul className="project-credit-list" role="list">
          <li>
            <p>NeuraLab</p>
            <span>{t("Coordenado pela Profa. Bruna Ferrari Deniz.")}</span>
          </li>
          <li>
            <p>Neurocell</p>
            <span>{t("Coordenado pela Profa. Izabel Cristina Custodio de Souza.")}</span>
          </li>
          {showYuriAcknowledgment && <li className="project-credit-contribution">
            <p>Yuri Beno, PhD{" · "}
              <a className="project-credit-affiliation" href="https://www.linkedin.com/school/11894/" target="_blank" rel="noopener noreferrer">La Trobe University</a>
            </p>
            <span>{t("Por explorar a fundo a análise comportamental em vídeo e compartilhar os fundamentos matemáticos que ajudaram a desenvolver este aplicativo.")}</span>
          </li>}
        </ul>
        {children}
      </div>
    </section>
  </div>;
}

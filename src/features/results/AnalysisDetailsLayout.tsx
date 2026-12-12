import { t } from "../../i18n";
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Maximize, Minimize, Video } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "../../components/ui/card";

export function AnalysisDetailsLayout({video,children,className=""}:{video:ReactNode;children:ReactNode;className?:string}) {
  return <div className={`analysis-details-grid ${className}`}>
    <div className="analysis-details-video-column">{video}</div>
    <aside className="analysis-details-charts-column" aria-label={t("Gráficos e resultados da análise")}>{children}</aside>
  </div>;
}
export function DetailsVideoCard({children,description=t("Reprodução sincronizada com os resultados.")}:{children:ReactNode;description?:string}) {
  return <Card className="details-video-card"><CardHeader><CardTitle className="details-card-title"><Video size={16}/>{t("Vídeo da análise")}</CardTitle>
    <CardDescription>{description}</CardDescription></CardHeader><CardContent>{children}</CardContent></Card>;
}

export function DetailsVideoStage({ children, className, style, canExpand }: {
  children: ReactNode;
  className: string;
  style?: CSSProperties;
  canExpand: boolean;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === stage.current);
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  async function toggleFullscreen() {
    const player = stage.current;
    if (!player) return;
    setError("");
    try {
      if (document.fullscreenElement === player) await document.exitFullscreen();
      else await player.requestFullscreen();
    } catch {
      setError(t("Não foi possível alternar a tela cheia do vídeo."));
    }
  }

  const label = fullscreen ? t("Sair da tela cheia") : t("Tela cheia");
  return <div ref={stage} className={`details-video-stage ${className}`} style={style}>
    {children}
    {canExpand && <Button type="button" variant="secondary" size="sm" className="details-fullscreen-button"
      title={label} aria-label={label} onClick={() => void toggleFullscreen()}
      icon={fullscreen ? <Minimize size={16} aria-hidden="true" /> : <Maximize size={16} aria-hidden="true" />} />}
    {error && <p className="details-fullscreen-error" role="status">{error}</p>}
  </div>;
}

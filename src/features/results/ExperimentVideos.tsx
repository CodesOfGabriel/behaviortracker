import { t } from "../../i18n";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Film, FolderOpen, Play, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/Button";
import { sessionCache } from "../../lib/session-cache";
import type { Experiment } from "../../types";
import { loadColabVideo, rebuildColabActivityVideo } from "../colab/analysis";
import { loadLocalAuditVideo } from "../local/api";
import { runLabel, useExperimentRuns, type ExperimentRun } from "./experiment-runs";

type SavedVideo = { url: string; fileName: string; title: string };
type RunVideos = { videos: SavedVideo[]; message: string | null; needsUpdate: boolean };
type Playback = { video: SavedVideo; label: string; poster?: string; trigger: HTMLButtonElement };

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const thumbnailQueue: Array<() => void> = [];
let activeThumbnails = 0;

function loadThumbnail(fileName: string) {
  return new Promise<string>((resolve, reject) => {
    const start = () => {
      activeThumbnails++;
      void invoke<string>("get_result_video_thumbnail", { fileName }).then(resolve, reject).finally(() => {
        activeThumbnails--;
        thumbnailQueue.shift()?.();
      });
    };
    if (activeThumbnails < 3) start();
    else thumbnailQueue.push(start);
  });
}

function savedVideo(path: string, url: string, title: string): SavedVideo {
  return { url, title, fileName: path.split(/[\\/]/).at(-1) ?? path };
}

async function localVideos(jobId: string, render = false): Promise<RunVideos> {
  const artifact = await loadLocalAuditVideo(jobId, render);
  return {
    videos: artifact.videoPath && artifact.videoUrl
      ? [savedVideo(artifact.videoPath, artifact.videoUrl, "Vídeo de auditoria")] : [],
    message: artifact.videoError,
    needsUpdate: artifact.needsRefresh ?? false,
  };
}

async function colabVideos(jobId: string, refreshed = false): Promise<RunVideos> {
  const artifact = await loadColabVideo(jobId);
  const videos: SavedVideo[] = [];
  if (artifact.videoPath && artifact.videoUrl) {
    const url = refreshed ? artifact.videoUrl + `?v=${Date.now()}` : artifact.videoUrl;
    const title = artifact.videoPath.endsWith("-dlc-activity.mp4") ? "Vídeo atualizado" : "Vídeo anotado";
    videos.push(savedVideo(artifact.videoPath, url, title));
  }
  if (artifact.previousVideoPath) {
    videos.push(savedVideo(artifact.previousVideoPath, convertFileSrc(artifact.previousVideoPath), "Versão inicial do Colab"));
  }
  return { videos, message: artifact.videoError, needsUpdate: artifact.needsActivityRebuild ?? false };
}

function VideoCard({ video, label, onPlay, action, updating }: {
  video: SavedVideo;
  label: string;
  onPlay: (selection: Playback) => void;
  action?: ReactNode;
  updating?: boolean;
}) {
  const cover = useRef<HTMLButtonElement>(null);
  const [poster, setPoster] = useState<string>();
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const load = () => {
      // Deduplicate in-flight requests. Refresh on remount so the native cache
      // can detect an MP4 that was replaced outside this tab.
      void sessionCache.read(["video-poster", video.url], () => loadThumbnail(video.fileName), true)
        .then(path => { if (live) setPoster(convertFileSrc(path)); })
        .catch(() => { if (live) setPoster(undefined); });
    };
    const target = cover.current;
    if (target && typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        load();
      }, { rootMargin: "160px" });
      observer.observe(target);
      return () => { live = false; observer.disconnect(); };
    }
    load();
    return () => { live = false; };
  }, [video.fileName, video.url]);

  async function revealFile() {
    setLocating(true);
    setLocationError(null);
    try {
      await invoke("reveal_result_video", { fileName: video.fileName });
    } catch (error) {
      setLocationError(errorMessage(error));
    } finally {
      setLocating(false);
    }
  }

  return <article className="video-gallery-card">
    <button type="button" ref={cover} className="video-gallery-cover" aria-label={t("Reproduzir {0} · {1}", t(video.title), label)}
      onClick={event => onPlay({ video, label, poster, trigger: event.currentTarget })}>
      {poster && <img src={poster} alt="" decoding="async" loading="lazy" onError={() => setPoster(undefined)} />}
      <span className="video-gallery-play" aria-hidden="true"><Play size={22} fill="currentColor" /></span>
    </button>
    <div className="video-gallery-card-body">
      <h3>{t(video.title)}</h3>
      <p>{label}</p>
      <div className="video-gallery-card-actions">
        <Button variant="ghost" size="sm" icon={<FolderOpen size={14} aria-hidden="true" />} disabled={updating}
          loading={locating} onClick={() => void revealFile()}>{t("Localizar arquivo")}</Button>
        {action}
      </div>
      {locationError && <p role="alert">{locationError}</p>}
    </div>
  </article>;
}

function RunVideoCards({ experiment, run, onPlay }: {
  experiment: Experiment;
  run: ExperimentRun;
  onPlay: (selection: Playback) => void;
}) {
  const { engine, jobId } = run;
  const colabUpdatedAt = run.colab?.updatedAt;
  const [artifact, setArtifact] = useState<RunVideos>();
  const [error, setError] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);
  const [retry, setRetry] = useState(0);
  const request = useRef(0);
  const label = runLabel(run);
  const local = engine === "opencv";

  useEffect(() => {
    const version = ++request.current;
    setError(null);
    void (local ? localVideos(jobId) : colabVideos(jobId))
      .then(item => { if (request.current === version) setArtifact(item); })
      .catch(reason => { if (request.current === version) setError(errorMessage(reason)); });
    return () => { request.current++; };
  }, [local, jobId, colabUpdatedAt, retry]);

  async function update() {
    const version = ++request.current;
    setUpdating(true);
    setError(null);
    try {
      let item: RunVideos;
      if (local) item = await localVideos(jobId, true);
      else {
        if (experiment.testType !== "open_field") return;
        await rebuildColabActivityVideo(experiment.id, jobId, experiment.arena, experiment.video);
        item = await colabVideos(jobId, true);
      }
      if (!item.videos.length) throw new Error(item.message ?? t("O MP4 atualizado não ficou disponível."));
      if (request.current === version) setArtifact(item);
    } catch (error) {
      if (request.current === version) setError(errorMessage(error));
    } finally {
      setUpdating(false);
    }
  }

  const hasVideo = !!artifact?.videos.length;
  const canUpdate = local || (experiment.testType === "open_field" && artifact?.needsUpdate);
  const updateButton = (hasVideo || artifact) && canUpdate
    ? <Button variant="ghost" size="sm" loading={updating} onClick={() => void update()}>
      {updating ? t("Renderizando…") : hasVideo || !local ? t("Atualizar MP4") : t("Gerar MP4")}
    </Button> : null;

  if (!artifact?.videos.length) return <article className="video-gallery-card video-gallery-unavailable">
    <div className="video-gallery-unavailable-cover" aria-hidden="true"><Film size={26} /></div>
    <div className="video-gallery-card-body">
      <h3>{error || artifact ? t("Vídeo indisponível") : t("Consultando vídeo…")}</h3>
      <p>{label}</p>
      {(error || artifact) && <p role={error ? "alert" : undefined}>{error ?? artifact?.message ?? t("Esta execução ainda não tem um MP4 salvo.")}</p>}
      {updateButton ?? (error && <Button variant="ghost" size="sm" onClick={() => setRetry(value => value + 1)}>{t("Tentar novamente")}</Button>)}
    </div>
  </article>;

  return artifact.videos.map((video, index) => <VideoCard key={video.url} video={video} label={label} onPlay={onPlay} updating={updating}
    action={index === 0 && <>{updateButton}{error && <p role="alert">{error}</p>}</>} />);
}

export function ExperimentVideos({ experiment }: { experiment: Experiment }) {
  const { runs, loading, error } = useExperimentRuns(experiment);
  const dialog = useRef<HTMLDialogElement>(null);
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [playbackError, setPlaybackError] = useState(false);

  function play(selection: Playback) {
    setPlaybackError(false);
    setPlayback(selection);
    dialog.current?.showModal?.();
  }

  function closePlayback() {
    playback?.trigger.focus({ preventScroll: true });
    setPlayback(null);
  }

  return <div className="experiment-videos" aria-label={t("Vídeos das análises do experimento")}>
    <header className="video-gallery-heading">
      <h2>{t("Vídeos do experimento")}</h2>
      {!loading && runs.length > 0 && <p>{runs.length} {runs.length === 1 ? t("execução") : t("execuções")}</p>}
    </header>
    {loading && <p role="status">{t("Carregando histórico de vídeos…")}</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && !runs.length && <section className="panel protocol-result-panel"><p>{t("Nenhuma análise concluída neste experimento.")}</p></section>}
    <div className="video-gallery-grid">
      {runs.map(run => <RunVideoCards key={run.key} experiment={experiment} run={run} onPlay={play} />)}
    </div>
    <dialog ref={dialog} className="video-gallery-dialog" aria-label={t("Reprodução do vídeo")} onClose={closePlayback}>
      {playback && <>
        <header>
          <div><h3>{t(playback.video.title)}</h3><p>{playback.label}</p></div>
          <Button type="button" variant="ghost" size="sm" aria-label={t("Fechar vídeo")} onClick={() => dialog.current?.close()}><X size={19} /></Button>
        </header>
        <video key={playback.video.url} src={playback.video.url} poster={playback.poster} controls playsInline autoPlay
          preload="auto" aria-label={`MP4 ${playback.label}`} onError={() => setPlaybackError(true)} />
        {playbackError && <p role="alert">{t("O player não conseguiu reproduzir este MP4. Volte à galeria para localizar o arquivo ou atualizar o vídeo.")}</p>}
      </>}
    </dialog>
  </div>;
}

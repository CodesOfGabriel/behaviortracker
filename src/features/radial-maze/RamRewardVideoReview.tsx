import { t } from "../../i18n";
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { formatElapsedClock } from "../../lib/format";
import type { RamRewardMoment } from "../../lib/radial-maze/rewards";
import { useVideoFrameTime } from "../../lib/useVideoFrameTime";
import { trackingFrameAt } from "../../lib/video-frame";
import { arenaVideoTransform } from "../../lib/arena-motion";
import { useAppStore } from "../../store/AppStore";
import type { ArmId, PoseSample, RadialMazeExperiment, RamRewardRemoval } from "../../types";
import { loadStagedVideo } from "../colab/analysis";
import { stageLocalOriginal } from "../local/api";
import { EventTimeline, timelinePercent } from "../results/EventTimeline";

export function formatRamEventTime(seconds: number) {
  const milliseconds = Math.max(0, Math.round(seconds * 1000));
  return `${formatElapsedClock(milliseconds / 1000)},${String(milliseconds % 1000).padStart(3, "0")}`;
}

export function RamRewardTimeline({ duration, moments, time, onSeek, selectedPot, onSelect }: {
  duration: number;
  moments: RamRewardMoment[];
  time?: number;
  onSeek?: (second: number) => void;
  selectedPot?: ArmId;
  onSelect: (moment: RamRewardMoment) => void;
}) {
  return <EventTimeline label={t("Linha do tempo das recompensas")} duration={duration} time={time} onSeek={onSeek}
    seekLabel="Posição no vídeo das recompensas" legend={<span className="ram-reward-legend">
      <span>{t("Sugestão")}</span><span>{t("Confirmada")}</span>
    </span>}>
    {moments.map(moment => {
      const label = t("Pote P{0} · {1}", moment.potId, moment.confirmed ? t("Retirada confirmada") : t("Sugestão de retirada"));
      const start = timelinePercent(moment.startSec, duration), end = timelinePercent(moment.endSec, duration);
      const interval = moment.confirmed ? formatRamEventTime(moment.endSec)
        : `${formatRamEventTime(moment.startSec)} – ${formatRamEventTime(moment.endSec)}`;
      return <span key={moment.potId}>
        {!moment.confirmed && <span className="behavior-segment ram-reward-interval" aria-hidden="true"
          style={{ left: `${start}%`, width: `${end - start}%` }}/>}
        <button type="button" className={`behavior-peak ram-reward-marker ${moment.confirmed ? "confirmed" : "suggested"}`}
          style={{ left: `${end}%` }} aria-label={`${label} · ${interval}`} title={`${label} · ${interval}`}
          aria-pressed={selectedPot === undefined ? undefined : selectedPot === moment.potId}
          onClick={() => onSelect(moment)}/>
      </span>;
    })}
  </EventTimeline>;
}

export const ramRewardReviewStart = (moment: RamRewardMoment) => moment.confirmed ? moment.startSec : Math.max(0, moment.startSec - .5);

export function RamRewardVideoReview({ experiment, jobId, videoSha256, samples, initialPot, startSec, moments, pending, assessmentError }: {
  experiment: RadialMazeExperiment;
  jobId: string;
  videoSha256: string;
  samples?: readonly PoseSample[];
  initialPot?: ArmId;
  startSec: number;
  moments: RamRewardMoment[];
  pending?: boolean;
  assessmentError?: string;
}) {
  const { updateRadialMazeExperiment } = useAppStore();
  const playerRef = useRef<HTMLVideoElement>(null);
  const requestedTime = useRef(startSec);
  const fileRef = useRef<HTMLInputElement>(null);
  const [pot, setPot] = useState(initialPot?.toString() ?? "");
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [paused, setPaused] = useState(true);
  const [seekTime, setSeekTime] = useState(startSec);
  const { time, readPresentedTime } = useVideoFrameTime(playerRef, videoUrl);
  const sample = samples && trackingFrameAt(samples, time, experiment.video.fps ?? 25);
  const baited = experiment.geometry.arms.filter(arm => arm.baited);
  const selectedPot = baited.find(arm => String(arm.id) === pot);
  const confirmed = moments.find(moment => moment.confirmed && moment.potId === selectedPot?.id);

  const proposals = moments.filter(moment => !moment.confirmed);
  const proposalIndex = proposals.findIndex(moment => moment.potId === selectedPot?.id);

  async function loadOriginal(file?: File) {
    const media = await stageLocalOriginal(experiment.id, { ...experiment.video, sha256: videoSha256 }, file, () => {});
    if (!media) return null;
    if (media.originalSha256 !== videoSha256) throw new Error(t("O arquivo não corresponde ao vídeo desta execução."));
    return loadStagedVideo(experiment.id, media.uploadId);
  }

  useEffect(() => {
    let live = true;
    void loadOriginal().then(url => { if (live) setVideoUrl(url); })
      .catch(reason => { if (live) setError(String(reason)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [experiment.id, experiment.video, videoSha256]);

  async function attach(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setLoading(true); setError("");
    try { setVideoUrl(await loadOriginal(file)); }
    catch (reason) { setError(String(reason)); }
    finally { setLoading(false); }
  }

  function seek(seconds: number) {
    requestedTime.current = seconds;
    setSeekTime(seconds);
    const player = playerRef.current;
    if (!player || !Number.isFinite(player.duration)) return;
    player.pause();
    player.currentTime = Math.min(Math.max(0, seconds), Math.max(0, player.duration - .001));
  }

  function selectMoment(moment: RamRewardMoment) {
    setPot(String(moment.potId));
    seek(ramRewardReviewStart(moment));
  }

  function confirm() {
    const timestampSec = readPresentedTime();
    if (!playerRef.current?.paused || !selectedPot || timestampSec === null || !Number.isFinite(timestampSec)
      || timestampSec < 0 || timestampSec >= experiment.video.durationSec) return;
    const removal: RamRewardRemoval = { potId: selectedPot.id, timestampSec, source: "manual_video_review",
      videoSha256, runId: jobId, geometryRevision: experiment.geometry.revision, recordedAt: new Date().toISOString() };
    updateRadialMazeExperiment(experiment.id, current => ({ rewardRemovals: [...(current.rewardRemovals ?? []), removal] }));
  }

  return <section className="panel ram-reward-studio" aria-label={t("Revisar retirada de recompensa")}>
    <h2>{t("Retirada de recompensas")}</h2>
    <input ref={fileRef} type="file" className="sr-only" accept="video/*,.mov" onChange={event => void attach(event)}/>
    <div className="behavior-studio-grid">
    <div className="behavior-video-column">
    {loading && <p role="status">{t("Abrindo o vídeo original…")}</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && !videoUrl && <Button type="button" variant="secondary" onClick={() => fileRef.current?.click()}>{t("Selecionar vídeo original")}</Button>}
    {videoUrl && <>
      <div className="tracking-details-player">
        <video ref={playerRef} src={videoUrl} controls playsInline preload="auto" aria-label={t("Vídeo original para revisar a recompensa")}
          onLoadedMetadata={() => seek(requestedTime.current)} onPlay={() => setPaused(false)} onPause={() => setPaused(true)}
          onError={() => { setError(t("Não foi possível reproduzir o vídeo original.")); setVideoUrl(null); }}/>
        <svg viewBox={`0 0 ${experiment.video.width} ${experiment.video.height}`} aria-hidden="true">
          <g transform={arenaVideoTransform(sample)}>
          {baited.map(arm => <g key={arm.id}>
            <polygon points={arm.cupPolygonPx.map(point => `${point.x},${point.y}`).join(" ")} className={`ram-cup-polygon${arm.id === selectedPot?.id ? " baited" : ""}`}/>
            {arm.cupPolygonPx[0] && <text x={arm.cupPolygonPx[0].x} y={Math.max(19, arm.cupPolygonPx[0].y - 5)} className="ram-cup-label">P{arm.id}</text>}
          </g>)}
          </g>
        </svg>
      </div>
    </>}
    <RamRewardTimeline duration={experiment.video.durationSec} moments={moments} time={time ?? seekTime} onSeek={seek}
      selectedPot={selectedPot?.id} onSelect={selectMoment}/>
    {videoUrl && <>
      <div className="ram-reward-review-controls">
        <SelectMenu label={t("Pote da retirada")} value={pot} onChange={setPot} options={baited.map(arm => ({ value: String(arm.id), label: t("Pote P{0}", arm.id) }))}/>
        <div className="results-actions">
          <Button type="button" size="sm" variant="secondary" disabled={time == null || !paused} onClick={() => seek((time ?? 0) - .1)}>{t("−0,1 s")}</Button>
          <Button type="button" size="sm" variant="secondary" disabled={time == null || !paused} onClick={() => seek((time ?? 0) + .1)}>{t("+0,1 s")}</Button>
        </div>
      </div>
      <p>{t("Momento no vídeo ")}{time === null ? "—" : formatRamEventTime(time)}</p>
    </>}
    </div>
    <aside className="behavior-studio-sidebar ram-reward-proposals" aria-label={t("Sugestões e revisão das recompensas")}>
      <h3>{t("Sugestões automáticas")}</h3>
      {proposals.length ? <>
        <div className="behavior-evidence-proposals" role="region" aria-label={t("Sugestões de retirada")}>
          {proposals.map(moment => <article key={moment.potId} className="behavior-proposal">
            <Button type="button" variant="secondary" className="behavior-proposal-card" aria-pressed={selectedPot?.id === moment.potId}
              onClick={() => selectMoment(moment)}>
              <strong>{t("Pote P")}{moment.potId}</strong>
              <span>{formatRamEventTime(moment.startSec)} – {formatRamEventTime(moment.endSec)}</span>
            </Button>
          </article>)}
        </div>
        {proposals.length > 1 && <nav className="behavior-proposal-navigation" aria-label={t("Navegar entre sugestões de retirada")}>
          <Button type="button" size="sm" variant="secondary" aria-label={t("Sugestão anterior")} disabled={proposalIndex < 1}
            onClick={() => selectMoment(proposals[proposalIndex - 1])}><ChevronLeft size={16}/></Button>
          <output>{proposalIndex < 0 ? t("{0} sugestões", proposals.length) : `${proposalIndex + 1} de ${proposals.length}`}</output>
          <Button type="button" size="sm" variant="secondary" aria-label={t("Próxima sugestão")} disabled={proposalIndex >= proposals.length - 1}
            onClick={() => selectMoment(proposals[proposalIndex + 1])}><ChevronRight size={16}/></Button>
        </nav>}
      </> : <p role="status">{pending ? t("Observando os potes no vídeo da execução salva…") : assessmentError ?? t("Nenhuma sugestão automática para revisar.")}</p>}
      <div className="behavior-proposal-review">
        {confirmed && <p role="status">{t("Retirada confirmada em P")}{confirmed.potId} · {formatRamEventTime(confirmed.endSec)}</p>}
        <p>{t("Pause no quadro em que a recompensa sai do pote para confirmar a retirada.")}</p>
        <Button type="button" disabled={time == null || !paused || !selectedPot} onClick={confirm}>{t("Confirmar retirada neste quadro")}</Button>
      </div>
    </aside>
    </div>
  </section>;
}

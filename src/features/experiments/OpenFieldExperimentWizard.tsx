import { t } from "../../i18n";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  FileVideo2,
  FlaskConical,
  Info,
  LoaderCircle,
  MousePointer2,
  Play,
  Ruler,
  UploadCloud,
  Video,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { defaultArena, DEMO_VIDEO_HEIGHT, DEMO_VIDEO_WIDTH } from "../../lib/demo-data";
import { centerPolygonPx, pointsToSvg, validateArenaRegions } from "../../lib/geometry";
import { formatBytes, formatDuration, formatElapsedClock } from "../../lib/format";
import { useAppStore, type LocalVideoProgress } from "../../store/AppStore";
import type { ArenaConfig, OpenFieldExperiment, Point, VideoAsset, VideoMetadata } from "../../types";
import { getHybridBundleAvailability, importHybridBundle, LATEST_HYBRID_BUNDLE_ID, loadStagedVideo, prepareVideo, videoPreparationMessage } from "../colab/analysis";
import type { HybridBundleStatus } from "../colab/analysis";
import { isTauriRuntime } from "../colab/connection";

const STEPS = [
  { label: "Experimento", helper: "Protocolo e sujeito" },
  { label: "Vídeo", helper: "Arquivo e metadados" },
  { label: "Arena", helper: "Calibração espacial" },
  { label: "Revisão", helper: "Conferência final" },
];

type ArenaLayer = "rim" | "floor";

function initialCorners(width: number, height: number): ArenaConfig["cornersPx"] {
  return [
    { x: width * 0.16, y: height * 0.14 },
    { x: width * 0.84, y: height * 0.14 },
    { x: width * 0.88, y: height * 0.86 },
    { x: width * 0.12, y: height * 0.86 },
  ];
}

function waitForMediaEvent(
  element: HTMLVideoElement,
  eventName: "loadedmetadata" | "loadeddata" | "seeked",
) {
  return new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error(t("O vídeo demorou demais para disponibilizar o frame.")));
    }, 10_000);
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(t("O navegador não conseguiu ler esse codec.")));
    };
    const cleanup = () => {
      window.clearTimeout(timeout);
      element.removeEventListener(eventName, onReady);
      element.removeEventListener("error", onError);
    };
    element.addEventListener(eventName, onReady, { once: true });
    element.addEventListener("error", onError, { once: true });
  });
}

export async function openVideo(objectUrl: string) {
  const element = document.createElement("video");
  element.crossOrigin = "anonymous";
  element.preload = "auto";
  element.muted = true;
  element.playsInline = true;
  const metadataReady = waitForMediaEvent(element, "loadedmetadata");
  element.src = objectUrl;
  element.load();
  await metadataReady;
  return element;
}

export async function captureVideoFrame(element: HTMLVideoElement, requestedTimeSec: number) {
  if (element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    await waitForMediaEvent(element, "loadeddata");
  }
  const duration = Number.isFinite(element.duration) ? element.duration : 0;
  const latestFrame = Math.max(0, duration - 0.05);
  const timeSec = Math.max(0, Math.min(requestedTimeSec, latestFrame));
  if (Math.abs(element.currentTime - timeSec) > 0.01) {
    const frameReady = waitForMediaEvent(element, "seeked");
    element.currentTime = timeSec;
    await frameReady;
  }
  if (!element.videoWidth || !element.videoHeight) {
    throw new Error(t("O vídeo não informou uma resolução válida."));
  }
  const canvas = document.createElement("canvas");
  canvas.width = element.videoWidth;
  canvas.height = element.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error(t("Não foi possível preparar a captura do frame."));
  context.drawImage(element, 0, 0, canvas.width, canvas.height);
  const thumbnail = document.createElement("canvas");
  const scale = Math.min(1, 480 / canvas.width);
  thumbnail.width = Math.max(1, Math.round(canvas.width * scale));
  thumbnail.height = Math.max(1, Math.round(canvas.height * scale));
  thumbnail.getContext("2d")?.drawImage(canvas, 0, 0, thumbnail.width, thumbnail.height);
  return { frameDataUrl: canvas.toDataURL("image/jpeg", 0.9), thumbnailDataUrl: thumbnail.toDataURL("image/jpeg", 0.72), timeSec };
}

function ArenaPreview({
  metadata,
  frameDataUrl,
  arena,
  layer,
  onChange,
}: {
  metadata: VideoMetadata;
  frameDataUrl?: string;
  arena: ArenaConfig;
  layer: ArenaLayer;
  onChange: (layer: ArenaLayer, corners: ArenaConfig["cornersPx"]) => void;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);
  const activeCorners = layer === "rim" ? arena.rimCornersPx ?? arena.cornersPx : arena.cornersPx;
  const color = layer === "rim" ? "#f1f1ed" : "#a7adb2";
  const center = useMemo(() => {
    try {
      return centerPolygonPx(arena);
    } catch {
      return [];
    }
  }, [arena]);

  const pointFromEvent = (event: ReactPointerEvent<SVGSVGElement>): Point => {
    const svg = svgRef.current!;
    const matrix = svg.getScreenCTM();
    if (!matrix) return activeCorners[dragging ?? 0];
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return {
      x: Math.max(0, Math.min(metadata.width, point.x)),
      y: Math.max(0, Math.min(metadata.height, point.y)),
    };
  };

  const move = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (dragging == null) return;
    const next = [...activeCorners] as ArenaConfig["cornersPx"];
    next[dragging] = pointFromEvent(event);
    onChange(layer, next);
  };

  return (
    <div className="arena-editor-frame">
      <svg
        ref={svgRef}
        viewBox={`0 0 ${metadata.width} ${metadata.height}`}
        style={{ aspectRatio: `${metadata.width}/${metadata.height}`, maxHeight: "65vh" }}
        preserveAspectRatio="xMidYMid meet"
        onPointerMove={move}
        onPointerUp={(event) => {
          if (dragging != null) event.currentTarget.releasePointerCapture(event.pointerId);
          setDragging(null);
        }}
        onPointerCancel={() => setDragging(null)}
        aria-label={t("Editor dos quatro vértices {0}", layer === "rim" ? t("da borda superior") : t("do chão"))}
      >
        {frameDataUrl ? (
          <image href={frameDataUrl} width={metadata.width} height={metadata.height} preserveAspectRatio="none" />
        ) : metadata.timingSource === "synthetic" ? (
          <>
            <defs>
              <linearGradient id="floor" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0" stopColor="#d8d9d2" />
                <stop offset="1" stopColor="#bfc4bb" />
              </linearGradient>
              <filter id="shadow"><feDropShadow dx="0" dy="12" stdDeviation="18" floodOpacity=".22" /></filter>
            </defs>
            <rect width={metadata.width} height={metadata.height} fill="#1e2422" />
            <polygon points={pointsToSvg(arena.cornersPx)} fill="url(#floor)" stroke="#58645f" strokeWidth="12" filter="url(#shadow)" />
            <ellipse cx={metadata.width * 0.52} cy={metadata.height * 0.56} rx="32" ry="19" fill="#4a4c47" opacity=".86" />
            <circle cx={metadata.width * 0.545} cy={metadata.height * 0.55} r="8" fill="#3a3b37" />
            <path d={`M ${metadata.width * 0.49} ${metadata.height * 0.565} q -45 10 -75 -20`} fill="none" stroke="#4a4c47" strokeWidth="7" strokeLinecap="round" />
          </>
        ) : (
          <>
            <rect width={metadata.width} height={metadata.height} fill="#202624" />
            <text x="50%" y="50%" textAnchor="middle" fill="#dfe6e1" fontSize={Math.max(16, metadata.width / 45)}>{t("Selecione novamente um frame do vídeo")}</text>
          </>
        )}
        <polygon points={pointsToSvg(arena.cornersPx)} fill="#a7adb2" fillOpacity=".08" stroke="#a7adb2" strokeWidth={Math.max(3, metadata.width / 420)} />
        {arena.rimCornersPx && <>
          {arena.rimCornersPx.map((point, index) => <line key={index} x1={point.x} y1={point.y} x2={arena.cornersPx[index].x} y2={arena.cornersPx[index].y} stroke="#f0f0ed" strokeOpacity=".45" strokeDasharray="8 6" strokeWidth={Math.max(2, metadata.width / 650)} />)}
          <polygon points={pointsToSvg(arena.rimCornersPx)} fill="#f0f0ed" fillOpacity=".04" stroke="#f0f0ed" strokeWidth={Math.max(3, metadata.width / 420)} />
        </>}
        {center.length === 4 && (
          <polygon points={pointsToSvg(center)} fill="#85ae98" fillOpacity=".16" stroke="#85ae98" strokeWidth={Math.max(2, metadata.width / 650)} strokeDasharray="12 8" />
        )}
        {activeCorners.map((point, index) => (
          <g
            key={index}
            className="arena-handle"
            role="button"
            tabIndex={0}
            aria-label={t("{0}, vértice {1}; use as setas para ajustar", layer === "rim" ? t("Borda") : t("Chão"), index + 1)}
            onKeyDown={(event) => {
              const offset = event.shiftKey ? 10 : 1;
              const delta: Record<string, Point> = { ArrowLeft: { x: -offset, y: 0 }, ArrowRight: { x: offset, y: 0 }, ArrowUp: { x: 0, y: -offset }, ArrowDown: { x: 0, y: offset } };
              if (!delta[event.key]) return;
              event.preventDefault();
              const next = [...activeCorners] as ArenaConfig["cornersPx"];
              next[index] = { x: Math.max(0, Math.min(metadata.width, point.x + delta[event.key].x)), y: Math.max(0, Math.min(metadata.height, point.y + delta[event.key].y)) };
              onChange(layer, next);
            }}
            onPointerDown={(event) => {
              event.stopPropagation();
              event.currentTarget.ownerSVGElement?.setPointerCapture(event.pointerId);
              setDragging(index);
            }}
            transform={`translate(${point.x} ${point.y})`}
          >
            <circle r={metadata.width / 90} fill="#1a211b" stroke={color} strokeWidth={metadata.width / 360} />
            <circle r={metadata.width / 220} fill={color} />
            <text y={-metadata.width / 55} textAnchor="middle" fontSize={metadata.width / 58} fontWeight="700" fill="#fff">
              {layer === "rim" ? "B" : "P"}{index + 1}
            </text>
          </g>
        ))}
      </svg>
      <div className="arena-legend">
        <span><i className="legend-arena" />{t(" Piso da arena")}</span>
        <span><i className="legend-rim" />{t(" Borda superior")}</span>
        <span><i className="legend-center" />{t(" Centro (")}{Math.round(arena.centerAreaFraction * 100)}{t("% da área)")}</span>
      </div>
    </div>
  );
}

export function OpenFieldExperimentWizard({ onBack, onComplete = () => {}, resumePreparation = false }: { onBack: () => void; onComplete?: () => void; resumePreparation?: boolean }) {
  const { navigate, saveExperiment, setDraftPreparationActive, openFieldDraft, saveOpenFieldDraft } = useAppStore();
  const [initialDraft] = useState(() => openFieldDraft);
  const [draftId] = useState(() => initialDraft?.id ?? crypto.randomUUID());
  const [step, setStep] = useState(Math.min(initialDraft?.step ?? 0, 1));
  const [title, setTitle] = useState(initialDraft?.title ?? "");
  const [subjectId, setSubjectId] = useState(initialDraft?.subjectId ?? "");
  const [group, setGroup] = useState(initialDraft?.group ?? "");
  const [notes, setNotes] = useState(initialDraft?.notes ?? "");
  const modelBundleId = LATEST_HYBRID_BUNDLE_ID;
  const [bundleStatus, setBundleStatus] = useState<HybridBundleStatus | null>(null);
  const [bundleDirectory, setBundleDirectory] = useState("");
  const [bundleError, setBundleError] = useState<string | null>(null);
  const [importingBundle, setImportingBundle] = useState(false);
  const [checkingBundle, setCheckingBundle] = useState(false);
  const [video, setVideo] = useState<VideoMetadata | null>(initialDraft?.video ?? null);
  const [asset, setAsset] = useState<VideoAsset>({ thumbnailDataUrl: initialDraft?.thumbnailDataUrl });
  const [arena, setArena] = useState<ArenaConfig>(initialDraft?.arena ?? defaultArena);
  const [arenaLayer, setArenaLayer] = useState<ArenaLayer>(initialDraft?.arenaLayer ?? "rim");
  const [confirmedRegions, setConfirmedRegions] = useState(initialDraft?.confirmedRegions ?? { rim: false, floor: false });
  const [videoError, setVideoError] = useState<string | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);
  const [loadingVideo, setLoadingVideo] = useState(false);
  const [restoringVideo, setRestoringVideo] = useState(Boolean(initialDraft));
  const [draftSaveError, setDraftSaveError] = useState(false);
  const [preparationMessage, setPreparationMessage] = useState(initialDraft?.video.preparation?.message ?? "");
  const [preparationProgress, setPreparationProgress] = useState<LocalVideoProgress | null>(null);
  const [capturingFrame, setCapturingFrame] = useState(false);
  const [frameCandidateSec, setFrameCandidateSec] = useState(initialDraft?.video.calibrationFrameSec ?? 0);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const uploadId = initialDraft?.video.preparation?.uploadId;
    if (!initialDraft || !uploadId) return;
    let active = true;
    const restore = async () => {
      try {
        const objectUrl = await loadStagedVideo(initialDraft.id, uploadId);
        const captured = await captureVideoFrame(await openVideo(objectUrl), initialDraft.video.calibrationFrameSec ?? 0);
        if (!active) return;
        setAsset({ objectUrl, frameDataUrl: captured.frameDataUrl, thumbnailDataUrl: captured.thumbnailDataUrl, frameTimeSec: captured.timeSec });
        setStep(current => current === 1 ? Math.min(initialDraft.step, STEPS.length - 1) : current);
      } catch {
        if (active) setVideoError(t("O vídeo local do rascunho não pôde ser aberto. Selecione o arquivo novamente para continuar."));
      } finally {
        if (active) setRestoringVideo(false);
      }
    };
    void restore();
    return () => { active = false; };
  }, [initialDraft]);

  useEffect(() => {
    if (!video?.preparation?.uploadId || loadingVideo || restoringVideo) return;
    try {
      saveOpenFieldDraft({ id: draftId, step, title, subjectId, group, notes, video, arena, arenaLayer, confirmedRegions, thumbnailDataUrl: asset.thumbnailDataUrl });
      setDraftSaveError(false);
    } catch {
      setDraftSaveError(true);
    }
  }, [draftId, step, title, subjectId, group, notes, video, arena, arenaLayer, confirmedRegions, asset.thumbnailDataUrl, loadingVideo, restoringVideo, saveOpenFieldDraft]);

  useEffect(() => {
    if (resumePreparation && loadingVideo) setStep(1);
  }, [resumePreparation, loadingVideo]);

  const arenaError = useMemo(
    () => video ? validateArenaRegions(arena, video.width, video.height, true) : null,
    [arena, video],
  );

  const regionsConfirmed = confirmedRegions.rim && confirmedRegions.floor;
  const canContinue = !loadingVideo && !restoringVideo && [Boolean(subjectId.trim()), Boolean(video) && (video?.timingSource === "synthetic" || Boolean(asset.objectUrl)), !arenaError && regionsConfirmed, true][step];

  const verifyBundle = async () => {
    if (!isTauriRuntime()) return true;
    setCheckingBundle(true);
    setBundleError(null);
    try {
      const status = await getHybridBundleAvailability(modelBundleId);
      setBundleStatus(status);
      return status.installed || Boolean(status.remoteAvailable);
    } catch (error) {
      setBundleError(String(error));
      return false;
    } finally {
      setCheckingBundle(false);
    }
  };

  useEffect(() => { void verifyBundle(); }, []);

  const continueWizard = async () => {
    setStep((current) => current + 1);
  };

  const changeRegion = (layer: ArenaLayer, corners: ArenaConfig["cornersPx"]) => {
    setArena((current) => ({ ...current, [layer === "rim" ? "rimCornersPx" : "cornersPx"]: corners }));
    setConfirmedRegions((current) => ({ ...current, [layer]: false }));
  };

  const loadDemo = () => {
    if (loadingVideo) return;
    setPreparationMessage("");
    setVideo({
      filename: "arena_demo_sintetica.mp4",
      sizeBytes: 0,
      width: DEMO_VIDEO_WIDTH,
      height: DEMO_VIDEO_HEIGHT,
      durationSec: 120,
      fps: 30,
      timingSource: "synthetic",
    });
    setAsset({});
    setFrameCandidateSec(0);
    setFrameError(null);
    setArena(defaultArena);
    setArenaLayer("rim");
    setConfirmedRegions({ rim: false, floor: false });
    setVideoError(null);
  };

  const handleVideo = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || loadingVideo) return;
    setLoadingVideo(true);
    setDraftPreparationActive(true);
    setPreparationMessage(t("Lendo vídeo e capturando o frame de calibração…"));
    setPreparationProgress(null);
    setVideoError(null);
    setFrameError(null);
    let objectUrl = "";
    try {
      objectUrl = URL.createObjectURL(file);
      const element = await openVideo(objectUrl);
      const initialFrameSec = Number.isFinite(element.duration) && element.duration > 0
        ? Math.min(element.duration * 0.35, Math.max(0, element.duration - 0.05))
        : 0;
      const captured = await captureVideoFrame(element, initialFrameSec);
      const metadata: VideoMetadata = {
        filename: file.name,
        sizeBytes: file.size,
        width: element.videoWidth,
        height: element.videoHeight,
        durationSec: element.duration,
        fps: null,
        timingSource: "browser-estimate",
        calibrationFrameSec: captured.timeSec,
        lastModified: file.lastModified,
      };
      if (isTauriRuntime()) {
        metadata.preparation = await prepareVideo(draftId, file, metadata, (percent, message, detail) => {
          setPreparationMessage(message);
          setPreparationProgress(detail
            ? { phase: detail.phase, percent: detail.percent, remainingSec: detail.remainingSec }
            : percent === 100 ? { phase: "complete", percent: 100, remainingSec: 0 } : null);
        });
      } else setPreparationMessage(t("A compactação local está disponível no aplicativo desktop. A prévia web mantém o original."));
      const nextArena: ArenaConfig = { ...arena, cornersPx: initialCorners(metadata.width, metadata.height), rimCornersPx: [
        { x: metadata.width * .08, y: metadata.height * .05 }, { x: metadata.width * .92, y: metadata.height * .05 },
        { x: metadata.width * .95, y: metadata.height * .95 }, { x: metadata.width * .05, y: metadata.height * .95 },
      ] };
      const nextConfirmedRegions = { rim: false, floor: false };
      if (metadata.preparation?.uploadId) {
        try {
          saveOpenFieldDraft({ id: draftId, step: 1, title, subjectId, group, notes, video: metadata, arena: nextArena,
            arenaLayer: "rim", confirmedRegions: nextConfirmedRegions, thumbnailDataUrl: captured.thumbnailDataUrl });
          setDraftSaveError(false);
        } catch {
          setDraftSaveError(true);
        }
      }
      if (asset.objectUrl?.startsWith("blob:")) URL.revokeObjectURL(asset.objectUrl);
      setVideo(metadata);
      setAsset({ objectUrl, frameDataUrl: captured.frameDataUrl, thumbnailDataUrl: captured.thumbnailDataUrl, frameTimeSec: captured.timeSec, file });
      setFrameCandidateSec(captured.timeSec);
      setArena(nextArena);
      setArenaLayer("rim");
      setConfirmedRegions(nextConfirmedRegions);
    } catch (error) {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setVideoError(error instanceof Error ? error.message : t("Não foi possível abrir o vídeo."));
    } finally {
      setLoadingVideo(false);
      setDraftPreparationActive(false);
    }
  };

  const captureSelectedFrame = async () => {
    if (!video || !asset.objectUrl) return;
    setCapturingFrame(true);
    setFrameError(null);
    try {
      const element = await openVideo(asset.objectUrl);
      const captured = await captureVideoFrame(element, frameCandidateSec);
      setAsset((current) => ({ ...current, frameDataUrl: captured.frameDataUrl, thumbnailDataUrl: captured.thumbnailDataUrl, frameTimeSec: captured.timeSec }));
      setVideo((current) => current ? { ...current, calibrationFrameSec: captured.timeSec } : current);
      setFrameCandidateSec(captured.timeSec);
    } catch (error) {
      setFrameError(error instanceof Error ? error.message : t("Não foi possível capturar esse frame."));
    } finally {
      setCapturingFrame(false);
    }
  };

  const createExperiment = () => {
    if (!video || arenaError || !regionsConfirmed) return;
    const now = new Date().toISOString();
    const id = draftId;
    const experiment: OpenFieldExperiment = {
      id,
      schemaVersion: "1.0",
      analysisMethodVersion: "oft-0.2",
      analysisEngine: "wistar_superanimal_hybrid_v1",
      modelBundleId,
      title: title.trim() || t("Campo aberto · {0}", subjectId.trim()),
      subjectId: subjectId.trim(),
      group: group.trim() || undefined,
      notes: notes.trim() || undefined,
      testType: "open_field",
      status: "draft",
      createdAt: now,
      updatedAt: now,
      video,
      calibrationThumbnailDataUrl: asset.thumbnailDataUrl,
      arena,
      referencePoint: "mouse_center",
      corrections: [],
    };
    saveExperiment(experiment, asset);
    onComplete();
    navigate({ name: "results", experimentId: id });
  };

  return (
    <div className="page wizard-page">
      <button className="back-link" onClick={() => step === 0 ? onBack() : setStep(step - 1)}><ArrowLeft size={16} /> {step === 0 ? t("Alterar protocolo") : t("Voltar à etapa anterior")}</button>
      <section className="page-heading wizard-heading">
        <div>
          <div className="eyebrow">{t("Novo experimento")}</div>
          <h1>{loadingVideo && step === 1 ? t("Preparação do vídeo em andamento") : t("Configurar campo aberto")}</h1>
          <p>{loadingVideo && step === 1 ? t("Acompanhe a otimização do arquivo antes de continuar.") : t("Registre o protocolo, o vídeo e a geometria antes de analisar o rastreamento.")}</p>
        </div>
        <Badge tone="info">{openFieldDraft?.id === draftId && !draftSaveError ? t("Rascunho salvo") : t("Rascunho local")}</Badge>
      </section>
      {draftSaveError && <div className="form-error" role="alert">{t("Não foi possível salvar o rascunho neste dispositivo.")}</div>}

      <div className="wizard-layout">
        <aside className="wizard-steps">
          {STEPS.map((item, index) => (
            <button key={item.label} className={index === step ? "active" : index < step ? "complete" : ""} onClick={() => index < step && setStep(index)}>
              <span>{index < step ? <Check size={15} /> : index + 1}</span>
              <div><strong>{t(item.label)}</strong><small>{t(item.helper)}</small></div>
            </button>
          ))}
          <div className="wizard-note"><Info size={16} /><p>{t("O vídeo original não é modificado. A calibração é salva em pixels da resolução original.")}</p></div>
        </aside>

        <section className="panel wizard-panel">
          {step === 0 && (
            <div className="wizard-section">
              <div className="wizard-section-heading"><div className="section-icon"><FlaskConical size={21} /></div><div><h2>{t("Dados do experimento")}</h2><p>{t("Identifique a unidade científica e o protocolo.")}</p></div></div>
              <div className="form-grid">
                {isTauriRuntime() && <div className="full">
                  <p role="status">{t("Modelo para Colab (opcional nesta etapa): ")}{checkingBundle ? "verificando…" : bundleStatus?.installed ? t("arquivos locais encontrados") : bundleStatus?.remoteAvailable ? t("pesos serão obtidos no Colab somente ao iniciar uma análise") : bundleStatus?.error || t("será verificado ao continuar.")}</p>
                  {bundleStatus?.installed === false && !bundleStatus.remoteAvailable && <label><span>{t("Pasta com os três arquivos do bundle")}</span><input value={bundleDirectory} onChange={(event) => setBundleDirectory(event.target.value)} placeholder={t("Caminho completo da pasta")} /></label>}
                  {bundleStatus?.installed === false && !bundleStatus.remoteAvailable && <Button type="button" variant="secondary" disabled={!bundleDirectory.trim()} loading={importingBundle} onClick={() => {
                    setImportingBundle(true); setBundleError(null);
                    void importHybridBundle(modelBundleId, bundleDirectory.trim()).then(setBundleStatus).catch((error) => setBundleError(String(error))).finally(() => setImportingBundle(false));
                  }}>{t("Instalar modelo")}</Button>}
                  {bundleError && <p className="form-error">{bundleError}</p>}
                </div>}
                <label><span>{t("ID do sujeito ")}<b>*</b></span><input autoFocus value={subjectId} onChange={(event) => setSubjectId(event.target.value)} placeholder={t("Ex.: RAT_001")} /></label>
                <label><span>{t("Grupo experimental")}</span><input value={group} onChange={(event) => setGroup(event.target.value)} placeholder={t("Ex.: Controle")} /></label>
                <label className="full"><span>{t("Nome do experimento")}</span><input value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t("Gerado automaticamente se ficar vazio")} /></label>
                <label className="full"><span>{t("Observações")}</span><textarea value={notes} onChange={(event) => setNotes(event.target.value)} placeholder={t("Condições de iluminação, protocolo, horário ou observações relevantes")} rows={3} /></label>
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="wizard-section video-step">
              <div className="wizard-section-heading"><div className="section-icon"><Video size={21} /></div><div><h2>{t("Vídeo da sessão")}</h2><p>{t("Selecione o arquivo original. Nenhum upload será iniciado.")}</p></div></div>
              <input ref={fileRef} className="sr-only" type="file" accept="video/mp4,video/quicktime,video/x-msvideo,video/*" onChange={handleVideo} />
              {!loadingVideo && (!video ? (
                <div className="video-dropzone" onClick={() => fileRef.current?.click()}>
                  <div className="upload-icon"><UploadCloud size={27} /></div>
                  <h3>{t("Selecione um vídeo")}</h3>
                  <p>{t("MP4, MOV ou AVI · o arquivo permanece no dispositivo")}</p>
                  <Button type="button" variant="secondary" icon={<FileVideo2 size={17} />}>{t("Escolher arquivo")}</Button>
                  <button className="demo-link" type="button" onClick={(event) => { event.stopPropagation(); loadDemo(); }}>{t("ou usar uma arena sintética")}</button>
                </div>
              ) : (
                <div className="video-selected">
                  <div className="video-preview-small">
                    {asset.frameDataUrl || asset.thumbnailDataUrl ? <img src={asset.frameDataUrl ?? asset.thumbnailDataUrl} alt={t("Frame extraído do vídeo")} /> : video.timingSource === "synthetic" && <div className="synthetic-preview"><span /></div>}
                    <div className="video-play-badge"><Play size={16} fill="currentColor" /></div>
                  </div>
                  <div className="video-file-info"><Badge tone="success" dot>{t("Arquivo lido")}</Badge><h3>{video.filename}</h3><p>{formatBytes(video.sizeBytes)} · {formatDuration(video.durationSec)} · {video.width} × {video.height}</p><small>{t("A calibração usa a resolução do vídeo original.")}</small></div>
                  <Button variant="secondary" size="sm" disabled={restoringVideo} onClick={() => fileRef.current?.click()}>{t("Trocar")}</Button>
                </div>
              ))}
              {restoringVideo && <p role="status">{t("Abrindo o vídeo salvo…")}</p>}
              {preparationMessage && <div className="video-preparation-note">{loadingVideo ? <LoaderCircle size={18} className="video-preparation-spinner" aria-hidden="true" /> : <Info size={16} aria-hidden="true" />}<div><strong>{loadingVideo ? t("Preparação local em andamento") : video?.preparation?.status === "optimized" ? t("Cópia otimizada para análise") : t("Vídeo original preservado")}</strong><p role="status" aria-live="polite">{videoPreparationMessage(preparationMessage)}</p>{loadingVideo && preparationProgress && <div className="video-preparation-progress">
                <div className="video-preparation-progress-label"><span>{preparationProgress.phase === "staging" ? t("Cópia local") : preparationProgress.phase === "checking" ? t("Inspeção inicial") : preparationProgress.phase === "verifying" ? t("Conferência dos frames") : preparationProgress.phase === "complete" ? t("Concluído") : t("Otimização")}</span><strong>{preparationProgress.percent == null ? t("Preparando") : `${preparationProgress.percent}%`}</strong></div>
                <div className={`video-preparation-progress-track ${preparationProgress.percent == null ? "workflow-progress-indeterminate" : ""}`} role="progressbar" aria-label={t("Preparação do vídeo")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={preparationProgress.percent ?? undefined}><span style={preparationProgress.percent == null ? undefined : { width: `${preparationProgress.percent}%` }} /></div>
                {preparationProgress.phase === "encoding" && preparationProgress.remainingSec != null && <small>{t("Tempo restante estimado da otimização: ")}{formatElapsedClock(preparationProgress.remainingSec)}</small>}
              </div>}{video?.preparation && <small>{t("Original ")}{formatBytes(video.preparation.originalBytes)}{t(" · análise ")}{formatBytes(video.preparation.uploadBytes)} · {video.preparation.uploadWidth ?? video.width} × {video.preparation.uploadHeight ?? video.height} px{video.preparation.status === "optimized" && " · frames e tempos conferidos"}</small>}</div></div>}
              {videoError && <div className="form-error">{videoError}</div>}
              <div className="privacy-note"><Info size={16} /><span>{t("Após a preparação, o rascunho usa a cópia local do vídeo. Se essa cópia não estiver disponível, selecione o arquivo novamente.")}</span></div>
            </div>
          )}

          {step === 2 && video && (
            <div className="wizard-section arena-step">
              <div className="wizard-section-heading"><div className="section-icon"><MousePointer2 size={21} /></div><div><h2>{t("Marque a borda e o chão da caixa")}</h2><p>{t("Marque quatro cantos de cada área: superior esquerdo, superior direito, inferior direito e inferior esquerdo. B1 e P1 devem corresponder ao mesmo canto físico.")}</p></div></div>
              <div className="arena-layer-selector" role="group" aria-label={t("Área em edição")}>
                {(["rim", "floor"] as const).map((layer, index) => <button type="button" key={layer} aria-pressed={arenaLayer === layer} className={arenaLayer === layer ? "active" : ""} onClick={() => setArenaLayer(layer)}>
                  <span className={`arena-layer-dot ${layer}`} />
                  <span><strong>{index + 1}. {layer === "rim" ? t("Borda superior da caixa") : t("Chão da caixa")}</strong><small>{confirmedRegions[layer] ? t("Confirmado") : t("Ajuste os quatro vértices e confirme")}</small></span>
                  {confirmedRegions[layer] && <CheckCircle2 size={17} />}
                </button>)}
              </div>
              <div className="arena-layout">
                <div className="arena-frame-column">
                  <ArenaPreview metadata={video} frameDataUrl={asset.frameDataUrl} arena={arena} layer={arenaLayer} onChange={changeRegion} />
                  <div className="arena-region-confirm">
                    <p>{arenaLayer === "rim" ? t("Borda: siga o aro superior da caixa. O recorte enviado ao modelo incluirá a borda, o chão e uma margem para as paredes.") : t("Chão: siga a junção das paredes com o piso. Apenas esta área será usada para calcular distâncias e zonas em centímetros.")}</p>
                    <Button type="button" variant="secondary" disabled={Boolean(arenaError)} icon={<Check size={16} />} onClick={() => {
                      setConfirmedRegions((current) => ({ ...current, [arenaLayer]: true }));
                      if (arenaLayer === "rim") setArenaLayer("floor");
                    }}>{confirmedRegions[arenaLayer] ? t("Confirmar novamente") : t("Confirmar {0}", arenaLayer === "rim" ? t("borda") : t("chão"))}</Button>
                  </div>
                  {asset.objectUrl && (
                    <div className="arena-frame-picker">
                      <div className="arena-frame-picker-title">
                        <Camera size={16} />
                        <div><strong>{t("Frame de referência")}</strong><span>{t("Escolha um momento em que a borda e o chão estejam visíveis.")}</span></div>
                      </div>
                      <div className="arena-frame-picker-control">
                        <input
                          aria-label={t("Momento do frame de referência")}
                          type="range"
                          min="0"
                          max={Math.max(0, video.durationSec - 0.05)}
                          step="0.1"
                          value={frameCandidateSec}
                          onChange={(event) => setFrameCandidateSec(Number(event.target.value))}
                        />
                        <output>{frameCandidateSec.toFixed(1)} s</output>
                      </div>
                      <Button type="button" size="sm" variant="secondary" loading={capturingFrame} onClick={() => void captureSelectedFrame()}>{t("Usar este frame")}</Button>
                    </div>
                  )}
                  {frameError && <div className="form-error">{frameError}</div>}
                </div>
                <aside className="arena-settings">
                  <div className="settings-heading"><Ruler size={17} /><div><strong>{t("Dimensões reais")}</strong><small>{t("Medidas do piso, em cm")}</small></div></div>
                  <div className="two-inputs">
                    <label><span>{t("Largura")}</span><div className="input-suffix"><input type="number" min="1" value={arena.widthCm} onChange={(event) => setArena((current) => ({ ...current, widthCm: Number(event.target.value) }))} /><i>cm</i></div></label>
                    <label><span>{t("Altura")}</span><div className="input-suffix"><input type="number" min="1" value={arena.heightCm} onChange={(event) => setArena((current) => ({ ...current, heightCm: Number(event.target.value) }))} /><i>cm</i></div></label>
                  </div>
                  <div className="center-area-field">
                    <span id="center-area-label">{t("Área central")}</span>
                    <div className="center-area-options" role="group" aria-labelledby="center-area-label">
                      {([0.25, 0.36, 0.49] as const).map((fraction) => (
                        <button key={fraction} type="button" aria-pressed={arena.centerAreaFraction === fraction}
                          onClick={() => setArena((current) => ({ ...current, centerAreaFraction: fraction }))}>
                          <strong>{Math.round(fraction * 100)}%</strong>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="center-explanation"><strong>{t("Centro geométrico")}</strong><p>{t("A fração é aplicada à área. Em uma arena 60 × 60 cm, 25% resulta em centro 30 × 30 cm.")}</p></div>
                  <div className="center-explanation"><strong>{t("Animal em pé ou parcialmente visível")}</strong><p>{t("As paredes ficam dentro do enquadramento do modelo. Cada ponto visível é preservado separadamente; partes ocultas não são inventadas. Estas áreas 2D não confirmam rearing nem recuperam profundidade.")}</p></div>
                  <div className={arenaError || !regionsConfirmed ? "validation-box invalid" : "validation-box valid"}>{arenaError || !regionsConfirmed ? <Info size={16} /> : <CheckCircle2 size={16} />}<span>{arenaError || (!regionsConfirmed ? t("Confirme a borda e o chão antes de continuar.") : t("Borda e chão confirmados. Medidas calibradas pelo piso."))}</span></div>
                </aside>
              </div>
            </div>
          )}

          {step === 3 && video && (
            <div className="wizard-section review-step">
              <div className="wizard-section-heading"><div className="section-icon"><CheckCircle2 size={21} /></div><div><h2>{t("Revise antes de criar")}</h2><p>{t("Você poderá alterar estes parâmetros em uma nova revisão.")}</p></div></div>
              <div className="review-summary">
                <div><span>{t("Protocolo")}</span><strong>{t("Campo aberto")}</strong><small>{t("Um animal · câmera fixa")}</small></div>
                <div><span>{t("Sujeito")}</span><strong>{subjectId}</strong><small>{group || t("Sem grupo informado")}</small></div>
                <div><span>{t("Vídeo")}</span><strong>{video.filename}</strong><small>{formatDuration(video.durationSec)} · {video.width} × {video.height}</small></div>
                <div><span>Arena</span><strong>{arena.widthCm} × {arena.heightCm} cm</strong><small>{t("Borda + chão confirmados · centro: ")}{Math.round(arena.centerAreaFraction * 100)}{t("% do piso")}</small></div>
                <div><span>{t("Processamento após criar")}</span><strong>{t("Escolha entre Colab e análise local")}</strong><small>{t("Colab usa Detector Wistar + HRNet; local usa OpenCV e centro da caixa 2D.")}</small></div>
              </div>
              <div className="review-contract"><div><Badge tone="info">{t("Geometria 2D")}</Badge><h3>{t("Dados que serão preservados")}</h3></div><ul><li><Check size={15} />{t(" Metadados do vídeo e sistema de coordenadas")}</li><li><Check size={15} />{t(" Oito vértices: borda e chão na resolução original")}</li><li><Check size={15} />{t(" Recorte com paredes para o modelo; medidas físicas apenas no chão")}</li><li><Check size={15} />{t(" Dados brutos e pontos visíveis, sem preenchimento de partes ocultas")}</li></ul></div>
            </div>
          )}

          <footer className="wizard-footer">
            <Button variant="ghost" onClick={() => step === 0 ? onBack() : setStep(step - 1)} icon={<ArrowLeft size={17} />}>{step === 0 ? t("Alterar protocolo") : t("Voltar")}</Button>
            {step < 3 ? (
              <Button disabled={!canContinue} onClick={() => void continueWizard()}>{t("Continuar ")}<ArrowRight size={17} /></Button>
            ) : (
              <Button disabled={Boolean(arenaError) || !regionsConfirmed} onClick={createExperiment} icon={<Check size={17} />}>{t("Criar e abrir Análise Completa")}</Button>
            )}
          </footer>
        </section>
      </div>
    </div>
  );
}

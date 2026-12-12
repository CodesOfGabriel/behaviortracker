import { t } from "../../i18n";
import { SelectMenu } from "../../components/ui/SelectMenu";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type PointerEvent } from "react";
import { Button } from "../../components/ui/Button";
import { downloadText } from "../../lib/csv";
import { buildReferenceCollection, humanReferenceCsv, parseValidationPilot, referenceAnnotationScope, referenceCollectionRecordings,
  WISTAR_LANDMARKS, type HumanAnnotation, type HumanAnnotationRevision, type ReferenceCollectionPartition,
  type ValidationPilot, type ValidationRecording } from "../../lib/validation";
import { useAppStore } from "../../store/AppStore";
import type { Experiment } from "../../types";
import { isTauriRuntime } from "../colab/connection";
import { hashReferenceVideo } from "./reference-media";

const visibilityLabels = {
  visible: "Visível",
  occluded: "Ocluso",
  not_visible: "Fora de vista",
  uncertain: "Incerto",
} as const;
type Visibility = keyof typeof visibilityLabels;
const partitionLabels: Record<ValidationPilot["recordings"][number]["partition"], string> = {
  development: "Desenvolvimento", holdout: "Teste independente", train: "Treino", validation: "Validação",
  test: "Teste independente", unassigned: "Partição pendente",
};
const wistarAnatomy = {
  nose: ["Focinho", "Marque a extremidade anterior do focinho."],
  head_midpoint: ["Centro da cabeça", "Marque o centro projetado entre a linha dos olhos e a base das orelhas."],
  neck: ["Nuca", "Marque a linha média dorsal na transição entre cabeça e tronco."],
  mid_back: ["Meio do dorso", "Marque o meio do dorso ao longo da linha dorsal projetada, quando diretamente observável."],
  tail_base: ["Base da cauda", "Marque a junção da cauda com o tronco."],
} as const;
const legacyKeypoints = ["body_center", "mouse_center", "box_center", "head_midpoint", "nose", "tail_base", "left_ear", "right_ear"];

function matchesExperiment(recording: ValidationRecording, experiment: Experiment, digest = experiment.video.sha256) {
  const video = experiment.video;
  return recording.protocol === experiment.testType && recording.width === video.width && recording.height === video.height
    && (digest ? recording.videoSha256.toLowerCase() === digest.toLowerCase() : recording.filename === video.filename);
}

const noRecordings: ValidationRecording[] = [];

export function HumanReferenceEditor({ experimentId }: { experimentId?: string }) {
  const { getExperiment, experiments, assets, navigate, validationPlan: pilot, setValidationPlan: setPilot } = useAppStore();
  const collection = experimentId === undefined;
  const experiment = experimentId ? getExperiment(experimentId) : undefined;
  const asset = experimentId ? assets[experimentId] : undefined;
  const collectionRecordings = useMemo(() => collection && pilot?.anatomySchema === "wistar_anatomy_v1"
    ? pilot.recordings.filter(item => item.protocol === "open_field") : noRecordings, [collection, pilot]);
  const [collectionSha, setCollectionSha] = useState("");
  const collectionRecording = collectionRecordings.find(item => item.videoSha256 === collectionSha) ?? collectionRecordings[0];
  const [folderFiles, setFolderFiles] = useState<File[]>([]);
  const [picked, setPicked] = useState<{ file: File; videoSha?: string } | null>(null);
  const filesByName = useMemo(() => {
    const matches = new Map<string, File[]>();
    for (const file of folderFiles) {
      const entries = matches.get(file.name);
      if (entries) entries.push(file);
      else matches.set(file.name, [file]);
    }
    return matches;
  }, [folderFiles]);
  const candidateFiles = collectionRecording ? filesByName.get(collectionRecording.filename) : undefined;
  const collectionFile = collectionRecording && picked?.videoSha === collectionRecording.videoSha256 ? picked.file
    : candidateFiles?.length === 1 ? candidateFiles[0] : null;
  const file = collection ? collectionFile : picked?.file ?? asset?.file ?? null;
  const [fileMedia, setFileMedia] = useState<{ file: File; url: string } | null>(null);
  const [fileIdentity, setFileIdentity] = useState<{ file: File; sha: string } | null>(null);
  const [cached, setCached] = useState<{ sha: string; url: string | null } | null>(null);
  const [hashProgress, setHashProgress] = useState<number | null>(null);
  const [rows, setRows] = useState<HumanAnnotation[]>([]);
  const [rowsReady, setRowsReady] = useState(false);
  const [mode, setMode] = useState("frames");
  const [framePosition, setFramePosition] = useState(0);
  const [frameConfirmed, setFrameConfirmed] = useState(false);
  const [animalId, setAnimalId] = useState(pilot?.anatomySchema === "wistar_anatomy_v1" ? "" : "animal_1");
  const [keypoint, setKeypoint] = useState(pilot?.anatomySchema === "wistar_anatomy_v1" ? "nose" : "mouse_center");
  const [customKeypoint, setCustomKeypoint] = useState(false);
  const anatomyPlan = pilot?.anatomySchema === "wistar_anatomy_v1" && (collection || experiment?.testType === "open_field");
  const keypoints: readonly string[] = anatomyPlan ? WISTAR_LANDMARKS : legacyKeypoints;
  const anatomyPoint = anatomyPlan && Object.hasOwn(wistarAnatomy, keypoint) ? wistarAnatomy[keypoint as keyof typeof wistarAnatomy] : undefined;
  const [annotatorId, setAnnotatorId] = useState("");
  const [reviewerId, setReviewerId] = useState("");
  const [visibility, setVisibility] = useState<Visibility>("visible");
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<SVGSVGElement>(null);
  const seekRevision = useRef(0);

  const planExperiments = useMemo(() => experiments.filter(candidate =>
    pilot?.recordings.filter(item => matchesExperiment(item, candidate)).length === 1), [experiments, pilot]);
  const matching = experiment ? pilot?.recordings.filter(item => matchesExperiment(item, experiment)) : undefined;
  const cacheSha = !file && isTauriRuntime() && matching?.length === 1 ? matching[0].videoSha256.toLowerCase() : undefined;
  const fromCache = cacheSha && cached?.sha === cacheSha ? cached : null;
  const videoSha = fromCache?.url ? fromCache.sha : file && fileIdentity?.file === file ? fileIdentity.sha : null;
  const videoUrl = fromCache?.url ?? (file && file === asset?.file ? asset.objectUrl
    : file && fileMedia?.file === file ? fileMedia.url : null);

  useEffect(() => {
    if (!file || file === asset?.file) { setFileMedia(null); return; }
    const url = URL.createObjectURL(file);
    setFileMedia({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file, asset?.file]);

  useEffect(() => {
    if (!file) { setHashProgress(null); return; }
    const controller = new AbortController();
    setHashProgress(0);
    setFileIdentity(null);
    void hashReferenceVideo(file, controller.signal, setHashProgress).then(sha => {
      if (!controller.signal.aborted) setFileIdentity({ file, sha });
    }).catch(error => {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : String(error));
    }).finally(() => { if (!controller.signal.aborted) setHashProgress(null); });
    return () => controller.abort();
  }, [file]);

  useEffect(() => {
    if (!cacheSha || !experiment) return;
    let active = true;
    setCached(null);
    void invoke<string | null>("get_verified_validation_video", {
      experimentId, filename: experiment.video.filename, size: experiment.video.sizeBytes, expectedSha256: cacheSha,
    }).then(path => { if (active) setCached({ sha: cacheSha, url: path ? convertFileSrc(path) : null }); })
      .catch(error => {
        if (!active) return;
        setCached({ sha: cacheSha, url: null });
        setMessage(String(error));
      });
    return () => { active = false; };
  }, [cacheSha, experimentId, experiment?.video.filename, experiment?.video.sizeBytes]);

  const recording = collection ? (videoSha && collectionRecording?.videoSha256.toLowerCase() === videoSha ? collectionRecording : null)
    : !experiment || !videoSha || (experiment.video.sha256
    ? experiment.video.sha256.toLowerCase() !== videoSha
    : file && (file.name !== experiment.video.filename || file.size !== experiment.video.sizeBytes))
    ? null : pilot?.recordings.find(item => item.videoSha256.toLowerCase() === videoSha
      && matchesExperiment(item, experiment, videoSha)) ?? null;
  const annotationScope = recording ? experimentId ?? referenceAnnotationScope(recording.videoSha256) : undefined;
  const clip = mode === "frames" ? null : recording?.clips.find(item => String(item.clipIndex) === mode);
  const frames = clip?.frames ?? recording?.frames ?? [];
  const current = frames[framePosition];
  const currentAnimal = recording?.animalId ?? animalId.trim();
  const seekTime = current?.seekSec ?? current?.timestampSec;
  const timestampTolerance = current?.seekSec !== undefined ? .001
    : experiment?.video.fps ? Math.max(.025, .55 / experiment.video.fps) : .05;

  useEffect(() => { setFramePosition(0); setFrameConfirmed(false); }, [mode, recording]);
  useEffect(() => {
    if (recording?.animalId) setAnimalId(recording.animalId);
    else if (anatomyPlan) setAnimalId("");
  }, [recording?.videoSha256, recording?.animalId, anatomyPlan]);
  useLayoutEffect(() => {
    const video = videoRef.current;
    seekRevision.current += 1;
    setFrameConfirmed(false);
    if (seekTime === undefined || !video || video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    video.pause();
    if (!video.seeking && Math.abs(video.currentTime - seekTime) <= timestampTolerance) {
      confirmPresentedFrame();
      return;
    }
    video.currentTime = seekTime;
  }, [current?.frameIndex, seekTime, videoUrl, recording, mode, timestampTolerance]);

  useEffect(() => {
    setRowsReady(false);
    setRows([]);
    if (!recording || !annotationScope || !isTauriRuntime()) return;
    let active = true;
    void invoke<HumanAnnotation[]>("list_validation_annotations", {
      experimentId: annotationScope, videoSha256: recording.videoSha256,
    }).then(items => { if (active) { setRows(items); setRowsReady(true); } })
      .catch(error => { if (active) setMessage(String(error)); });
    return () => { active = false; };
  }, [annotationScope, recording?.videoSha256]);

  const selected = rows.find(row => row.frameIndex === current?.frameIndex && row.animalId === currentAnimal
    && row.keypoint === keypoint && row.annotatorId === annotatorId.trim());
  const reviewer = reviewerId.trim();
  const canReview = !busy && rowsReady && frameConfirmed && reviewer && selected?.status === "submitted"
    && reviewer.toLowerCase() !== selected.annotatorId.toLowerCase();
  const frameRows = rows.filter(row => row.frameIndex === current?.frameIndex && (!recording?.animalId || row.animalId === recording.animalId));
  const plannedPoints = anatomyPlan && mode === "frames" && rowsReady && currentAnimal && annotatorId.trim()
    ? frames.flatMap((frame, position) => keypoints.map(pointName => ({ frame, position, pointName }))) : [];
  const submittedPoints = new Map(rows.filter(row => row.animalId === currentAnimal && row.annotatorId === annotatorId.trim()
    && (row.status === "submitted" || row.status === "approved")).map(row => [`${row.frameIndex}:${row.keypoint}`, row.timestampSec]));
  const pending = plannedPoints.filter(({ frame, pointName }) => {
    const timestamp = submittedPoints.get(`${frame.frameIndex}:${pointName}`);
    return timestamp === undefined || Math.abs(timestamp - frame.timestampSec) > .001;
  });
  const currentOrder = framePosition * keypoints.length + keypoints.indexOf(keypoint);
  const orderOf = (item: typeof pending[number]) => item.position * keypoints.length + keypoints.indexOf(item.pointName);
  const nextPending = pending.find(item => orderOf(item) > currentOrder) ?? pending.find(item => orderOf(item) !== currentOrder);
  useEffect(() => {
    setPoint(selected?.visibility === "visible" && selected.xPx != null && selected.yPx != null
      ? { x: selected.xPx, y: selected.yPx } : null);
    setVisibility(selected?.visibility ?? "visible");
  }, [selected?.id, selected?.revision, current?.frameIndex, recording?.videoSha256, annotationScope, animalId, keypoint, annotatorId]);

  async function refresh() {
    if (!recording || !annotationScope) return;
    setRows(await invoke<HumanAnnotation[]>("list_validation_annotations", {
      experimentId: annotationScope, videoSha256: recording.videoSha256,
    }));
  }

  async function importPilot(event: ChangeEvent<HTMLInputElement>) {
    const selectedFile = event.target.files?.[0];
    if (!selectedFile) return;
    try {
      const parsed = parseValidationPilot(await selectedFile.text());
      if (collection && (parsed.anatomySchema !== "wistar_anatomy_v1" || !parsed.recordings.some(item => item.protocol === "open_field"))) {
        throw new Error(t("Escolha um plano de referências anatômicas de Campo Aberto."));
      }
      setPilot(parsed);
      if (parsed.anatomySchema === "wistar_anatomy_v1" && (collection || experiment?.testType === "open_field")) {
        setKeypoint("nose");
        setCustomKeypoint(false);
      }
      setMessage(t("Plano de amostragem carregado."));
    }
    catch (error) { setMessage(String(error)); }
    event.target.value = "";
  }

  function confirmPresentedFrame() {
    const video = videoRef.current;
    if (!video || !current || seekTime === undefined) return;
    const revision = seekRevision.current;
    if (video.videoWidth !== recording?.width || video.videoHeight !== recording?.height) {
      setFrameConfirmed(false); setMessage(t("Dimensões do vídeo não correspondem ao manifesto.")); return;
    }
    if (!video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
      && (Math.abs(video.currentTime - seekTime) <= timestampTolerance
        || Math.abs(video.currentTime - current.timestampSec) <= timestampTolerance)) {
      setFrameConfirmed(true);
    } else if (video.requestVideoFrameCallback) {
      video.requestVideoFrameCallback((_now, metadata) => {
        if (video === videoRef.current && revision === seekRevision.current && !video.seeking
          && Math.abs(metadata.mediaTime - current.timestampSec) <= timestampTolerance) setFrameConfirmed(true);
      });
    }
  }

  function placePoint(event: PointerEvent<SVGSVGElement>) {
    if (!recording || !frameConfirmed || busy || visibility !== "visible") return;
    const matrix = overlayRef.current?.getScreenCTM();
    if (!matrix) return;
    const pixel = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    if (pixel.x >= 0 && pixel.y >= 0 && pixel.x < recording.width && pixel.y < recording.height) {
      setPoint({ x: pixel.x, y: pixel.y });
    }
  }

  function goToPendingPoint() {
    if (!nextPending) return;
    setCustomKeypoint(false);
    setKeypoint(nextPending.pointName);
    setFramePosition(nextPending.position);
  }

  async function save(submitForReview: boolean) {
    if (!recording || !annotationScope || !current || !frameConfirmed || !rowsReady || !annotatorId.trim() || !currentAnimal || !keypoint.trim()) return;
    if (visibility === "visible" && !point) { setMessage(t("Marque o ponto no vídeo antes de salvar.")); return; }
    setBusy(true);
    try {
      await invoke("save_validation_annotation", { annotation: {
        id: selected?.id ?? crypto.randomUUID(), experimentId: annotationScope, videoSha256: recording.videoSha256,
        frameIndex: current.frameIndex, timestampSec: current.timestampSec, animalId: currentAnimal,
        keypoint: keypoint.trim(), xPx: visibility === "visible" ? point?.x : null,
        yPx: visibility === "visible" ? point?.y : null, visibility,
        annotatorId: annotatorId.trim(), submitForReview, expectedRevision: selected?.revision ?? null,
      } });
      await refresh();
      if (submitForReview && anatomyPoint && mode === "frames") goToPendingPoint();
      setMessage(submitForReview ? t("Anotação enviada para revisão.") : t("Rascunho salvo. Resultado original preservado."));
    } catch (error) { try { await refresh(); } catch { /* A mensagem original é prioritária. */ } setMessage(String(error)); }
    finally { setBusy(false); }
  }

  async function review(approved: boolean) {
    if (!selected || !reviewerId.trim() || !frameConfirmed) return;
    setBusy(true);
    try {
      await invoke("review_validation_annotation", { id: selected.id, reviewerId: reviewerId.trim(),
        approved, expectedRevision: selected.revision });
      await refresh();
      setMessage(approved ? t("Referência humana aprovada.") : t("Anotação rejeitada."));
    } catch (error) { try { await refresh(); } catch { /* A mensagem original é prioritária. */ } setMessage(String(error)); }
    finally { setBusy(false); }
  }

  async function exportHistory() {
    if (!recording || !annotationScope) return;
    try {
      const revisions = await invoke<HumanAnnotationRevision[]>("list_validation_annotation_history", {
        experimentId: annotationScope, videoSha256: recording.videoSha256,
      });
      downloadText(`human-reference-history-${recording.videoId}.json`,
        JSON.stringify({ schemaVersion: 1, videoSha256: recording.videoSha256, revisions }, null, 2), "application/json");
    } catch (error) { setMessage(String(error)); }
  }

  async function exportCollection(partition: ReferenceCollectionPartition, recordings: ValidationRecording[]) {
    if (!pilot || !recordings.length) return;
    setBusy(true);
    try {
      const approved = await invoke<HumanAnnotation[]>("list_approved_validation_collection", {
        videoHashes: recordings.map(item => item.videoSha256),
      });
      const bundle = buildReferenceCollection(recordings, approved, partition, pilot.selectionVersion);
      downloadText(`oft-referencias-${partition}.json`, JSON.stringify(bundle, null, 2), "application/json");
      setMessage(t("Referências aprovadas exportadas de {0} gravações.", bundle.references.length));
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  }

  const developmentReferences = collection ? referenceCollectionRecordings(pilot, "development") : [];
  const testReferences = collection ? referenceCollectionRecordings(pilot, "test") : [];
  if (!collection && !experiment) return <div className="page not-found"><h1>{t("Experimento não encontrado")}</h1></div>;
  return <div className="page validation-page">
    <button className="back-link" onClick={() => navigate(experimentId ? { name: "results", experimentId } : { name: "dashboard" })}>
      {collection ? "← Experimentos" : "← Resultados"}
    </button>
    <section className="page-heading"><div><div className="eyebrow">{t("Validação científica · referência humana")}</div>
      <h1>{collection ? t("Anotar conjunto de vídeos") : experiment?.title}</h1>
      <p>{collection ? t("Abra o plano de Campo Aberto e selecione a pasta dos originais.") : t("Anote o vídeo sem sobreposição das previsões automáticas.")}</p>
    </div></section>
    <section className="panel validation-setup">
      <label>{t("Plano de amostragem JSON ")}<input type="file" disabled={busy} accept=".json,application/json" onChange={event => void importPilot(event)} /></label>
      {collection && <>
        <label>{t("Pasta dos vídeos originais ")}<input type="file" disabled={busy} ref={element => element?.setAttribute("webkitdirectory", "")}
          multiple onChange={event => {
            if (!event.target.files?.length) return;
            setFolderFiles(Array.from(event.target.files));
            setPicked(null);
            setMessage("");
          }} /></label>
        {collectionRecordings.length > 0 && <SelectMenu label={t("Gravação do plano")} disabled={busy}
          value={collectionRecording.videoSha256} onChange={sha => {
            setCollectionSha(sha);
            setMode("frames");
            setKeypoint("nose");
            setCustomKeypoint(false);
            setMessage("");
          }} options={collectionRecordings.map(item => ({
            value: item.videoSha256, label: item.filename,
          }))} />}
        {collectionRecordings.length > 0 && folderFiles.length > 0 && <p>
          {collectionRecordings.filter(item => filesByName.get(item.filename)?.length === 1).length}/{collectionRecordings.length}{t(" nomes do plano encontrados na pasta.")}</p>}
        {(candidateFiles?.length ?? 0) > 1 && !file && <p>{t("Há mais de um arquivo com esse nome. Selecione o original abaixo.")}</p>}
        {folderFiles.length > 0 && collectionRecording && !candidateFiles && !file && <p>{t("Esta gravação não foi localizada pelo nome no plano.")}</p>}
      </>}
      <label>{t("Vídeo original ")}<input type="file" disabled={busy || (collection && !collectionRecording)} accept="video/*,.mov"
        onChange={event => {
          const original = event.target.files?.[0];
          if (original) {
            setPicked({ file: original, videoSha: collectionRecording?.videoSha256 });
            setMessage("");
          }
          event.target.value = "";
        }} /></label>
      {!collection && planExperiments.length > 1 && <SelectMenu label={t("Gravação do plano")} value={experimentId ?? ""} onChange={id => navigate({ name: "validation", experimentId: id })}
        options={planExperiments.map(item => ({ value: item.id, label: item.title }))} />}
      {hashProgress !== null && <span role="status">{t("Verificando SHA-256 do vídeo · ")}{hashProgress}%</span>}
      {cacheSha && !fromCache && <span>{t("Verificando o original no cache local…")}</span>}
      {fromCache?.url && <span>{t("Original verificado no cache local.")}</span>}
      {fromCache && !fromCache.url && !file && <span>{t("Selecione o arquivo original para abrir esta gravação.")}</span>}
      {videoSha && recording && <small>{t("SHA-256 verificado · ")}{videoSha}</small>}
      {pilot && !recording && videoSha && <p>{collection ? t("O SHA-256 do arquivo difere do original desta gravação.")
        : t("O nome, tamanho, hash, protocolo ou dimensões do vídeo não correspondem ao experimento e ao plano importado.")}</p>}
      {recording && <p>{recording.videoId} · {recording.protocol} · {t(partitionLabels[recording.partition])}{t(" · PTS obtido por FFprobe")}</p>}
      {collectionRecordings.length > 0 && <div className="validation-actions">
        <Button variant="secondary" disabled={busy || !developmentReferences.length}
          onClick={() => void exportCollection("development", developmentReferences)}>{t("Exportar referências de desenvolvimento")}</Button>
        <Button variant="secondary" disabled={busy || !testReferences.length}
          onClick={() => void exportCollection("test", testReferences)}>{t("Exportar referências de teste")}</Button>
        {!developmentReferences.length && !testReferences.length && <p>{t("Carregue um plano com os animais e as partições definidos para exportar o conjunto.")}</p>}
      </div>}
    </section>
    {recording && <div className="validation-layout">
      <section className="panel">
        <div className="validation-controls">
          <SelectMenu label={t("Trecho")} value={mode} onChange={setMode} options={[{value:"frames",label:t("Frames do piloto ({0})", recording.frames.length)},...recording.clips.map(item=>({value:String(item.clipIndex),label:t("Clipe {0} · {1}–{2} s", item.clipIndex+1, item.startSec.toFixed(1), item.endSec.toFixed(1))}))]}/>
          <Button variant="secondary" disabled={busy || framePosition === 0} onClick={() => setFramePosition(index => index - 1)}>{t("Frame anterior")}</Button>
          <Button variant="secondary" disabled={busy || framePosition >= frames.length - 1} onClick={() => setFramePosition(index => index + 1)}>{t("Próximo frame")}</Button>
          {plannedPoints.length > 0 && <Button variant="secondary" disabled={busy || !nextPending} onClick={goToPendingPoint}>{t("Próximo ponto pendente")}</Button>}
          <span>Frame {current?.frameIndex ?? "—"} · {current?.timestampSec.toFixed(3) ?? "—"} s · {framePosition + 1}/{frames.length}</span>
        </div>
        <div className="validation-video-stage" style={{ aspectRatio: `${recording.width} / ${recording.height}` }}>
          {videoUrl && <video key={recording.videoSha256} ref={videoRef} src={videoUrl} preload="auto" playsInline muted
            onLoadedMetadata={event => { event.currentTarget.currentTime = seekTime ?? 0; }}
            onLoadedData={confirmPresentedFrame} onCanPlay={confirmPresentedFrame} onSeeked={confirmPresentedFrame}
            onError={() => { setFrameConfirmed(false); setMessage(t("Não foi possível reproduzir o original neste dispositivo.")); }} />}
          <svg ref={overlayRef} viewBox={`0 0 ${recording.width} ${recording.height}`}
            preserveAspectRatio="xMidYMid meet" onPointerDown={placePoint} aria-label={t("Marcar ponto de referência humana")}>
            {point && visibility === "visible" && <circle cx={point.x} cy={point.y} r={Math.max(4, recording.width / 160)} fill="#f5c64d" stroke="#141a17" strokeWidth="2" />}
          </svg>
        </div>
        <p>{frameConfirmed ? t("Frame apresentado confirmado no tempo PTS selecionado.") : t("Aguardando apresentação do frame selecionado. Anotação bloqueada.")}</p>
      </section>
      <aside className="panel validation-form">
        <h2>{t("Anotação independente")}</h2>
        <label>{t("Identificador do anotador ")}<input value={annotatorId} disabled={busy} onChange={event => setAnnotatorId(event.target.value)} placeholder={t("observador_1")} /></label>
        <label>Animal <input value={recording.animalId ?? animalId} readOnly={Boolean(recording.animalId)} disabled={busy}
          onChange={event => setAnimalId(event.target.value)} /></label>
        {plannedPoints.length > 0 && <p>{plannedPoints.length - pending.length}/{plannedPoints.length}{t(" pontos enviados ou aprovados para este anotador.")}</p>}
        <SelectMenu label={t("Ponto")} disabled={busy} value={customKeypoint || !keypoints.includes(keypoint) ? "custom" : keypoint}
          onChange={value=>{setCustomKeypoint(value === "custom");if(value !== "custom")setKeypoint(value);}}
          options={[...keypoints.map(value=>({value,label:anatomyPlan ? t(wistarAnatomy[value as keyof typeof wistarAnatomy][0]) : value})),{value:"custom",label:t("Outro ponto…")}]}/>
        {(customKeypoint || !keypoints.includes(keypoint)) && <label>{t("Nome do ponto ")}<input value={keypoint} onChange={event=>setKeypoint(event.target.value)}/></label>}
        <small>{anatomyPlan ? t(anatomyPoint?.[1] ?? "Registre a definição do ponto adicional junto com o protocolo.") : <>{t("Use uma definição fixa por protocolo. ")}<code>box_center</code>{t(" é o centro geométrico de uma caixa e ")}<code>body_center</code>{t(" é anatômico.")}</>}</small>
        <SelectMenu label={t("Visibilidade")} disabled={busy} value={visibility} onChange={value=>{setVisibility(value as Visibility);setPoint(null);}} options={Object.entries(visibilityLabels).map(([value,label])=>({value,label:anatomyPlan && value === "not_visible" ? t("Fora do quadro") : t(label)}))}/>
        {visibility === "visible" ? <p>{point ? `x ${point.x.toFixed(1)} · y ${point.y.toFixed(1)} px` : t("Clique no vídeo para marcar o ponto.")}</p>
          : <p>{t("Sem coordenada: a visibilidade ficará registrada sem inventar uma posição.")}</p>}
        <p>{t("Status: ")}<strong>{selected?.status ?? t("não anotado")}</strong>{selected && t(" · revisão {0}", selected.revision)}</p>
        {frameRows.length > 0 && <div className="validation-observers"><strong>{t("Anotações neste frame")}</strong>
          {frameRows.map(row => <button type="button" key={row.id}
            onClick={() => { setAnnotatorId(row.annotatorId); setAnimalId(row.animalId); setKeypoint(row.keypoint); }}>
            {row.annotatorId} · {row.animalId} · {row.keypoint} · {row.status}
          </button>)}</div>}
        <div className="validation-actions"><Button disabled={busy || !frameConfirmed || !rowsReady || !annotatorId.trim() || !currentAnimal} onClick={() => void save(false)}>{t("Salvar rascunho")}</Button>
          <Button disabled={busy || !frameConfirmed || !rowsReady || !annotatorId.trim() || !currentAnimal} onClick={() => void save(true)}>
            {anatomyPoint && mode === "frames" && nextPending ? t("Enviar e avançar") : t("Enviar para revisão")}
          </Button></div>
        <label>{t("Identificador do revisor ")}<input value={reviewerId} onChange={event => setReviewerId(event.target.value)} placeholder={t("revisor_1")} /></label>
        <div className="validation-actions"><Button disabled={!canReview} onClick={() => void review(true)}>{t("Aprovar")}</Button>
          <Button variant="secondary" disabled={!canReview} onClick={() => void review(false)}>{t("Rejeitar")}</Button></div>
        <p>{rows.length}{t(" anotações neste vídeo · ")}{rows.filter(row => row.status === "approved").length}{t(" aprovadas. Dois observadores podem anotar o mesmo frame; o comparador exigirá escolha explícita quando houver duplicatas.")}</p>
        <div className="validation-actions"><Button variant="secondary" disabled={!rows.length} onClick={() => downloadText(`human-reference-${recording.videoId}.csv`, humanReferenceCsv(rows), "text/csv;charset=utf-8")}>{t("Exportar CSV")}</Button>
          <Button variant="secondary" disabled={!rows.length} onClick={() => downloadText(`human-reference-${recording.videoId}.json`, JSON.stringify({
            schemaVersion: 1, anatomySchema: pilot?.anatomySchema, selectionVersion: pilot?.selectionVersion, recording, annotations: rows,
          }, null, 2), "application/json")}>{t("Exportar JSON")}</Button>
          <Button variant="secondary" onClick={() => void exportHistory()}>{t("Exportar histórico")}</Button></div>
      </aside>
    </div>}
    {message && <p role="status" className="validation-message">{message}</p>}
    {!isTauriRuntime() && <p>{t("Salvamento de referências humanas disponível no aplicativo desktop.")}</p>}
  </div>;
}

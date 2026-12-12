import { t } from "../../i18n";
import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { parseCanonicalPoseCsv } from "../../lib/csv";
import type { ArenaConfig, CorrectionEvent, PoseSample, RadialMazeGeometry, SilhouetteMotionFeatures, VideoMetadata, VideoPreparation } from "../../types";
import { getStagedVideoSha256, stageVideo, type HybridBundleId, type VideoPreparationProgress } from "../colab/analysis";
import { scalePoseToOriginal } from "../colab/videoGeometry";
import { sessionCache, trackingResultCache } from "../../lib/session-cache";
import type { RamRewardAssessment } from "../../lib/radial-maze/rewards";

export type ResnetDModels = { pose: boolean; learnedLocalizer: boolean };
export type LocalEnvironment = { ready: boolean; version?: string; message?: string; openclAvailable?: boolean; oftResnetD?: ResnetDModels };
export type LocalJob = {
  jobId: string;
  experimentId: string;
  state: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  error: string | null;
  createdAt: string;
  startedAt?: string | null;
  videoSha256: string;
  uploadId: string;
  config: Record<string, unknown> & { videoPreparation?: VideoPreparation };
  report: { queueMessage?: string; queuePercent?: number; elapsedSec?: number; phase?: string; referenceFrames?: number; framesProcessed?: number | null; totalFrames?: number | null; processingFps?: number | null; observationCoveragePct?: number; computeBackend?: string;
    counts?: { missing?: number };
    analysisStartSec?: number; analysisStartFrame?: number;
    sessionObservationCoveragePct?: number;
    anatomyFramesProcessed?: number; anatomyProcessingFps?: number | null; anatomyCalibrating?: boolean; anatomyBackend?: string; anatomyError?: string;
    orientationRecoveryFramesProcessed?: number; orientationRecoveryFramesTotal?: number;
    wistarLab?: { modelId?: "oft_resnet50_d"; modelVersion: string; modelSha256: string; frames: number; counts: Record<string, number>;
      cropSource?: string; localizerSha256?: string;
      cpuThreads?: number; batchSize?: number; backend?: string; experimental: true;
      orientationRecovery?: { policy: "conservative_v2"; records: number; newSigned: number; newUnsigned: number;
        newCrops: number; headDirectionOnly: number; elapsedSec: number } };
    layers?: {version:string}; rearing?: {state:"model_unavailable"|"classified"|"proposed"|"insufficient_evidence";message:string;candidates:{frameIndex:number;timestampSec:number}[]};
    validObservationCoveragePct?: number; reviewRequiredFrames?: number;
    trackingObservedCoveragePct?: number; trackingObservedFrames?: number; geometryRejectedFrames?: number;
    kalmanUpdateCount?: number; reasonCounts?: Record<string, number>; qualityReasonCounts?: Record<string, number>;
    backgroundReference?: { method: string; sampledFrames: number; frozen: boolean } | null;
    segmentationSelection?: { mode: "dark" | "light"; threshold: number; sampledFrames: number; inspectedFrames?: number; validFrames?: number; method: string } | null;
    cameraMotionState?: "stable" | "compensated" | "drift" | "unavailable"; cameraUncertainFrames?: number;
    cameraMotionPx?: number | null; cameraCorrectedFrames?: number; cameraMaxMotionPx?: number | null;
    cameraRegistration?: "floor_affine_v1";
    trackingTermination?: { reason: string; timestampSec?: number } | null;
    rewardAssessment?: RamRewardAssessment };
};

export const cachedLocalResult = (jobId: string) => trackingResultCache.peek<PoseSample[]>([jobId]);
export const loadLocalResult = (jobId: string) => trackingResultCache.read([jobId], () => invoke<PoseSample[]>("get_local_tracking_result", { jobId }));
export async function stageLocalOriginal(experimentId: string, video: VideoMetadata, file: File | undefined,
  onProgress: (progress: number, message: string, detail?: VideoPreparationProgress) => void) {
  const cached = await invoke<{ originalUploadId: string | null; originalSha256: string } | null>("get_staged_analysis_video", {
    experimentId, filename: video.filename, size: video.sizeBytes, expectedSha256: video.sha256,
    preferredUploadId: video.preparation?.uploadId, adaptive: false,
  });
  if (cached?.originalUploadId) return { uploadId: cached.originalUploadId, originalSha256: cached.originalSha256 };
  if (!file) return null;
  if (file.name !== video.filename || file.size !== video.sizeBytes) throw new Error(t("Selecione o vídeo original deste experimento."));
  const uploadId = await stageVideo(experimentId, file, onProgress);
  const originalSha256 = await getStagedVideoSha256(uploadId);
  if (video.sha256 && video.sha256 !== originalSha256) throw new Error(t("O SHA-256 não corresponde ao vídeo do experimento."));
  return { uploadId, originalSha256 };
}
export async function loadLocalOpenFieldResult(jobId: string) {
  const result = await invoke<{ csv: string; width: number; height: number; preparation: VideoPreparation } | null>(
    "get_local_wistar_result", { jobId },
  );
  return result ? scalePoseToOriginal(parseCanonicalPoseCsv(result.csv), result, result.preparation) : loadLocalResult(jobId);
}
export async function loadLocalAuditVideo(jobId: string, render = false) {
  const { videoPath, videoError, needsRefresh } = await invoke<{ videoPath: string | null; videoError: string | null; needsRefresh?:boolean }>(
    "get_local_audit_video", { jobId, render },
  );
  return { videoPath, videoUrl: videoPath ? convertFileSrc(videoPath)+(render ? `?v=${Date.now()}` : "") : null, videoError, needsRefresh };
}
export const getLocalEnvironment = () => invoke<LocalEnvironment>("get_local_tracking_environment");
export const setupLocalEnvironment = () => invoke<LocalEnvironment>("setup_local_tracking_environment");
export async function prepareWistarLab(onProgress: (message: string) => void) {
  const progress = new Channel<{ phase: "runtime" | "accelerators" } | { phase: "weights"; percent: number }>();
  progress.onmessage = update => onProgress(update.phase === "weights" ? t("Baixando Wistar Lab V1 · {0}%", update.percent)
    : update.phase === "accelerators" ? t("Preparando aceleração gráfica") : t("Preparando o runtime do Wistar Lab V1"));
  await invoke<void>("prepare_wistar_lab", { progress });
}
export async function prepareOftResnetD(learnedLocalizer: boolean, onProgress: (message: string) => void) {
  const progress = new Channel<{ phase: "runtime" | "weights" }>();
  progress.onmessage = update => onProgress(update.phase === "weights"
    ? t("Preparando os modelos certificados do ResNet-50 D") : t("Preparando o runtime ONNX"));
  await invoke<void>("prepare_oft_resnet50_d", { learnedLocalizer, progress });
}
export const cachedLocalJobs = (experimentId: string) => sessionCache.peek<LocalJob[]>(["localJobs", experimentId]);
// Tracking panels poll explicitly; the rearing workspace can reuse their latest snapshot.
export const listLocalJobs = (experimentId: string, refresh = true) => sessionCache.read(["localJobs", experimentId], () => invoke<LocalJob[]>("list_local_tracking_jobs", { experimentId }), refresh);
export const listLocalQueue = (watched: string[]) => invoke<LocalJob[]>("list_local_analysis_queue", { watched });
export const startLocalJob = (experimentId: string, uploadId: string, config: Record<string, unknown>,
  videoOptions?: { optimizeVideo: boolean; expectedVideoSha256?: string; ramFallback?: Record<string, unknown> }) =>
  invoke<LocalJob>("start_local_tracking", { experimentId, uploadId, config, ...videoOptions });
export const startLocalWistar = (experimentId: string, uploadId: string, originalSha256: string,
  original: { width: number; height: number }, arena: ArenaConfig & { videoWidth: number; videoHeight: number },
  modelBundleId: HybridBundleId) =>
  invoke<LocalJob>("start_local_wistar", { experimentId, uploadId, originalSha256,
    width: original.width, height: original.height, arena, modelBundleId });
export const cancelLocalJob = (jobId: string) => invoke<void>("cancel_local_tracking", { jobId });
export type LocalFstResult = {
  schemaVersion: "fst-local-presence-1"; protocol: "forced_swim"; engineId: string;
  analysisStatus: "EXPERIMENTAL_NOT_FOR_BEHAVIOR"; runId: string;
  video: { sha256: string; width: number; height: number; fps: number; frameCount: number };
  subjects: { animalId: string; subjectId: string }[];
  tanks: { animalId: string; roiPx: { x: number; y: number; width: number; height: number } }[];
  frames: { frame: number; timestampSec: number; animalId: string; presence: "IN_TANK" | "NOT_IN_TANK" | "UNCERTAIN";
    classification: "NOT_CLASSIFIED"; bodyScore: number; motionFeatures?: SilhouetteMotionFeatures | null;
    contour?: { x: number; y: number }[] | null;
    bbox: { x: number; y: number; width: number; height: number } | null }[];
  behaviorMetrics: null;
};
export const startLocalFst = (experimentId: string, uploadId: string, config: Record<string, unknown>, expectedVideoSha256?: string) =>
  invoke<LocalJob>("start_local_fst", { experimentId, uploadId, config, expectedVideoSha256 });
export const loadLocalFstResult = (jobId: string) => invoke<LocalFstResult>("get_local_fst_result", { jobId });

export const listRamReviewEvents = (jobId: string) => invoke<CorrectionEvent[]>("list_ram_review_events", { jobId });
export function assessSavedRamRewards(jobId: string, geometry: RadialMazeGeometry) {
  const { walkableMaskVersion: maskVersion, revision: geometryRevision } = geometry;
  const cups = geometry.arms.filter(arm => arm.baited).map(arm => ({ id: arm.id, polygonPx: arm.cupPolygonPx }));
  return sessionCache.read(["ramRewards", jobId, maskVersion, String(geometryRevision), JSON.stringify(cups)],
    () => invoke<RamRewardAssessment>("assess_saved_ram_rewards", { jobId, maskVersion, geometryRevision, cups }));
}
export const appendRamReviewEvent = (jobId: string, event: CorrectionEvent) => invoke<void>("append_ram_review_event", { jobId, event });

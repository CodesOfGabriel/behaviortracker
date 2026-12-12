import { t } from "../../i18n";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { ArenaConfig, ForcedSwimExperiment, RadialMazeExperiment, VideoMetadata, VideoPreparation } from "../../types";
import { listen } from "@tauri-apps/api/event";
import { preparedGeometry, scaleTanksToUpload } from "./videoGeometry";

const STAGING_CHUNK_SIZE = 4 * 1024 * 1024;
export type HybridBundleId = "wistar_df_v1" | "wistar_df_v2";
export const LATEST_HYBRID_BUNDLE_ID: HybridBundleId = "wistar_df_v2";
export type HybridBundleStatus = { bundleId: HybridBundleId; installed: boolean; remoteAvailable?: boolean; error: string | null };

export function getHybridBundleStatus(bundleId: HybridBundleId) {
  return invoke<HybridBundleStatus>("hybrid_bundle_status", { bundleId });
}

export function getHybridBundleAvailability(bundleId: HybridBundleId) {
  return invoke<HybridBundleStatus>("hybrid_bundle_available", { bundleId });
}

export function importHybridBundle(bundleId: HybridBundleId, sourceDirectory: string) {
  return invoke<HybridBundleStatus>("import_hybrid_bundle", { bundleId, sourceDirectory });
}

export type ColabJob = {
  jobId: string;
  experimentId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  stage: string;
  progress: number;
  message: string;
  runtimeName: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  events: ColabJobEvent[];
  diagnostic?: DiagnosticRange | null;
  resultsReady?: boolean;
  training?: boolean;
  customModel?: boolean;
  engineId?: "superanimal_video_adapt_b_legacy" | "wistar_superanimal_hybrid_v1" | "fst_superanimal_quadruped_v1" | "wistar_ram_hybrid_v1";
  modelBundleId?: string | null;
  protocol?: "open_field" | "forced_swim" | "radial_arm_maze" | null;
};

export type DiagnosticRange = { startSec: number; endSec: number };

export type ColabJobEvent = {
  id: number;
  stage: string;
  status: ColabJob["status"];
  progress: number;
  message: string;
  createdAt: string;
};

type VideoStaging = {
  uploadId: string;
  expectedSize: number;
  receivedSize: number;
};

export function checkVideoStaging(experimentId: string, uploadId: string, source?: boolean) {
  return invoke<boolean>("check_video_staging", { experimentId, uploadId, ...(source && { source }) });
}

export async function stageVideo(
  experimentId: string,
  file: File,
  onProgress: (progress: number, message: string, detail?: VideoPreparationProgress) => void,
) {
  const staging = await invoke<VideoStaging>("begin_video_staging", {
    experimentId,
    filename: file.name,
    expectedSize: file.size,
  });

  onProgress(0, t("Copiando vídeo para o desktop"), { uploadId: staging.uploadId, phase: "staging", percent: 0, remainingSec: null });

  let offset = 0;
  let reportedPercent = 0;
  while (offset < file.size) {
    const end = Math.min(offset + STAGING_CHUNK_SIZE, file.size);
    const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    await invoke<VideoStaging>("append_video_staging_raw", bytes, {
      headers: { "x-upload-id": staging.uploadId, "x-offset": String(offset) },
    });
    offset = end;
    const percent = Math.min(99, Math.round((offset / file.size) * 100));
    if (percent === reportedPercent) continue;
    reportedPercent = percent;
    onProgress(
      percent,
      t("Copiando vídeo para o desktop"),
      { uploadId: staging.uploadId, phase: "staging", percent, remainingSec: null },
    );
  }

  onProgress(0, t("Validando integridade da cópia local"), { uploadId: staging.uploadId, phase: "checking", percent: null, remainingSec: null });
  await invoke<VideoStaging>("finish_video_staging", { uploadId: staging.uploadId });
  onProgress(100, t("Cópia local concluída"), { uploadId: staging.uploadId, phase: "staging", percent: 100, remainingSec: 0 });
  return staging.uploadId;
}

export function startColabJob(experimentId: string, uploadId: string,
  workload: { width: number; height: number; durationSec: number }, arena: ArenaConfig,
  engineId: "superanimal_video_adapt_b_legacy" | "wistar_superanimal_hybrid_v1" = "wistar_superanimal_hybrid_v1",
  modelBundleId: HybridBundleId = LATEST_HYBRID_BUNDLE_ID) {
  return invoke<ColabJob>("start_colab_analysis", {
    request: { experimentId, uploadId, workload, arena: { ...arena, videoWidth: workload.width, videoHeight: workload.height },
      engineId, ...(engineId === "wistar_superanimal_hybrid_v1" ? { modelBundleId } : {}) },
  });
}

export function startFstJob(experiment: ForcedSwimExperiment, preparation: VideoPreparation) {
  const geometry = preparedGeometry(experiment.video, preparation);
  return invoke<ColabJob>("start_colab_analysis", { request: {
    experimentId: experiment.id, uploadId: preparation.uploadId,
    workload: { width: geometry.width, height: geometry.height, durationSec: experiment.video.durationSec },
    engineId: "fst_superanimal_quadruped_v1", fst: { title: experiment.title, group: experiment.group, notes: experiment.notes,
      sourceWidth: experiment.video.width, sourceHeight: experiment.video.height,
      preparationPolicyVersion: preparation.policyVersion,
      subjects: experiment.subjects, tanks: scaleTanksToUpload(experiment.tanks, experiment.video, preparation) },
  } });
}

export function startRamJob(experiment: RadialMazeExperiment, preparation: VideoPreparation) {
  const geometry = preparedGeometry(experiment.video, preparation);
  const polygon = experiment.geometry.walkablePolygonPx;
  if (!polygon || polygon.length < 3) throw new Error(t("Selecione toda a área analisável do labirinto antes de iniciar o Colab."));
  return invoke<ColabJob>("start_colab_analysis", { request: {
    experimentId: experiment.id, uploadId: preparation.uploadId,
    workload: { width: geometry.width, height: geometry.height, durationSec: experiment.video.durationSec },
    engineId: "wistar_ram_hybrid_v1", modelBundleId: LATEST_HYBRID_BUNDLE_ID,
    ram: { revision: experiment.geometry.revision, walkableMaskVersion: experiment.geometry.walkableMaskVersion,
      walkablePolygonPx: polygon.map(point => ({ x: point.x * geometry.scaleX, y: point.y * geometry.scaleY })),
      rewardCups: experiment.geometry.arms.filter(arm => arm.baited).map(arm => ({ id: arm.id,
        polygonPx: arm.cupPolygonPx.map(point => ({ x: point.x * geometry.scaleX, y: point.y * geometry.scaleY })) })),
      sourceWidth: experiment.video.width, sourceHeight: experiment.video.height,
      preparationPolicyVersion: preparation.policyVersion },
  } });
}

export function getStagedVideoSha256(uploadId: string) {
  return invoke<string>("get_video_staging_sha256", { uploadId });
}

export function getColabJobPreparation(experimentId: string, jobId: string) {
  return invoke<VideoPreparation | null>("get_colab_job_preparation", { experimentId, jobId });
}

export async function loadStagedVideo(experimentId: string, uploadId: string) {
  const path = await invoke<string>("get_staged_video_path", { experimentId, uploadId });
  return convertFileSrc(path);
}

export async function loadFstArtifacts(jobId: string) {
  const files = await invoke<{ name: string; path: string }[]>("get_fst_job_artifacts", { jobId });
  return files.map(file => ({ ...file, url: convertFileSrc(file.path) }));
}

export async function loadRamArtifacts(jobId: string) {
  const files = await invoke<{ name: string; path: string }[]>("get_ram_job_artifacts", { jobId });
  return files.map(file => ({ ...file, url: convertFileSrc(file.path) }));
}

export function loadFstManifest(jobId: string) {
  return invoke<Record<string, unknown>>("get_fst_job_manifest", { jobId });
}

export async function prepareVideo(experimentId: string, file: File, metadata: { width: number; height: number },
  onProgress: (progress: number, message: string, detail?: VideoPreparationProgress) => void): Promise<VideoPreparation> {
  const uploadId = await stageVideo(experimentId, file, onProgress);
  return prepareStagedVideo(uploadId, metadata, onProgress);
}

export type VideoPreparationProgress = { uploadId: string; phase: "staging" | "checking" | "encoding" | "verifying" | "complete"; percent: number | null; remainingSec: number | null };

export function videoPreparationMessage(message: string) {
  const optimized = /^Cópia otimizada: (\d+) × (\d+) px, áudio removido, frames e tempos conferidos\. A compactação altera os pixels\.$/.exec(message);
  return optimized
    ? t("Cópia otimizada: {0} × {1} px, áudio removido, frames e tempos conferidos. A compactação altera os pixels.", optimized[1], optimized[2])
    : t(message);
}

export async function listenToPreparation(uploadId: string,
  onProgress: (progress: number, message: string, detail?: VideoPreparationProgress) => void) {
  return listen<VideoPreparationProgress>("video-preparation-progress", event => {
    const detail = event.payload;
    if (detail.uploadId !== uploadId) return;
    const message = detail.phase === "encoding" ? t("Otimizando vídeo para análise")
      : detail.phase === "verifying" ? t("Conferindo frames e tempos")
      : detail.phase === "complete" ? t("Preparação concluída") : t("Verificando compatibilidade do vídeo");
    onProgress(detail.percent ?? 0, message, detail);
  }).catch(() => () => {});
}

async function prepareStagedVideo(uploadId: string, metadata: { width: number; height: number },
  onProgress: (progress: number, message: string, detail?: VideoPreparationProgress) => void, adaptive = false) {
  onProgress(0, adaptive ? t("Verificando a compatibilidade do vídeo") : t("Verificando o vídeo antes da otimização · o original permanece intacto"));
  const unlisten = await listenToPreparation(uploadId, (percent, message, detail) =>
    onProgress(percent, adaptive && detail?.phase === "encoding" ? t("Convertendo vídeo para H.264")
      : adaptive && detail?.phase === "verifying" ? t("Conferindo quadros e timestamps") : message, detail));
  let preparation: VideoPreparation;
  try {
    preparation = await invoke<VideoPreparation>("prepare_analysis_video", {
      uploadId, width: metadata.width, height: metadata.height, ...(adaptive ? { fstAdaptive: true } : {}),
    });
  } finally {
    unlisten();
  }
  onProgress(100, `${videoPreparationMessage(preparation.message)}${preparation.cacheHit ? ` · ${t("Cache reutilizado")}` : ""}`);
  return preparation;
}

type CachedAnalysisVideo = {
  originalUploadId: string | null;
  originalSha256: string;
  preparation: VideoPreparation | null;
};

export async function prepareColabVideo(experimentId: string, video: VideoMetadata, file: File | undefined,
  onProgress: (progress: number, message: string, detail?: VideoPreparationProgress) => void, adaptive = false) {
  const cached = await invoke<CachedAnalysisVideo | null>("get_staged_analysis_video", {
    experimentId, filename: video.filename, size: video.sizeBytes, expectedSha256: video.sha256,
    preferredUploadId: video.preparation?.uploadId, adaptive,
  });
  if (cached?.preparation) {
    onProgress(100, cached.preparation.status === "optimized" ? t("Reutilizando o vídeo otimizado do projeto") : t("Reutilizando o vídeo do projeto"));
    return { preparation: cached.preparation, originalSha256: cached.originalSha256 };
  }
  if (cached?.originalUploadId) {
    const preparation = await prepareStagedVideo(cached.originalUploadId, video, onProgress, adaptive);
    return { preparation, originalSha256: cached.originalSha256 };
  }
  if (!file) return null;
  if (file.name !== video.filename || file.size !== video.sizeBytes) {
    throw new Error(t("Selecione o mesmo arquivo de vídeo usado para criar o experimento."));
  }
  const originalUploadId = await stageVideo(experimentId, file, onProgress);
  const originalSha256 = await getStagedVideoSha256(originalUploadId);
  if (video.sha256 && originalSha256 !== video.sha256) {
    throw new Error(t("O SHA-256 do arquivo selecionado não corresponde ao vídeo original do experimento."));
  }
  const preparation = await prepareStagedVideo(originalUploadId, video, onProgress, adaptive);
  return { preparation, originalSha256 };
}

export type ColabVideoArtifact = { jobId: string; videoPath: string | null; previousVideoPath?: string | null; videoError: string | null; needsActivityRebuild?: boolean };
export async function loadColabVideo(jobId: string) {
  const artifact = await invoke<ColabVideoArtifact>("get_colab_job_video", { jobId });
  return { ...artifact, videoUrl: artifact.videoPath ? convertFileSrc(artifact.videoPath) : null };
}

export function rebuildColabActivityVideo(experimentId: string, jobId: string, arena: ArenaConfig, video: Pick<VideoMetadata, "width" | "height">) {
  return invoke<void>("rebuild_colab_activity_video", {
    experimentId, jobId, arena: { ...arena, videoWidth: video.width, videoHeight: video.height },
  });
}

export function loadColabJob(jobId: string) {
  return invoke<ColabJob>("get_colab_job", { jobId });
}

export function loadLatestColabJob(experimentId: string) {
  return invoke<ColabJob | null>("get_latest_colab_job", { experimentId });
}

export function loadColabJobs(experimentId: string) {
  return invoke<ColabJob[]>("list_colab_jobs", { experimentId });
}

export function loadColabResult(jobId: string) {
  return invoke<string>("get_colab_job_result", { jobId });
}

export function loadColabLog(jobId: string) {
  return invoke<string>("get_colab_job_log", { jobId });
}

export async function waitForColabJob(
  jobId: string,
  onUpdate: (job: ColabJob) => void,
) {
  for (;;) {
    const job = await loadColabJob(jobId);
    onUpdate(job);
    if (job.status === "succeeded" || job.status === "failed") return job;
    await new Promise((resolve) => window.setTimeout(resolve, 1_500));
  }
}

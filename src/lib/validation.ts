import { t } from "../i18n";
export type ValidationFrame = { frameIndex: number; timestampSec: number; seekSec?: number; reviewCategory?: string };
export type ValidationClip = { clipIndex: number; startFrame: number; endFrame: number; startSec: number; endSec: number; frames: ValidationFrame[]; reviewCategory?: string };
export type ValidationRecording = {
  videoId: string; protocol: string; partition: "development" | "holdout" | "train" | "validation" | "test" | "unassigned";
  filename: string; videoSha256: string; width: number; height: number;
  animalId?: string;
  timingSource: "ffprobe_best_effort_pts"; frames: ValidationFrame[]; clips: ValidationClip[];
};
export type ValidationPilot = { schemaVersion: 1; selectionVersion: string; seed: number; anatomySchema?: "wistar_anatomy_v1"; recordings: ValidationRecording[] };
export type HumanAnnotation = {
  id: string; experimentId: string; videoSha256: string; frameIndex: number; timestampSec: number;
  animalId: string; keypoint: string; xPx: number | null; yPx: number | null;
  visibility: "visible" | "occluded" | "not_visible" | "uncertain";
  annotatorId: string; status: "draft" | "submitted" | "approved" | "rejected";
  reviewerId: string | null; revision: number; createdAt: string; updatedAt: string;
};
export type HumanAnnotationRevision = HumanAnnotation & { supersededAt: string };

export const WISTAR_LANDMARKS = ["nose", "head_midpoint", "neck", "mid_back", "tail_base"] as const;
export type ReferenceCollectionPartition = "development" | "test";
const canonicalPoints = new Set<string>(WISTAR_LANDMARKS);

export const referenceAnnotationScope = (digest: string) => `oft-reference-${digest.toLowerCase()}`;

export function referenceCollectionRecordings(pilot: ValidationPilot | null, partition: ReferenceCollectionPartition) {
  const recordings = pilot?.anatomySchema === "wistar_anatomy_v1"
    ? pilot.recordings.filter(item => item.protocol === "open_field") : [];
  if (recordings.some(item => !item.animalId?.trim() || !["train", "validation", "test"].includes(item.partition))) return [];
  return recordings.filter(item => partition === "test" ? item.partition === "test" : item.partition !== "test");
}

export function buildReferenceCollection(recordings: ValidationRecording[], rows: HumanAnnotation[],
  partition: ReferenceCollectionPartition, selectionVersion: string) {
  const references = recordings.flatMap(recording => {
    const targets = new Map(recording.frames.map(frame => [frame.frameIndex, frame.timestampSec]));
    const unique = new Set<string>();
    const annotations = rows.filter(row => {
      if (row.status !== "approved" || row.videoSha256 !== recording.videoSha256
        || row.experimentId !== referenceAnnotationScope(recording.videoSha256) || row.animalId !== recording.animalId
        || !canonicalPoints.has(row.keypoint)) return false;
      const time = targets.get(row.frameIndex);
      if (time === undefined || !Number.isFinite(row.timestampSec) || Math.abs(row.timestampSec - time) > .001) return false;
      const key = `${row.frameIndex}:${row.keypoint}`;
      if (unique.has(key)) throw new Error(t("{0} tem aprovações duplicadas no quadro {1}.", recording.filename, row.frameIndex));
      unique.add(key);
      return true;
    });
    if (partition === "test" && unique.size !== targets.size * canonicalPoints.size) {
      throw new Error(t("Faltam pontos aprovados em {0}. O teste exige os cinco pontos em cada quadro do plano.", recording.filename));
    }
    return annotations.length ? [{ recording, annotations }] : [];
  });
  if (!references.length) throw new Error(t("Nenhuma referência aprovada para os quadros desta partição."));
  return {
    kind: "oft-pose-reference-collection",
    schemaVersion: 1,
    anatomySchema: "wistar_anatomy_v1",
    selectionVersion,
    partition,
    references,
  };
}

function frame(value: unknown): value is ValidationFrame {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.frameIndex === "number" && Number.isSafeInteger(item.frameIndex) && item.frameIndex >= 0
    && typeof item.timestampSec === "number" && Number.isFinite(item.timestampSec) && item.timestampSec >= 0
    && (item.seekSec === undefined || typeof item.seekSec === "number" && Number.isFinite(item.seekSec) && item.seekSec >= item.timestampSec);
}

export function parseValidationPilot(text: string): ValidationPilot {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object") throw new Error(t("Manifesto de validação inválido."));
  const pilot = value as ValidationPilot;
  if (pilot.schemaVersion !== 1 || !Array.isArray(pilot.recordings) || !pilot.recordings.length
    || typeof pilot.selectionVersion !== "string" || !Number.isSafeInteger(pilot.seed)
    || (pilot.anatomySchema !== undefined && pilot.anatomySchema !== "wistar_anatomy_v1")) {
    throw new Error(t("Manifesto de validação incompatível."));
  }
  const digests = new Set<string>();
  for (const recording of pilot.recordings) {
    if (!recording || typeof recording.videoId !== "string" || !recording.videoId.trim()
      || typeof recording.filename !== "string" || !recording.filename.trim()
      || typeof recording.videoSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(recording.videoSha256)
      || !["development", "holdout", "train", "validation", "test", "unassigned"].includes(recording.partition)
      || (recording.animalId !== undefined && (typeof recording.animalId !== "string" || !recording.animalId.trim()))
      || recording.timingSource !== "ffprobe_best_effort_pts" || !Number.isSafeInteger(recording.width) || recording.width <= 0
      || !Number.isSafeInteger(recording.height) || recording.height <= 0 || !Array.isArray(recording.frames)
      || !recording.frames.length || !recording.frames.every(frame) || !Array.isArray(recording.clips)
      || recording.clips.some(clip => !Array.isArray(clip.frames) || !clip.frames.length || !clip.frames.every(frame))) {
      throw new Error(t("Vídeo ou frames inválidos no manifesto de validação."));
    }
    const digest = recording.videoSha256.toLowerCase();
    if (digests.has(digest)) throw new Error(t("O plano contém gravações duplicadas."));
    digests.add(digest);
    recording.videoSha256 = digest;
  }
  return pilot;
}

function cell(value: string | number | null | undefined): string {
  const text = value == null ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function humanReferenceCsv(annotations: HumanAnnotation[]): string {
  const header = ["frame_index", "animal_id", "keypoint", "x_px", "y_px", "approved", "visibility",
    "annotator_id", "reviewer_id", "video_sha256", "experiment_id", "timestamp_sec", "annotation_id", "revision", "status", "annotation_source"];
  const rows = annotations.map(item => [item.frameIndex, item.animalId, item.keypoint, item.xPx,
    item.yPx, item.status === "approved" ? "true" : "false", item.visibility, item.annotatorId,
    item.reviewerId, item.videoSha256, item.experimentId, item.timestampSec, item.id, item.revision, item.status, "human"]);
  return [header, ...rows].map(row => row.map(cell).join(",")).join("\n") + "\n";
}

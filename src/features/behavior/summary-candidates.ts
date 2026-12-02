import { listLocalJobs } from "../local/api";
import { loadColabRearingProposals, loadLocalRearingPreview } from "./api";
import type { OpenFieldExperiment } from "../../types";

export async function loadSummaryCandidates(experiment: OpenFieldExperiment) {
  const selection = experiment.trackingSelection;
  if (!selection) return null;
  if (selection.engine === "colab") return loadColabRearingProposals(experiment.id, selection.jobId);
  const digest = experiment.video.sha256;
  if (!digest) return null;
  const [preview, local] = await Promise.allSettled([
    loadLocalRearingPreview(experiment.id, selection.jobId, digest), listLocalJobs(experiment.id, false),
  ]);
  if (preview.status === "fulfilled" && preview.value) return preview.value.value.candidates;
  const job = local.status === "fulfilled" && local.value.find(job => job.jobId === selection.jobId && job.videoSha256 === digest);
  if (job && job.report.rearing) return job.report.rearing.candidates;
  if (preview.status === "rejected") throw preview.reason;
  if (local.status === "rejected") throw local.reason;
  return null;
}

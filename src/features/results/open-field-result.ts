import { parseCanonicalPoseCsv } from "../../lib/csv";
import type { OpenFieldExperiment, TrackingSelection } from "../../types";
import { getColabJobPreparation, loadColabResult } from "../colab/analysis";
import { scalePoseToOriginal } from "../colab/videoGeometry";
import { loadLocalOpenFieldResult } from "../local/api";

export async function loadOpenFieldSamples(experimentId: string, selection: TrackingSelection, video?: OpenFieldExperiment["video"]) {
  if (selection.engine === "opencv") return loadLocalOpenFieldResult(selection.jobId);
  const samples = parseCanonicalPoseCsv(await loadColabResult(selection.jobId));
  const preparation = video && await getColabJobPreparation(experimentId, selection.jobId);
  return video && preparation ? scalePoseToOriginal(samples, video, preparation) : samples;
}

import { readFileSync } from "node:fs";
import { test as base, expect, type Page } from "@playwright/test";
import { experimentFixture, jobFixture, sampleFixture } from "../fixtures/experiment";
import type { ColabJob } from "../../src/features/colab/analysis";
import type { LocalFstResult, LocalJob } from "../../src/features/local/api";
import type { Experiment, PoseSample } from "../../src/types";
import type { RamRewardAssessment } from "../../src/lib/radial-maze/rewards";
import type { HumanAnnotation } from "../../src/lib/validation";

type Scenario = "many-proposals" | "proposal-review-error" | "saved-proposals" | "detection-error" | "empty" | "idle" | "running" | "start-error" | "stage-error" | "model-slow" | "model-error" | "cancel-error" | "annotation-error" | "startup-slow" | "context-error" | "fresh-login" | "tracking-slow" | "jobs-slow" | "video-gallery" | "local-queue";
type VideoDraftScenario = "video-prepared";
type Call = { command: string; args: Record<string, unknown> };
type ResultFixtures = {
  experiments: Experiment[];
  localJobs: LocalJob[];
  colabJobs: ColabJob[];
  tracking: Record<string, PoseSample[]>;
  forcedSwim: Record<string, LocalFstResult>;
  colabResults: Record<string, string>;
  cachedValidationExperiments?: string[];
  validationReferences?: HumanAnnotation[];
  savedRamRewards?: Record<string, RamRewardAssessment>;
};
declare global {
  interface Window {
    __desktopTest: { calls: Call[]; unexpected: string[]; annotations: Record<string, unknown>[]; releaseContext?: () => void; contextLoaded?: boolean; connected?: boolean;
      finishLocalJob?: (jobId: string, terminal: "succeeded" | "failed" | "cancelled") => void };
  }
}

// Only the IPC boundary is simulated. Components, store, routing, CSS, native
// dialog behavior, focus, keyboard, media decoding and click hit testing are real.
export async function prepareDesktop(page: Page, scenario: Scenario | VideoDraftScenario = "idle", samples = sampleFixture(), annotations: Record<string,unknown>[] = [], results?: ResultFixtures) {
  const video = "data:video/mp4;base64," + readFileSync(new URL("../fixtures/arena.mp4", import.meta.url)).toString("base64");
  await page.addInitScript(({ experiment, job, samples, video, scenario, annotations, results }) => {
    if (scenario === "empty") { experiment.trackingSelection = undefined; }
    const experimentsKey = "behavetracker.experiments.v1";
    if (scenario !== "local-queue" || !localStorage.getItem(experimentsKey)) {
      const experiments = scenario === "local-queue" ? [experiment, ...["B", "C"].map(suffix => ({
        ...experiment, title: `Campo aberto ${suffix}`, id: `oft-${suffix}`, status: "draft", trackingSelection: undefined,
      }))] : results?.experiments ?? [experiment];
      localStorage.setItem(experimentsKey, JSON.stringify(experiments));
    }
    localStorage.setItem("behavetracker.researcher.v1", JSON.stringify({ name: "Pesquisador de teste", laboratory: "Laboratório", university: "Universidade" }));
    const state: Window["__desktopTest"] = { calls: [], unexpected: [], annotations };
    window.__desktopTest = state;
    if(scenario === "saved-proposals"||scenario==="proposal-review-error"){
      state.annotations=JSON.parse(sessionStorage.getItem("test-proposal-history")??"null")??annotations;
      job.report.rearing={state:"proposed",message:"Propostas salvas para revisão.",candidates:[{frameIndex:10,timestampSec:.4},{frameIndex:30,timestampSec:1.2}]};
    }
    if(scenario==="many-proposals")job.report.rearing={state:"proposed",message:"Propostas para revisão.",candidates:Array.from({length:24},(_,i)=>({frameIndex:i*2,timestampSec:i*2/25}))};
    let currentJob = job;
    const queueKey = "test-local-queue";
    const queue: LocalJob[] = scenario === "local-queue" ? JSON.parse(sessionStorage.getItem(queueKey) ?? "[]") : [];
    function advanceQueue() {
      if (!queue.some(item => item.state === "running")) {
        const next = queue.find(item => item.state === "queued");
        if (next) Object.assign(next, { state: "running", startedAt: new Date().toISOString(), report: { phase: "tracking", framesProcessed: 1 } });
      }
      sessionStorage.setItem(queueKey, JSON.stringify(queue));
    }
    if (scenario === "local-queue") {
      if (queue.some(item => item.state === "running")) {
        const interrupted = queue.find(item => item.state === "running")!;
        Object.assign(interrupted, { state: "failed", error: "Aplicativo reiniciado; execução interrompida." });
      }
      advanceQueue();
      state.finishLocalJob = (id, terminal) => {
        const item = queue.find(run => run.jobId === id);
        if (!item) throw new Error(`Missing queue fixture ${id}`);
        Object.assign(item, { state: terminal, report: terminal === "succeeded" ? job.report : item.report });
        advanceQueue();
      };
    }
    const failure = "Falha de teste: não foi possível iniciar o processamento.";
    const validationReferences = results?.validationReferences ?? [];
    const pendingVideoHashes = new Map<string, Uint8Array<ArrayBuffer>>();
    const invoke = async (command: string, args: Record<string, unknown> = {}, options?: {headers?: Record<string, string>}) => {
      if (command === "hash_validation_video_block") {
        const headers = options?.headers ?? {};
        const id = headers["x-validation-id"];
        const offset = Number(headers["x-offset"]);
        const total = Number(headers["x-video-size"]);
        const chunk = args as unknown as Uint8Array;
        state.calls.push({ command, args: {offset, total, length: chunk.length} });
        if (offset === 0) pendingVideoHashes.set(id, new Uint8Array(total));
        const data = pendingVideoHashes.get(id)!;
        data.set(chunk, offset);
        if (offset + chunk.length < total) return null;
        pendingVideoHashes.delete(id);
        const digest = await crypto.subtle.digest("SHA-256", data);
        return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      }
      state.calls.push({ command, args });
      switch (command) {
        case "get_google_oauth_config": return { connected: scenario!=="fresh-login"||Boolean(state.connected), accountEmail: "researcher@example.test", eligibleGpuCount: 0, runtimes: [], profiles: [] };
        case "list_local_analysis_queue": {
          const watched = args.watched as string[];
          if (scenario === "local-queue") {
            return structuredClone(queue.filter(item => item.state === "running" || item.state === "queued" || watched.includes(item.jobId)));
          }
          return watched.includes(currentJob.jobId) ? [currentJob] : [];
        }
        case "list_local_tracking_jobs":
          if (scenario === "local-queue") return structuredClone(queue.filter(item => item.experimentId === args.experimentId).reverse());
          if (results) return results.localJobs.filter(run => run.experimentId === args.experimentId);
          if(scenario === "jobs-slow")return new Promise(()=>{});
          if(scenario === "video-gallery") return [currentJob,
            { ...currentJob, jobId: "tracking-00", createdAt: "2025-12-01T12:00:00Z" }];
          return scenario === "empty" ? [] : [currentJob];
        case "list_colab_jobs": return results?.colabJobs.filter(run => run.experimentId === args.experimentId) ?? [];
        case "list_local_behavior_jobs": case "list_ram_review_events": return [];
        case "assess_saved_ram_rewards": return results?.savedRamRewards?.[String(args.jobId)] ?? {
          method: "ram-cup-appearance-1", geometryRevision: args.geometryRevision, status: "completed", assessedPotIds: [], suggestions: [],
        };
        case "get_local_tracking_result": return scenario === "tracking-slow" ? new Promise(()=>{}) : results?.tracking[String(args.jobId)] ?? samples;
        case "get_local_fst_result": return results?.forcedSwim[String(args.jobId)];
        case "get_colab_job_result": return results?.colabResults[String(args.jobId)];
        case "get_colab_job_video": return { jobId: args.jobId, videoPath: null, videoError: null };
        case "get_ram_job_artifacts": case "get_fst_job_artifacts": return [];
        case "get_fst_job_manifest": return {};
        case "get_local_wistar_result": case "get_colab_job_preparation": return null;
        case "get_colab_rearing_proposals": return null;
        case "get_local_rearing_preview": return JSON.parse(sessionStorage.getItem("test-rearing-preview")??"null");
        case "get_local_audit_video":
          return { videoPath: scenario === "video-gallery" ? `/results/${args.jobId}-local-audit.mp4` : video, videoError: null };
        case "get_result_video_thumbnail": return `/results/${args.fileName}.jpg`;
        case "reveal_result_video": return null;
        case "get_staged_video_path": return video;
        case "hybrid_bundle_available": return { installed: true, remoteAvailable: false };
        case "begin_video_staging": return { uploadId: "test-upload" };
        case "append_video_staging_raw": return null;
        case "finish_video_staging": return scenario === "video-prepared" ? null : new Promise(() => {});
        case "prepare_analysis_video": return {
          uploadId: "optimized-upload", originalBytes: 1024, uploadBytes: 512, status: "optimized",
          message: "Vídeo otimizado para análise", policyVersion: "quality-upload-4", pixelVerified: true, frameCount: 50,
        };
        case "get_verified_validation_video":
          return results?.cachedValidationExperiments?.includes(String(args.experimentId)) ? videoFixtureUrl(String(args.experimentId)) : null;
        case "cancel_validation_video_hash":
          pendingVideoHashes.delete(String(args.id)); return null;
        case "get_local_tracking_environment": return { ready: true, version: "4.13.0", openclAvailable: false,
          ...(scenario === "local-queue" ? { oftResnetD: { pose: true, learnedLocalizer: true } } : {}) };
        case "prepare_wistar_lab": return null;
        case "get_behavior_model_status":
          if (scenario === "model-slow") return new Promise(() => {});
          if (scenario === "model-error") throw new Error("Modelo indisponível");
          return { environmentReady: false, installed: false, remoteAvailable: false,
            manifest: { modelVersion: "untrained", sampleRateHz: 15, architecture: "hybrid_tcn" } };
        case "get_staged_analysis_video":
          if (scenario === "stage-error") throw new Error("Falha de teste ao verificar o vídeo original.");
          return { originalUploadId: "original-01", originalSha256: experiment.video.sha256 };
        case "start_local_tracking":
          if (scenario === "start-error") throw new Error(failure);
          if (scenario === "local-queue") {
            const item: LocalJob = { ...job, jobId: `queue-${queue.length + 1}`, experimentId: String(args.experimentId),
              config: args.config as LocalJob["config"], state: "queued", createdAt: new Date().toISOString(), report: {} };
            queue.push(item);
            advanceQueue();
            return structuredClone(item);
          }
          currentJob = { ...currentJob, state: "running", report: { ...currentJob.report, framesProcessed: 1 } };
          return currentJob;
        case "cancel_local_tracking":
          if (scenario === "cancel-error") throw new Error("Falha de teste ao cancelar.");
          if (scenario === "local-queue") {
            state.finishLocalJob?.(String(args.jobId), "cancelled");
            return null;
          }
          currentJob = { ...currentJob, state: "cancelled" };
          return null;
        case "get_behavior_annotation_context":
          if(scenario === "context-error")throw new Error("Vídeo original indisponível para anotação.");
          if(scenario === "startup-slow"||scenario === "fresh-login")await new Promise<void>(resolve => {state.releaseContext = resolve;});
          state.contextLoaded = true;
          return { videoPath: video, frameTimes: samples.map(row => row.timestampSec), durationSec: 2 };
        case "list_behavior_annotations": return structuredClone(state.annotations);
        case "list_validation_annotations":
          return validationReferences.filter(row => row.experimentId === args.experimentId && row.videoSha256 === args.videoSha256);
        case "list_approved_validation_collection":
          return validationReferences.filter(row => (args.videoHashes as string[]).includes(row.videoSha256)
            && row.status === "approved" && row.experimentId === `oft-reference-${row.videoSha256}`);
        case "save_validation_annotation": {
          const { submitForReview, expectedRevision, ...annotation } = args.annotation as
            Omit<HumanAnnotation, "status" | "reviewerId" | "revision" | "createdAt" | "updatedAt"> &
            { submitForReview: boolean; expectedRevision: number | null };
          const index = validationReferences.findIndex(row => row.id === annotation.id);
          const row = { ...annotation, status: submitForReview ? "submitted" as const : "draft" as const,
            revision: (expectedRevision ?? 0)+1, reviewerId: null, createdAt: "now", updatedAt: "now" };
          if (index < 0) validationReferences.push(row);
          else validationReferences[index] = row;
          return null;
        }
        case "review_validation_annotation": {
          const selected = validationReferences.find(row => row.id === args.id);
          const reviewer = String(args.reviewerId);
          if (selected?.status !== "submitted" || selected.revision !== args.expectedRevision
            || reviewer.toLowerCase() === selected.annotatorId.toLowerCase()) throw new Error("Revisão inválida.");
          selected.reviewerId = reviewer;
          selected.revision += 1;
          selected.status = args.approved ? "approved" : "rejected";
          return null;
        }
        case "export_behavior_annotations": return {path:`/results/${args.kind}.${args.kind==="history"?"jsonl":"csv"}`};
        case "reveal_behavior_export": return null;
        case "export_behavior_training_package": return {path:"/results/training.zip"};
        case "preview_local_rearing_peaks": {
          const value={candidates:[{frameIndex:20,timestampSec:.8,score:.7,label:"REARING_UNSPECIFIED",observation:"UNCERTAIN"}],
            trackingTermination:{timestampSec:1.8},sameTrainingVideo:true,message:"Propostas de teste para revisão.",resultDirectory:"/results/apex-test"};
          sessionStorage.setItem("test-rearing-preview",JSON.stringify({kind:"model",value}));
          return value;
        }
        case "preview_local_rearing_geometry": {
          if(scenario === "detection-error"&&state.calls.filter(call=>call.command===command).length===1)throw new Error("Falha de teste ao procurar rearing.");
          const value={state:"proposed",scientificallyValidated:false,metricEligible:false,durationMeasured:false,
          candidates:[{frameIndex:20,timestampSec:.8,startSec:.6,endSec:1,verification:"limited",
            reasons:["shortened_axis","compact_silhouette","posture_transition"],evidence:{axisLengthRatio:.65,silhouetteAreaRatio:.7,headOnWall:false}}],
          trackingTermination:{timestampSec:1.8},message:"Confirme no vídeo. Limites são estimados.",resultDirectory:"/results/geometry-test"};
          sessionStorage.setItem("test-rearing-preview",JSON.stringify({kind:"geometry",value}));
          return value;
        }
        case "append_behavior_annotation":
          if(scenario === "annotation-error" && state.calls.filter(call=>call.command === command).length === 1) throw new Error("Falha de teste ao salvar a marcação.");
          state.annotations.push(structuredClone(args.annotation as Record<string, unknown>)); return null;
        case "review_behavior_proposal": {
          if(scenario==="proposal-review-error"&&state.calls.filter(call=>call.command===command).length===1)throw new Error("Falha de teste ao salvar a revisão.");
          const review=args.review as {frameIndex:number;timestampSec:number;annotatorId:string;decision:string;label?:string};
          const base={schemaVersion:1,source:"human",experimentId:args.experimentId,trackingJobId:args.trackingJobId,videoSha256:args.videoSha256,createdAt:new Date().toISOString(),annotatorId:review.annotatorId};
          const undone=new Set(state.annotations.filter(a=>a.type==="UNDO").map(a=>a.targetId));
          const peak=state.annotations.find(a=>a.type==="PEAK"&&a.frameIndex===review.frameIndex&&!undone.has(a.id));
          const id=crypto.randomUUID(),entries:Record<string,unknown>[]=[];
          if(review.decision==="accept")entries.push({...base,id,type:peak?"LABEL_PEAK":"PEAK",label:review.label??"REARING_UNSPECIFIED",
            ...(peak?{targetId:peak.id}:{timestampSec:review.timestampSec,frameIndex:review.frameIndex})});
          else if(peak)entries.push({...base,id,type:"UNDO",targetId:peak.id});
          entries.push({...base,id:crypto.randomUUID(),type:"PROPOSAL_REVIEW",...review,...(review.decision==="accept"?{peakId:peak?.id??id}:{})});
          state.annotations.push(...structuredClone(entries));
          sessionStorage.setItem("test-proposal-history",JSON.stringify(state.annotations));
          return entries;
        }
        case "plugin:event|listen": return 1;
        case "plugin:event|unlisten": return null;
        case "plugin:window|is_maximized": case "plugin:window|is_fullscreen": return false;
        case "app_info": return { app_version: "0.1.9" };
        default:
          state.unexpected.push(command);
          throw new Error(`Unexpected desktop command in test: ${command}`);
      }
    };
    const videoUrls = new Map<string, string>();
    const videoFixtureUrl = (key: string) => {
      let url = videoUrls.get(key);
      if (!url) {
        const bytes = Uint8Array.from(atob(video.slice(video.indexOf(",") + 1)), char => char.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
        videoUrls.set(key, url);
      }
      return url;
    };
    const convertFileSrc = (path: string) => {
      if (scenario !== "video-gallery" || !path.startsWith("/results/")) return path;
      return path.endsWith(".mp4") ? videoFixtureUrl(path) : "/gallery-test-poster.jpg";
    };
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
        convertFileSrc,
        transformCallback: () => 1, unregisterCallback: () => {}, invoke },
    });
  }, { experiment: experimentFixture(), job: jobFixture(scenario === "running" || scenario === "cancel-error" ? "running" : "succeeded"),
    samples, video, scenario, annotations, results });
}

export async function openExperiment(page: Page, scenario: Scenario = "idle", samples = sampleFixture(), annotations: Record<string,unknown>[] = []) {
  await prepareDesktop(page, scenario, samples, annotations);
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await page.getByRole("heading", { name: "Campo aberto de teste", exact: true }).click();
  await page.getByRole("tab", { name: "Análise", exact: true }).click();
  await expect(page.getByRole("button", { name: "Analisar", exact: true })).toBeVisible();
}

export const test = base.extend<{ checkBrowserErrors: void }>({
  checkBrowserErrors: [async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await use();
    expect(errors, "unhandled errors in the real application").toEqual([]);
    expect(await page.evaluate(() => window.__desktopTest?.unexpected ?? []), "unmocked IPC contracts").toEqual([]);
  }, { auto: true }],
});
export { expect };

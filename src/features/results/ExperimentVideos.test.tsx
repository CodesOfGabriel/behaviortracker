// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ExperimentVideos } from "./ExperimentVideos";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { loadColabVideo, rebuildColabActivityVideo } from "../colab/analysis";
import { loadLocalAuditVideo } from "../local/api";
import { useExperimentRuns } from "./experiment-runs";
import { sessionCache } from "../../lib/session-cache";
import { experimentFixture, jobFixture } from "../../../tests/fixtures/experiment";
import type { ForcedSwimExperiment } from "../../types";

vi.mock("../colab/analysis", () => ({ loadColabVideo: vi.fn(), rebuildColabActivityVideo: vi.fn(), loadRamArtifacts: vi.fn() }));
vi.mock("./experiment-runs", () => ({
  useExperimentRuns: vi.fn(),
  runLabel: (run: { engine: string }) => run.engine === "colab" ? "Google Colab" : "Máquina local",
}));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: vi.fn(), invoke: vi.fn() }));
vi.mock("../local/api", () => ({ loadLocalAuditVideo: vi.fn() }));
const colabRun = { key: "colab:job", engine: "colab", jobId: "job", createdAt: "2026-01-01T00:00:00Z" } as const;

beforeEach(() => {
  vi.resetAllMocks();
  sessionCache.invalidate();
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
  vi.mocked(useExperimentRuns).mockReturnValue({ runs: [colabRun], loading: false, error: null });
  vi.mocked(invoke).mockImplementation(async (_command, args) => `/preview/${(args as { fileName: string }).fileName}.jpg`);
  vi.mocked(convertFileSrc).mockImplementation(path => `asset:${path}`);
  vi.mocked(loadColabVideo).mockResolvedValue({ jobId: "job", videoPath: "/old.mp4", videoUrl: "asset:old.mp4", videoError: null, needsActivityRebuild: true });
});
afterEach(cleanup);

it("upgrades a saved MP4 with a skeleton and reloads the exported artifact", async () => {
  const experiment = experimentFixture();
  vi.mocked(rebuildColabActivityVideo).mockResolvedValue(undefined);
  render(<ExperimentVideos experiment={experiment} />);
  const button = await screen.findByRole("button", { name: "Atualizar MP4" });
  expect(document.querySelector("video")).toBeNull();
  vi.mocked(loadColabVideo).mockResolvedValue({ jobId: "job", videoPath: "/skeleton.mp4", videoUrl: "asset:skeleton.mp4", videoError: null, needsActivityRebuild: false });
  await userEvent.click(button);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Atualizar MP4" })).toBeNull());
  await userEvent.click(screen.getByRole("button", { name: /Reproduzir Vídeo anotado/ }));
  expect(document.querySelector("video")?.getAttribute("src")).toMatch(/^asset:skeleton\.mp4\?v=/);
  expect(rebuildColabActivityVideo).toHaveBeenCalledWith(experiment.id, "job", experiment.arena, experiment.video);
  expect(screen.queryByRole("button", { name: "Atualizar MP4" })).toBeNull();
});

it("retains the playable export and allows retry when an upgrade fails", async () => {
  vi.mocked(rebuildColabActivityVideo).mockRejectedValue(new Error("Renderização interrompida"));
  render(<ExperimentVideos experiment={experimentFixture()} />);
  await userEvent.click(await screen.findByRole("button", { name: "Atualizar MP4" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Renderização interrompida");
  expect((screen.getByRole("button", { name: "Atualizar MP4" }) as HTMLButtonElement).disabled).toBe(false);
  await userEvent.click(screen.getByRole("button", { name: /Reproduzir Vídeo anotado/ }));
  expect(document.querySelector("video")?.getAttribute("src")).toBe("asset:old.mp4");
});

it("does not offer the OFT skeleton upgrade for another protocol", async () => {
  const { id, title, subjectId, status, createdAt, updatedAt, video } = experimentFixture();
  const experiment: ForcedSwimExperiment = { id, title, subjectId, status, createdAt, updatedAt, video,
    testType: "forced_swim", schemaVersion: "1.0", analysisMethodVersion: "fst-0.1",
    analysisEngine: "fst_superanimal_quadruped_v1", subjects: [], tanks: [], annotations: [] };
  render(<ExperimentVideos experiment={experiment} />);
  await screen.findByRole("button", { name: "Localizar arquivo" });
  expect(screen.queryByRole("button", { name: "Atualizar MP4" })).toBeNull();
  expect(rebuildColabActivityVideo).not.toHaveBeenCalled();
});

it("shows thumbnails for local runs and both saved Colab versions before opening a single player", async () => {
  const local = jobFixture();
  vi.mocked(useExperimentRuns).mockReturnValue({ loading: false, error: null, runs: [
    { key: "opencv:tracking-01", engine: "opencv", jobId: local.jobId, createdAt: local.createdAt, local }, colabRun,
  ] });
  vi.mocked(loadLocalAuditVideo).mockResolvedValue({ videoPath: "C:\\cache\\tracking-01-local-audit.mp4",
    videoUrl: "asset:local", videoError: null, needsRefresh: false });
  vi.mocked(loadColabVideo).mockResolvedValue({ jobId: "job", videoPath: "/job-dlc-activity.mp4",
    previousVideoPath: "/job-dlc.mp4", videoUrl: "asset:updated", videoError: null });
  render(<ExperimentVideos experiment={experimentFixture()} />);
  await waitFor(() => expect(document.querySelectorAll(".video-gallery-cover img")).toHaveLength(3));
  expect(document.querySelector("video")).toBeNull();
  expect(invoke).toHaveBeenCalledWith("get_result_video_thumbnail", { fileName: "tracking-01-local-audit.mp4" });
  await userEvent.click(screen.getByRole("button", { name: /Reproduzir Versão inicial do Colab/ }));
  expect(document.querySelectorAll("video")).toHaveLength(1);
  expect(document.querySelector("video")?.getAttribute("poster")).toBe("asset:/preview/job-dlc.mp4.jpg");
  await userEvent.click(screen.getByRole("button", { name: "Fechar vídeo" }));
  expect(document.querySelector("video")).toBeNull();
});

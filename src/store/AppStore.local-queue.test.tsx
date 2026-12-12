// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimentFixture, jobFixture, sampleFixture } from "../../tests/fixtures/experiment";
import { listLocalQueue, loadLocalOpenFieldResult, type LocalJob } from "../features/local/api";
import { AppStoreProvider, useAppStore } from "./AppStore";

vi.mock("../features/colab/connection", () => ({ isTauriRuntime: () => true }));
vi.mock("../features/local/api", () => ({ listLocalQueue: vi.fn(), loadLocalOpenFieldResult: vi.fn() }));

const job = { ...jobFixture("queued"), jobId: "queued-oft" };
let backend: LocalJob[];

function Display() {
  const { experiments, localQueue, watchLocalJob, analysisActivity } = useAppStore();
  const experiment = experiments[0];
  return <>
    <button onClick={() => watchLocalJob(job)}>Submit</button>
    <output aria-label="selected">{experiment.trackingSelection?.jobId}</output>
    <output aria-label="queue">{localQueue.map(item => item.state).join(",")}</output>
    <output aria-label="error">{analysisActivity[experiment.id]?.error}</output>
  </>;
}

function mount() {
  return render(<AppStoreProvider><Display /></AppStoreProvider>);
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  localStorage.setItem("behavetracker.experiments.v1", JSON.stringify([experimentFixture()]));
  backend = [job];
  vi.mocked(listLocalQueue).mockImplementation(async () => backend);
  vi.mocked(loadLocalOpenFieldResult).mockResolvedValue(sampleFixture());
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("reconciles a learned-localizer success after the app remounts, including a missing OpenCV trajectory", async () => {
  const app = mount();
  fireEvent.click(screen.getByText("Submit"));
  await waitFor(() => expect(screen.getByLabelText("queue").textContent).toBe("queued"));
  app.unmount();
  backend = [{ ...job, state: "succeeded", report: {
    framesProcessed: 12, counts: { missing: 12 },
    wistarLab: { cropSource: "learned_landmark_region_v1", counts: { inferredCrops: 12 },
      frames: 12, experimental: true, modelVersion: "test", modelSha256: "a".repeat(64) },
  } }];
  mount();
  await waitFor(() => expect(screen.getByLabelText("selected").textContent).toBe(job.jobId));
  expect(listLocalQueue).toHaveBeenLastCalledWith([job.jobId]);
  expect(screen.getByLabelText("queue").textContent).toBe("");
});

it("preserves the selected result when a queued run fails to open", async () => {
  vi.useFakeTimers();
  mount();
  fireEvent.click(screen.getByText("Submit"));
  await act(async () => {});
  backend = [{ ...job, state: "succeeded" }];
  vi.mocked(loadLocalOpenFieldResult).mockRejectedValue(new Error("Resultado indisponível"));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(screen.getByLabelText("selected").textContent).toBe("tracking-01");
  expect(screen.getByLabelText("error").textContent).toBe("Resultado indisponível");
});

it("keeps history selected when an ordinary run has no usable tracking", async () => {
  vi.useFakeTimers();
  mount();
  fireEvent.click(screen.getByText("Submit"));
  await act(async () => {});
  backend = [{ ...job, state: "succeeded", report: { framesProcessed: 24, counts: { missing: 24 } } }];
  await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
  expect(screen.getByLabelText("selected").textContent).toBe("tracking-01");
  expect(screen.getByLabelText("error").textContent).toContain("sem localizar o animal");
  expect(loadLocalOpenFieldResult).not.toHaveBeenCalled();
});

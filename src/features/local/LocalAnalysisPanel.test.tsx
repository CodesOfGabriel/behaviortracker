// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LocalAnalysisPanel } from "./LocalAnalysisPanel";
import * as local from "./api";
import * as behavior from "../behavior/api";
import { experimentFixture, jobFixture } from "../../../tests/fixtures/experiment";

const store = vi.hoisted(() => ({ assets: { "ui-open-field": { objectUrl: "blob:fixture" } },
  setAsset: vi.fn(), updateExperiment: vi.fn(), setAnalysisActivity: vi.fn() }));
vi.mock("../../store/AppStore", () => ({ useAppStore: () => store }));
vi.mock("../colab/connection", () => ({ isTauriRuntime: () => true }));
vi.mock("./api", async importOriginal => ({ ...await importOriginal<typeof import("./api")>(),
  stageLocalOriginal: vi.fn(), getLocalEnvironment: vi.fn(), setupLocalEnvironment: vi.fn(), listLocalJobs: vi.fn(),
  startLocalJob: vi.fn(), startLocalWistar: vi.fn(), cancelLocalJob: vi.fn(), prepareWistarLab: vi.fn() }));
vi.mock("../behavior/api", () => ({ getBehaviorModelStatus: vi.fn(), startBehavior: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.hasPointerCapture = () => false;
  HTMLElement.prototype.releasePointerCapture = vi.fn();
  vi.mocked(local.listLocalJobs).mockResolvedValue([]);
  vi.mocked(local.getLocalEnvironment).mockResolvedValue({ ready: true });
  vi.mocked(local.stageLocalOriginal).mockResolvedValue({ uploadId: "original-01", originalSha256: "a".repeat(64) });
  vi.mocked(local.startLocalJob).mockResolvedValue(jobFixture());
  vi.mocked(behavior.getBehaviorModelStatus).mockResolvedValue({ installed: false, environmentReady: false } as Awaited<ReturnType<typeof behavior.getBehaviorModelStatus>>);
});
afterEach(cleanup);

function mount(colabBusy = false) {
  const selectSource = vi.fn().mockResolvedValue(true);
  render(<LocalAnalysisPanel experiment={experimentFixture()} selectSource={selectSource} colabBusy={colabBusy}>
    {controls => <>{controls.methodPanel}<button onClick={controls.run}>Analisar</button><details><summary>Histórico</summary>{controls.panel}</details></>}
  </LocalAnalysisPanel>);
  return { user: userEvent.setup(), selectSource };
}

describe("local analysis state and command contracts", () => {
  it("starts without querying the optional behavior model", async () => {
    vi.mocked(behavior.getBehaviorModelStatus).mockReturnValue(new Promise(() => {}));
    vi.mocked(local.listLocalJobs).mockResolvedValue([jobFixture()]);
    const { user } = mount();
    expect(local.stageLocalOriginal).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(local.startLocalJob).toHaveBeenCalledOnce());
    expect(behavior.getBehaviorModelStatus).not.toHaveBeenCalled();
  });

  it("does not start while Colab is busy even when called directly", async () => {
    const { user } = mount(true);
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    expect(local.stageLocalOriginal).not.toHaveBeenCalled();
    expect(behavior.getBehaviorModelStatus).not.toHaveBeenCalled();
  });

  it("does not start while a local job is active", async () => {
    vi.mocked(local.listLocalJobs).mockResolvedValue([jobFixture("running")]);
    const { user } = mount();
    await screen.findByRole("button", { name: "Cancelar" });
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    expect(local.stageLocalOriginal).not.toHaveBeenCalled();
    expect(behavior.getBehaviorModelStatus).not.toHaveBeenCalled();
  });

  it("submits the defaults and original hash once, then selects the completed result", async () => {
    vi.mocked(local.listLocalJobs).mockResolvedValue([jobFixture()]);
    const { user, selectSource } = mount();
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await waitFor(() => expect(selectSource).toHaveBeenCalledWith({ engine: "opencv", jobId: "tracking-01" }));
    expect(local.startLocalJob).toHaveBeenCalledExactlyOnceWith("ui-open-field", "original-01",
      expect.objectContaining({ protocol: "open_field", strategy: "classical_roi_v1", maxWidth: 640, useOpenCL: false, referenceApproved: false }),
      { optimizeVideo: false, expectedVideoSha256: "a".repeat(64) });
    expect(behavior.startBehavior).not.toHaveBeenCalled();
    expect(local.setupLocalEnvironment).not.toHaveBeenCalled();
    expect(local.prepareWistarLab).not.toHaveBeenCalled();
  });

  it("prepares the Wistar runtime and weights from Analisar without a file picker", async () => {
    let finishPreparation!: () => void;
    vi.mocked(local.prepareWistarLab).mockImplementation(progress => {
      progress("Baixando Wistar Lab V1 · 25%");
      return new Promise<void>(resolve => { finishPreparation = resolve; });
    });
    vi.mocked(local.listLocalJobs).mockResolvedValue([jobFixture()]);
    const {user}=mount();
    await user.click(screen.getByRole("combobox",{name:"Modelo local"}));
    await user.click(await screen.findByRole("option",{name:"Wistar Lab V1 — Experimental"}));
    expect(local.prepareWistarLab).not.toHaveBeenCalled();
    expect(screen.queryByText(/Importar pesos|Preparar runtime/)).toBeNull();
    await user.click(screen.getByRole("button",{name:"Analisar"}));
    await waitFor(() => expect(local.prepareWistarLab).toHaveBeenCalledOnce());
    expect(local.startLocalJob).not.toHaveBeenCalled();
    expect(store.setAnalysisActivity).toHaveBeenCalledWith("ui-open-field", { message: "Baixando Wistar Lab V1 · 25%", videoProgress: null });
    finishPreparation();
    await waitFor(()=>expect(local.startLocalJob).toHaveBeenCalledWith("ui-open-field","original-01",
      expect.objectContaining({strategy:"classical_roi_v1",anatomyMode:"wistar_lab_v1",referenceApproved:false}),
      {optimizeVideo:false,expectedVideoSha256:"a".repeat(64)}));
  });

  it("reports a failed weights download and allows a retry from the same button", async () => {
    vi.mocked(local.prepareWistarLab).mockRejectedValue(new Error("Download indisponível"));
    const {user}=mount();
    await user.click(screen.getByRole("combobox",{name:"Modelo local"}));
    await user.click(await screen.findByRole("option",{name:"Wistar Lab V1 — Experimental"}));
    await user.click(screen.getByRole("button",{name:"Analisar"}));
    await screen.findByText("Download indisponível");
    expect(local.startLocalJob).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button",{name:"Analisar"}));
    await waitFor(() => expect(local.prepareWistarLab).toHaveBeenCalledTimes(2));
  });

  it("opts in to orientation recovery only when selecting that local model", async () => {
    vi.mocked(local.prepareWistarLab).mockResolvedValue();
    const {user}=mount();
    await user.click(screen.getByRole("combobox", {name:"Modelo local"}));
    await user.click(await screen.findByRole("option", {name:/Wistar Lab V1 com recuperação de orientação/}));
    await user.click(screen.getByRole("button", {name:"Analisar"}));
    await waitFor(() => expect(local.startLocalJob).toHaveBeenCalledWith("ui-open-field", "original-01",
      expect.objectContaining({anatomyMode:"wistar_lab_v1", orientationRecovery:"conservative_v2"}),
      {optimizeVideo:false, expectedVideoSha256:"a".repeat(64)}));
  });

  it("failed environment preparation reports the problem and never starts a job", async () => {
    vi.mocked(local.getLocalEnvironment).mockResolvedValue({ ready: false });
    vi.mocked(local.setupLocalEnvironment).mockResolvedValue({ ready: false });
    const { user } = mount();
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await screen.findByText("Não foi possível preparar OpenCV local.");
    expect(local.startLocalJob).not.toHaveBeenCalled();
    expect(store.setAnalysisActivity).toHaveBeenLastCalledWith("ui-open-field", { starting: false, videoProgress: null });
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await waitFor(() => expect(local.stageLocalOriginal).toHaveBeenCalledTimes(2));
  });

  it("a staging failure is visible and clears the busy state for a retry", async () => {
    vi.mocked(local.stageLocalOriginal).mockRejectedValue(new Error("SHA-256 incorreto"));
    const { user } = mount();
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await screen.findByText("SHA-256 incorreto");
    expect(local.startLocalJob).not.toHaveBeenCalled();
    expect(store.setAnalysisActivity).toHaveBeenLastCalledWith("ui-open-field", { starting: false, videoProgress: null });
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await waitFor(() => expect(local.stageLocalOriginal).toHaveBeenCalledTimes(2));
  });

  it("a completed job whose result cannot open reports failure instead of silent success", async () => {
    vi.mocked(local.listLocalJobs).mockResolvedValue([jobFixture()]);
    const { user, selectSource } = mount();
    selectSource.mockResolvedValue(false);
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await screen.findByText("O resultado local não pôde ser aberto.");
    expect(behavior.startBehavior).not.toHaveBeenCalled();
    expect(store.setAnalysisActivity).toHaveBeenLastCalledWith("ui-open-field", { starting: false, videoProgress: null });
  });

  it("does not automatically select a historical success with every frame missing", async () => {
    const job = jobFixture();
    vi.mocked(local.listLocalJobs).mockResolvedValue([
      { ...job, report: { framesProcessed: 24, counts: { missing: 24 } } },
      { ...job, jobId: "partial", report: { observationCoveragePct: 99.8, trackingObservedCoveragePct: 28.1 } },
    ]);
    const { user, selectSource } = mount();
    await user.click(screen.getByText("Histórico"));
    await screen.findByRole("button", { name: /Sem rastreamento/ });
    expect(screen.getByRole("button", { name: /28.1% de localizações aceitas/ })).toBeTruthy();
    expect(screen.queryByText(/99.8% de cobertura/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Analisar" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain("sem localizar o animal");
    expect(selectSource).not.toHaveBeenCalled();
  });
});

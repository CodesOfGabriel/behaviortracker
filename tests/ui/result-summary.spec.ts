import { FST_ENGINE, FST_VERSION, type FstResult } from "../../src/lib/fst";
import { readFile } from "node:fs/promises";
import type { ColabJob } from "../../src/features/colab/analysis";
import type { LocalFstResult, LocalJob } from "../../src/features/local/api";
import type { RamRewardAssessment } from "../../src/lib/radial-maze/rewards";
import type { ArmId, ForcedSwimExperiment, RadialMazeExperiment, TankPresence } from "../../src/types";
import { experimentFixture, jobFixture, sampleFixture } from "../fixtures/experiment";
import { expect, prepareDesktop, test } from "./desktop";

function protocolRuns() {
  const open = experimentFixture();
  const base = { schemaVersion: "1.0" as const, status: "review" as const, subjectId: "R1", video: open.video,
    createdAt: open.createdAt, updatedAt: open.updatedAt };
  const subjects = [{ animalId: "animal_1", subjectId: "R1" }, { animalId: "animal_2", subjectId: "R2" }];
  const tanks = subjects.map((subject, index) => ({ ...subject, tankId: `tank-${index}`, revision: 1,
    roiPx: { x: index * 320, y: 60, width: 300, height: 360 } }));
  const fst: ForcedSwimExperiment = { ...base, id: "ui-fst", title: "Nado de teste", testType: "forced_swim",
    analysisMethodVersion: FST_VERSION, analysisEngine: FST_ENGINE, subjects, tanks, annotations: [],
    trackingSelection: { engine: "opencv", jobId: "fst-local" } };
  const geometry: RadialMazeExperiment["geometry"] = { revision: 2, referenceFrameSec: 0, walkableMaskVersion: "ui-test-mask",
    walkablePolygonPx: open.arena.cornersPx, centerPolygonPx: [], arms: Array.from({ length: 8 }, (_, index) => {
      const x = index === 0 ? 300 : 20 + index * 32;
      return { id: (index + 1) as ArmId, baited: index % 2 === 0, polygonPx: [],
        cupPolygonPx: [{ x, y: 225 }, { x: x + 24, y: 225 }, { x: x + 24, y: 255 }, { x, y: 255 }],
        entryGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }], distalGatePx: [{ x: 0, y: 0 }, { x: 0, y: 0 }] };
    }) };
  const ram: RadialMazeExperiment = { ...base, id: "ui-ram", title: "Labirinto de teste", testType: "radial_arm_maze",
    analysisMethodVersion: "ram-1.0", analysisEngine: "wistar_ram_hybrid_v1", modelBundleId: "wistar_df_v2", geometry, corrections: [],
    visitPolicy: { minimumArmDwellSec: .25, minimumCenterDwellSec: .25, minimumDistalDwellSec: .25,
      unknownGapToleranceSec: 0, choiceCriterion: "arm_entry" } };
  const localJob = (id: string, experiment: ForcedSwimExperiment | RadialMazeExperiment): LocalJob => {
    const job = jobFixture();
    return { ...job, jobId: id, experimentId: experiment.id, config: { ...job.config, protocol: experiment.testType,
      geometryRevision: geometry.revision, walkableMaskVersion: geometry.walkableMaskVersion },
      report: { ...job.report, framesProcessed: 4, totalFrames: 4 } };
  };
  const colabJob = (id: string, experiment: ForcedSwimExperiment | RadialMazeExperiment): ColabJob => ({
    jobId: id, experimentId: experiment.id, status: "succeeded", stage: "complete", progress: 100, message: "Concluída",
    runtimeName: null, error: null, createdAt: "2026-01-02T12:00:00Z", updatedAt: "2026-01-02T12:03:00Z", events: [],
    resultsReady: true, protocol: experiment.testType,
  });
  const presences: TankPresence[][] = [["IN_TANK", "IN_TANK", "UNCERTAIN", "NOT_IN_TANK"], ["IN_TANK", "NOT_IN_TANK", "NOT_IN_TANK", "UNCERTAIN"]];
  const video = { sha256: open.video.sha256!, width: 640, height: 480, fps: 25, frameCount: 4 };
  const fstLocal: LocalFstResult = { schemaVersion: "fst-local-presence-1", protocol: "forced_swim", engineId: "opencv",
    analysisStatus: "EXPERIMENTAL_NOT_FOR_BEHAVIOR", runId: "fst-local", video, subjects, tanks, behaviorMetrics: null,
    frames: subjects.flatMap((subject, index) => presences[index].map((presence, frame) => ({
      frame, timestampSec: frame / video.fps, animalId: subject.animalId, presence, classification: "NOT_CLASSIFIED", bodyScore: 1,
      bbox: presence === "IN_TANK" ? { x: tanks[index].roiPx.x + 40, y: 140, width: 20, height: 15 } : null,
    }))),
  };
  const fstColab: FstResult = { schemaVersion: "fst-result-1", protocol: "forced_swim", engineId: FST_ENGINE, analysisVersion: FST_VERSION,
    runId: "fst-colab", video: { ...video, originalSha256: video.sha256, filename: open.video.filename }, subjects, tanks,
    frames: fstLocal.frames.map(row => ({ ...row, presence: "IN_TANK", bbox: null, poseCoverage: .8,
      relativeMotion: .1, silhouetteChange: .2, centroidMotion: .3 })), keypointNames: [], poseArrays: {},
    quality: { animal_1: { presenceSec: .16, anatomicalCoverage: .8, insufficientDataSec: .04, localizedShareOfPresence: .75 } },
    reviewShortlist: [], insufficientIntervals: {},
  };
  const rewardAssessment: RamRewardAssessment = { method: "ram-cup-appearance-1", geometryRevision: geometry.revision,
    status: "completed", assessedPotIds: [1, 3, 5], suggestions: [
      { potId: 3, frameIndex: 26, lastPresentSec: .8, firstAbsentSec: 1.04, supportedUntilSec: 1.6 },
      { potId: 5, frameIndex: 34, lastPresentSec: 1.2, firstAbsentSec: 1.36, supportedUntilSec: 1.92 },
    ] };
  const ramColab = { schemaVersion: "ram-tracking-1", protocol: "radial_arm_maze", engineId: "wistar_ram_hybrid_v1",
    analysisStatus: "EXPERIMENTAL_NOT_FOR_METRICS", jobId: "ram-colab", modelBundleId: "wistar_df_v2", behaviorMetrics: null,
    geometry: { ...geometry, revision: 1, sourceWidth: video.width, sourceHeight: video.height },
    video: { ...video, width: 320, height: 240, originalSha256: video.sha256 }, rewardAssessment,
    frameCount: 4, observedFrames: 3, fps: 25, frames: Array.from({ length: 4 }, (_, frame) => ({
      frame, timestampSec: frame / 25, likelihood: frame < 3 ? .9 : null, mouseCenter: frame < 3 ? { x: 155 + frame, y: 120 } : null, qualityFlags: [],
    })),
  };
  return { experiments: [open, fst, ram], localJobs: [jobFixture(), localJob("fst-local", fst), localJob("ram-local", ram)],
    colabJobs: [colabJob("fst-colab", fst), colabJob("ram-colab", ram)], forcedSwim: { "fst-local": fstLocal },
    tracking: { "ram-local": sampleFixture().slice(0, 4).map((sample, index) => ({ ...sample, status: index < 2 ? "valid" as const : "low_confidence" as const })) } as Record<string, ReturnType<typeof sampleFixture>>,
    colabResults: { "fst-colab": JSON.stringify(fstColab), "ram-colab": JSON.stringify(ramColab) },
    savedRamRewards: { "ram-local": rewardAssessment },
  };
}

test("Resultado parcial identifica o movimento da câmera e a interrupção no histórico", async ({ page }) => {
  const fixtures = protocolRuns();
  const experiment = fixtures.experiments[0];
  experiment.status = "completed";
  const run = fixtures.localJobs[0];
  run.report = { ...run.report, framesProcessed: 7_235, cameraMotionState: "drift", cameraUncertainFrames: 5_146, trackingObservedFrames: 696 };
  fixtures.localJobs.push({ ...run, jobId: "tracking-stopped", createdAt: "2025-12-01T12:00:00Z",
    report: { ...run.report, cameraUncertainFrames: 4, trackingTermination: { reason: "researcher_intervention", timestampSec: 17.70625 } } });
  await prepareDesktop(page, "idle", undefined, [], fixtures);
  await page.goto("/");
  const card = page.locator(".experiment-row").filter({ hasText: experiment.title });
  await expect(card.locator(".badge")).toHaveText("Movimento da câmera");
  await card.click();
  const summary = page.getByRole("tabpanel", { name: "Resumo", exact: true });
  await expect(summary.getByRole("status").filter({ hasText: "5.146 quadros, que ficaram fora das métricas" })).toBeVisible();
  await page.getByRole("tab", { name: "Análise", exact: true }).click();
  const workflow = page.getByRole("region", { name: "Etapas do processamento" });
  await expect(workflow.locator(".workflow-status")).toHaveText("Movimento da câmera");
  await expect(workflow.getByRole("heading", { name: "Rastreamento parcial" })).toBeVisible();
  await workflow.getByText("Configuração e histórico de execuções", { exact: true }).click();
  await expect(workflow.getByRole("button", { name: /Rastreamento interrompido · OpenCV/ })).toBeEnabled();
  await page.getByRole("tab", { name: "Resumo", exact: true }).click();
  await summary.getByRole("combobox", { name: "Execução do resumo" }).click();
  await page.getByRole("option", { name: /Rastreamento interrompido/ }).click();
  await expect(summary.getByRole("status").filter({ hasText: "possível intervenção aos 17,71 s" })).toBeVisible();
  await page.getByRole("button", { name: "Visão geral", exact: true }).click();
  await expect(card.locator(".badge")).toHaveText("Rastreamento interrompido");
});

test("Gráficos reutiliza os vídeos do painel, exige um protocolo e exporta o Resumo", async ({ page }, testInfo) => {
  const fixtures = protocolRuns();
  const open = fixtures.experiments[0];
  open.group = "Controle";
  const tracking: Record<string, ReturnType<typeof sampleFixture>> = { "tracking-01": sampleFixture().map(sample => ({ ...sample, status: "valid" })) };
  for (const [suffix, multiplier] of [["B", 2], ["C", 3]] as const) {
    const id = `open-${suffix}`;
    const jobId = `tracking-${suffix}`;
    fixtures.experiments.push({ ...open, id, title: `Campo Aberto ${suffix}`, subjectId: suffix,
      trackingSelection: { engine: "opencv", jobId } });
    fixtures.localJobs.push({ ...jobFixture(), jobId, experimentId: id });
    tracking[jobId] = tracking["tracking-01"].map((sample, index) => ({ ...sample, xPx: 310 + multiplier * index / 2,
      bbox: { ...sample.bbox!, x: 280 + multiplier * index / 2 } }));
  }
  await prepareDesktop(page, "idle", undefined, [], { ...fixtures, tracking: { ...fixtures.tracking, ...tracking } });
  await page.goto("/");
  await page.getByRole("button", { name: "Gráficos", exact: true }).click();
  await page.getByRole("button", { name: "Criar análise" }).click();
  const finish = page.getByRole("button", { name: "Concluir", exact: true });
  await expect(finish).toBeDisabled();
  await page.getByRole("checkbox", { name: "Selecionar Campo aberto de teste", exact: true }).check();
  await page.getByRole("checkbox", { name: "Selecionar Nado de teste" }).check();
  await expect(finish).toBeDisabled();
  await expect(page.getByText(/um único tipo de experimento/)).toBeVisible();
  await page.getByRole("checkbox", { name: "Selecionar Nado de teste" }).uncheck();
  await page.getByRole("checkbox", { name: "Selecionar Campo Aberto B" }).check();
  await page.getByRole("checkbox", { name: "Selecionar Campo Aberto C" }).check();
  await expect(finish).toBeEnabled();
  await finish.click();
  await expect(page.getByRole("heading", { name: "Campo Aberto · 3 vídeos" })).toBeVisible();
  const values = page.getByRole("region", { name: "Dados do Resumo" });
  const indicators = page.getByRole("combobox", { name: "Indicador", exact: true });
  const diagnostics = /Tempo com pares utilizáveis|Cobertura|Primeira presença|Tempo do intervalo|Tempo do vídeo|Tempo do processamento|Quadros processados|Taxa do vídeo/;
  await indicators.click();
  await expect(page.getByRole("option", { name: /^Tempo no centro/ }).first()).toBeVisible();
  await expect(page.getByRole("option", { name: diagnostics })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(values.getByRole("row", { name: /Campo aberto de teste/ })).toContainText("2,2969");
  await expect(values.getByRole("row", { name: /Campo Aberto B/ })).toContainText("4,5938");
  await expect(page.getByRole("img", { name: /Pontos individuais/ })).toBeVisible();
  for (const style of ["Barras · média ± DP", "Caixa e bigodes", "Violino", "Histograma", "Distribuição acumulada", "Dispersão XY", "Linhas XY", "Mapa de calor"]) {
    await page.getByRole("combobox", { name: "Tipo de gráfico" }).click();
    await page.getByRole("option", { name: style, exact: true }).click();
    await expect(page.getByRole("img", { name: new RegExp(style, "u") })).toBeVisible();
  }
  await page.getByRole("combobox", { name: "Tipo de gráfico" }).click();
  await page.getByRole("option", { name: "Pontos individuais", exact: true }).click();
  const svg = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar SVG" }).click();
  expect(await readFile(await (await svg).path(), "utf8")).toContain("Pontos individuais");
  const csv = page.waitForEvent("download");
  await page.getByRole("button", { name: "Exportar CSV" }).click();
  const exported = await readFile(await (await csv).path(), "utf8");
  expect(exported).toContain("2.296875");
  expect(exported).not.toMatch(diagnostics);
  expect(await page.evaluate(() => window.__desktopTest.calls.some(call => call.command.startsWith("start_")))).toBe(false);
  await page.getByRole("heading", { name: "Campo Aberto · 3 vídeos" }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath("graficos.png") });
  await page.evaluate(() => {
    const key = "behavetracker.chart-analyses.v1";
    const analyses = JSON.parse(localStorage.getItem(key)!);
    analyses[0].videos[0].rows[0].metrics.unshift(
      { id: "oft.estimated.valid_time", label: "Tempo com pares utilizáveis", value: 12, unit: "s" },
      { id: "ram.visits", label: "Visitas aos braços", value: 4, unit: "visitas" },
    );
    localStorage.setItem(key, JSON.stringify(analyses));
  });
  await page.reload();
  await page.getByRole("button", { name: "Gráficos", exact: true }).click();
  await page.getByRole("button", { name: /Campo Aberto · 3 vídeos/ }).click();
  await expect(page.getByRole("img", { name: /Pontos individuais/ })).toBeVisible();
  await indicators.click();
  await expect(page.getByRole("option", { name: /Tempo com pares utilizáveis|Visitas aos braços/ })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /^Distância/ }).first()).toBeVisible();
});

test("Gráficos carrega a execução selecionada no Nado Forçado e no Labirinto Radial", async ({ page }) => {
  const fixtures = protocolRuns();
  const ram = fixtures.experiments.find(experiment => experiment.testType === "radial_arm_maze")!;
  ram.trackingSelection = { engine: "colab", jobId: "ram-colab" };
  await prepareDesktop(page, "idle", undefined, [], fixtures);
  await page.goto("/");
  await page.getByRole("button", { name: "Gráficos", exact: true }).click();
  await page.getByRole("button", { name: "Criar análise" }).click();
  await page.getByRole("checkbox", { name: "Selecionar Nado de teste" }).check();
  await page.getByRole("button", { name: "Concluir" }).click();
  const table = page.getByRole("region", { name: "Dados do Resumo" });
  await expect(table.getByRole("row", { name: /R1/ }).getByRole("cell").last()).toHaveText("2");
  await expect(table.getByRole("row", { name: /R2/ }).getByRole("cell").last()).toHaveText("1");
  const indicators = page.getByRole("combobox", { name: "Indicador", exact: true });
  await indicators.click();
  await expect(page.getByRole("option")).toHaveText(["Quadros com presença (quadros)", "Quadros com ausência (quadros)"]);
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: "Tipo de gráfico" }).click();
  await page.getByRole("option", { name: "Barras agrupadas" }).click();
  await expect(page.getByRole("img", { name: /Barras agrupadas/ })).toBeVisible();
  await page.getByRole("button", { name: "Criar análise" }).click();
  await page.getByRole("checkbox", { name: "Selecionar Labirinto de teste" }).check();
  await page.getByRole("button", { name: "Concluir" }).click();
  await expect(table.getByRole("columnheader", { name: "Distância percorrida (px)" })).toBeVisible();
  await expect(table.getByRole("row", { name: /Labirinto de teste/ }).getByRole("cell").last()).toHaveText("4");
  await indicators.click();
  await expect(page.getByRole("option", { name: /^Velocidade média/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /Cobertura da trajetória|Primeira presença|Visitas ao braço B/ })).toHaveCount(0);
});

test("o vídeo do Labirinto Radial mantém a camada de rastreamento montada ao reproduzir", async ({ page }) => {
  const fixtures = protocolRuns();
  const experiment = fixtures.experiments.find(item => item.testType === "radial_arm_maze")!;
  experiment.trackingSelection = { engine: "opencv", jobId: "ram-local" };
  fixtures.tracking["ram-local"] = sampleFixture().filter(sample => sample.frameIndex !== 20);
  await prepareDesktop(page, "idle", undefined, [], fixtures);
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await page.getByRole("heading", { name: "Labirinto de teste", exact: true }).click();
  await page.getByRole("tab", { name: "Detalhes", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "Detalhes", exact: true }).getByRole("tablist")).toHaveCount(0);
  await expect(page.getByText("Eventos e métricas experimentais", { exact: true })).toHaveCount(0);
  const player = page.locator(".ram-review-video");
  const video = player.locator("video");
  const layerSelector = 'svg[aria-label="Caixa corporal e trajetória no frame atual"]';
  const box = player.locator(layerSelector).locator('rect[stroke-width="4"]');
  await video.scrollIntoViewIfNeeded();
  await expect.poll(() => video.evaluate(node => (node as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
  // A metadata-only preload may not decode the first paused frame in WebKit.
  await video.evaluate(node => { (node as HTMLVideoElement).currentTime = .24; });
  await expect(box).toHaveCount(1);

  const observed = await video.evaluate(async (node, selector) => {
    const video = node as HTMLVideoElement;
    const stage = video.parentElement!;
    const layer = stage.querySelector(selector);
    const removed: string[] = [];
    const observer = new MutationObserver(records => {
      for (const record of records) for (const removedNode of record.removedNodes) removed.push(removedNode.nodeName);
    });
    observer.observe(stage, { childList: true });
    const end = new Promise<void>(resolve => {
      const inspect: VideoFrameRequestCallback = (_now, frame) => {
        if (frame.mediaTime >= .48) { video.pause(); resolve(); }
        else video.requestVideoFrameCallback(inspect);
      };
      video.requestVideoFrameCallback(inspect);
    });
    await video.play();
    await end;
    observer.disconnect();
    return { removed, sameVideo: stage.querySelector("video") === video, sameLayer: stage.querySelector(selector) === layer };
  }, layerSelector);
  expect(observed).toEqual({ removed: [], sameVideo: true, sameLayer: true });

  await video.evaluate(video => { (video as HTMLVideoElement).currentTime = .8; });
  await expect(player.locator(layerSelector)).toHaveCount(1);
  await expect(box).toHaveCount(0);
  await video.evaluate(video => { (video as HTMLVideoElement).currentTime = .84; });
  await expect(box).toHaveAttribute("x", "290.5");
});

test("os três protocolos compartilham o Resumo e exibem os dados da execução selecionada", async ({ page }) => {
  await prepareDesktop(page, "idle", undefined, [], protocolRuns());
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);

  const summary = page.getByRole("tabpanel", { name: "Resumo", exact: true });
  const metrics = summary.getByRole("region", { name: "Principais métricas" });
  const info = summary.locator(".result-summary > [data-slot='card']").first();
  const runs = info.getByRole("combobox", { name: "Execução do resumo" });
  const metric = (label: string) => metrics.getByRole("article").filter({ has: page.getByText(label, { exact: true }) }).locator("strong");
  const chooseRun = async (engine: string) => {
    await runs.click();
    await page.getByRole("option", { name: new RegExp(engine) }).click();
  };

  for (const [title, protocol, cards] of [["Campo aberto de teste", "Campo Aberto", 5], ["Nado de teste", "Nado Forçado", 4], ["Labirinto de teste", "Labirinto Radial", 4]] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByRole("heading", { name: title, exact: true }).click();
    await expect(page.locator(".results-heading .eyebrow")).toHaveText(`Resultados · ${protocol}`);
    await expect(metrics.getByRole("article")).toHaveCount(cards);
    if (protocol === "Labirinto Radial") {
      await expect(runs).toHaveText("Selecione uma execução");
      await expect(metric("Distância percorrida")).toHaveText("Não mensurável");
      await chooseRun("Máquina local");
      await expect(metric("Distância percorrida")).toHaveText("0,5 px");
      await expect(metric("Velocidade média")).toHaveText("12,5 px/s");
      await expect(summary.getByRole("table", { name: "Retiradas sugeridas automaticamente" })
        .getByRole("row", { name: /Pote P3.*00:00:00,800.*00:00:01,040/ })).toBeVisible();
      const rewardTimeline = summary.getByRole("group", { name: "Linha do tempo das recompensas" });
      await rewardTimeline.getByRole("button", { name: /Pote P3 · Sugestão de retirada/ }).click();
      const suggestionReview = page.getByRole("tabpanel", { name: "Recompensas", exact: true });
      const reviewTimeline = suggestionReview.getByRole("group", { name: "Linha do tempo das recompensas" });
      const position = reviewTimeline.getByRole("slider", { name: "Posição no vídeo das recompensas" });
      await expect(position).toBeInViewport({ ratio: 1 });
      await expect(suggestionReview.getByRole("combobox", { name: "Pote da retirada" })).toHaveText("Pote P3");
      await expect.poll(async () => Number(await position.inputValue())).toBeCloseTo(.3, 1);
      await suggestionReview.getByRole("button", { name: "Próxima sugestão" }).click();
      await expect(reviewTimeline.getByRole("button", { name: /Pote P5 · Sugestão de retirada/ })).toHaveAttribute("aria-pressed", "true");
      await expect.poll(async () => Number(await position.inputValue())).toBeCloseTo(.7, 1);
      await reviewTimeline.getByRole("button", { name: /Pote P3 · Sugestão de retirada/ }).click();
      await expect(suggestionReview.getByRole("combobox", { name: "Pote da retirada" })).toHaveText("Pote P3");
      await page.screenshot({ path: test.info().outputPath("Recompensas.png") });
      await page.getByRole("tab", { name: "Resumo", exact: true }).click();
      await summary.getByRole("button", { name: "Configurar escala" }).click();
      const scale = page.getByRole("dialog", { name: "Escala da trajetória" });
      await scale.getByLabel("Calibração espacial uniforme (pixels por cm)").fill("1");
      await scale.getByRole("button", { name: "Salvar escala", exact: true }).click();
      await expect(scale).toHaveCount(0);
      await expect(metric("Distância percorrida")).toHaveText("0,005 m");
      await expect(metric("Velocidade média")).toHaveText("0,125 m/s");
      await expect(summary.getByText(/Quadros processados|Resolução do vídeo|Taxa do vídeo|Tempo do processamento/)).toHaveCount(0);
      await expect(page.locator(".results-heading")).not.toContainText("fixture.mp4");
      await expect(metric("Recompensas retiradas")).toHaveText("Sem confirmação");
      await summary.getByText("Aproximações aos potes para revisar (1)", { exact: true }).click();
      await summary.getByRole("button", { name: /Pote P1 ·/ }).click();
      const review = page.getByRole("tabpanel", { name: "Recompensas", exact: true });
      await expect(review.getByRole("combobox", { name: "Pote da retirada" })).toHaveText("Pote P1");
      const video = review.locator("video");
      await expect.poll(() => video.evaluate(player => (player as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
      await video.evaluate(player => { (player as HTMLVideoElement).currentTime = .4; });
      await expect(review.getByText("Momento no vídeo 00:00:00,400")).toBeVisible();
      await review.getByRole("button", { name: "Confirmar retirada neste quadro" }).click();
      await expect(review.getByRole("group", { name: "Linha do tempo das recompensas" })
        .getByRole("button", { name: /Pote P1 · Retirada confirmada · 00:00:00,400/ })).toBeVisible();
      await page.getByRole("tab", { name: "Resumo", exact: true }).click();
      const removals = summary.getByRole("table", { name: "Retiradas confirmadas no vídeo" });
      await expect(removals.getByRole("row", { name: /Pote P1.*00:00:00,400/ })).toBeVisible();
      await expect(metric("Recompensas retiradas")).toHaveText("1");
    }
    if (protocol === "Nado Forçado") {
      await expect(metric("Quadros com presença")).toHaveText("2");
      await summary.getByRole("combobox", { name: "Animal do resumo" }).click();
      await page.getByRole("option", { name: "animal_2 · R2" }).click();
      await expect(metric("Quadros com presença")).toHaveText("1");
    }
    await expect(runs).toContainText("Máquina local");

    for (const [width, columns] of [[1440, cards], [980, cards], [760, 2], [540, 1]]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => metrics.evaluate((grid, viewportWidth) => {
        const infoCard = grid.nextElementSibling!;
        const page = grid.closest(".results-page")!;
        const main = page.closest("main")!;
        const pageStyle = getComputedStyle(page);
        const inset = parseFloat(pageStyle.paddingInlineStart) + parseFloat(pageStyle.paddingInlineEnd);
        const top = grid.getBoundingClientRect();
        const info = infoCard.getBoundingClientRect();
        return { viewport: window.innerWidth === viewportWidth && !document.body.hasAttribute("data-scroll-locked"),
          columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
          fitsPage: Math.abs(info.width - Math.min(1024, main.clientWidth - inset)) < 1,
          gap: Math.round(info.top - top.bottom), sameLeft: info.left === top.left, sameWidth: info.width === top.width,
          overflow: grid.scrollWidth > grid.clientWidth };
      }, width)).toEqual({ viewport: true, columns, fitsPage: true, gap: 16, sameLeft: true, sameWidth: true, overflow: false });
      if (width === 1440) await page.screenshot({ path: test.info().outputPath(`${protocol}.png`) });
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    if (protocol !== "Campo Aberto") {
      await chooseRun("Google Colab");
      await expect(runs).toContainText("Google Colab");
      if (protocol === "Nado Forçado") {
        await expect(metric("Quadros com presença")).toHaveText("4");
        await expect(metric("Caixa visual com presença")).toHaveText("75,0%");
        await expect(summary.getByText("Cobertura anatômica com presença")).toBeVisible();
      } else {
        await expect(metric("Distância percorrida")).toHaveText("0,04 m");
        await expect(metric("Velocidade média")).toHaveText("0,5 m/s");
        await expect(summary.getByRole("button", { name: "Revisar sugestão P3" })).toBeVisible();
        await expect(metric("Recompensas retiradas")).toHaveText("1");
        await summary.getByRole("button", { name: "Desfazer P1" }).click();
        await expect(metric("Recompensas retiradas")).toHaveText("Sem confirmação");
        await page.getByRole("tab", { name: "Detalhes", exact: true }).click();
        const details = page.getByRole("tabpanel", { name: "Detalhes", exact: true });
        await expect(details.getByText("Trajetória observada", { exact: true })).toBeVisible();
        await expect(details.getByRole("tablist")).toHaveCount(0);
      }
    }
    await page.getByRole("main").getByRole("button", { name: "Experimentos", exact: true }).click();
  }
});

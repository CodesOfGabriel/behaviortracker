import { test, expect, openExperiment, prepareDesktop } from "./desktop";

test("the running analysis fits in the minimum desktop window without scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 620 });
  await openExperiment(page, "running");
  const layout = await page.locator(".app-shell").evaluate(shell => {
    const sidebar = shell.querySelector(".sidebar")!.getBoundingClientRect();
    const workspace = shell.querySelector(".workspace")!.getBoundingClientRect();
    const page = shell.querySelector(".results-page")!.getBoundingClientRect();
    const workflow = shell.querySelector(".analysis-workflow")!.getBoundingClientRect();
    return { rail: sidebar.width, workspaceStart: workspace.left, leftInset: workflow.left - page.left, rightInset: page.right - workflow.right };
  });
  expect(layout.rail).toBe(48);
  expect(layout.workspaceStart).toBe(layout.rail);
  expect(layout.leftInset).toBeGreaterThanOrEqual(20);
  expect(layout.leftInset).toBeLessThanOrEqual(36);
  expect(layout.rightInset).toBeCloseTo(layout.leftInset);
  const toolbar = page.getByRole("toolbar", { name: "Controles da janela" });
  await expect(toolbar.getByText("Behavior Tracker", { exact: true })).toHaveCount(0);
  await expect(page.locator(".topbar").getByText("Behavior Tracker", { exact: true })).toHaveCount(0);
  if (!await page.locator("html").evaluate(html => html.classList.contains("desktop-chrome-mac"))) {
    for (const name of ["Minimizar janela", "Maximizar ou restaurar janela", "Fechar janela"]) {
      await expect(toolbar.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
    }
  }
  const workflow = page.getByRole("region", { name: "Etapas do processamento" });
  await expect(workflow.getByLabel(/Tempo de execução:/)).toBeInViewport({ ratio: 1 });
  await expect(workflow.getByRole("progressbar")).toBeInViewport({ ratio: 1 });
  const steps = workflow.getByRole("listitem");
  await expect(steps).toHaveCount(5);
  for (const step of await steps.all()) await expect(step).toBeInViewport({ ratio: 1 });
  await expect(workflow.getByRole("status")).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(620);
  const userMenu = page.getByRole("button", { name: "Abrir menu do usuário" });
  await userMenu.click();
  await expect(page.locator("#profile-menu").getByRole("button", { name: "Configurações" })).toBeInViewport({ ratio: 1 });
  await userMenu.click();
  await test.info().attach("layout da análise em 980 × 620", { body: await page.screenshot(), contentType: "image/png" });
});

test("the summary stays compact with unframed workspace actions", async ({ page }) => {
  await openExperiment(page);
  await page.getByRole("tab", { name: "Resumo", exact: true }).click();
  const summary = page.locator(".summary-card");
  const metrics = page.getByRole("region", { name:"Principais métricas" });
  const actions = page.locator(".topbar-actions");
  const createExperiment = actions.getByRole("button", { name: "Novo experimento" });
  const localData = actions.getByText("Dados locais", { exact: true });
  const colab = actions.getByRole("button", { name: "Informações do Colab" });
  await expect(summary.getByRole("combobox", { name: "Execução do resumo" })).toContainText("Máquina local");
  await expect(createExperiment).toBeVisible();
  for (const item of [localData, colab]) {
    await expect(item).toBeVisible();
    await expect(item).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(item).toHaveCSS("border-top-width", "0px");
  }
  await expect(page.locator(".topbar")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.locator(".topbar")).toHaveCSS("border-bottom-width", "0px");

  for (const viewport of [{ width: 980, height: 620 }, { width: 1440, height: 900 }]) {
    await page.setViewportSize(viewport);
    const rail = (await page.locator(".sidebar").boundingBox())!;
    const panel = (await summary.boundingBox())!;
    const local = (await localData.boundingBox())!;
    const colabButton = (await colab.boundingBox())!;
    const create = (await createExperiment.boundingBox())!;
    expect(local.x - (rail.x + rail.width)).toBeLessThan(64);
    expect(colabButton.x).toBeGreaterThan(local.x + local.width);
    expect(colabButton.x).toBeLessThan(viewport.width / 2);
    expect(create.x).toBeGreaterThan(viewport.width / 2);
    expect(panel.x - (rail.x + rail.width)).toBeGreaterThanOrEqual(20);
    expect(panel.width).toBeLessThanOrEqual(1024);
    expect(panel.height).toBeLessThan(320);
    const metricFirst = await metrics.evaluate(grid =>
      grid.getBoundingClientRect().bottom < document.querySelector(".summary-card")!.getBoundingClientRect().top);
    expect(metricFirst).toBe(true);
    await expect(metrics).toBeInViewport({ ratio: 1 });
    if(viewport.height>=900)await expect(summary).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`resumo-${viewport.width}.png`) });
  }

  await colab.click();
  await expect(page.getByRole("dialog", { name: "Assinatura do Colab" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(colab).toHaveAttribute("aria-expanded", "false");

  await page.setViewportSize({ width: 1920, height: 1080 });
  const title = page.locator(".results-page h1");
  const titleLeft = (await title.boundingBox())!.x;
  await page.getByRole("tab", { name: "Análise", exact: true }).click();
  expect((await title.boundingBox())!.x).toBeCloseTo(titleLeft);
});

test("the video tab shows saved runs before playing just the chosen MP4", async ({ page }) => {
  await page.route("**/gallery-test-poster.jpg", route => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="135"><rect width="100%" height="100%" fill="#617d71"/></svg>',
  }));
  await openExperiment(page, "video-gallery");
  await page.getByRole("tab", { name: "Vídeo", exact: true }).click();
  const gallery = page.locator(".video-gallery-grid");
  await expect(gallery.getByRole("article")).toHaveCount(2);
  await expect(gallery.locator("img")).toHaveCount(2);
  await expect.poll(() => page.evaluate(() => window.__desktopTest.calls.filter(call => call.command === "get_result_video_thumbnail").length)).toBe(2);
  await gallery.getByRole("article").nth(1).getByRole("button", { name: "Localizar arquivo" }).click();
  await expect.poll(() => page.evaluate(() => window.__desktopTest.calls.find(call => call.command === "reveal_result_video")?.args.fileName)).toBe("tracking-00-local-audit.mp4");
  await expect(page.locator("video")).toHaveCount(0);
  const play = gallery.getByRole("button", { name: /Reproduzir.*tracking/ }).first();
  await play.click();
  const dialog = page.getByRole("dialog", { name: "Reprodução do vídeo" });
  const video = dialog.locator("video");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(page.locator("video")).toHaveCount(0);
  await expect(play).toBeFocused();
});

for (const viewport of [{ width: 980, height: 620 }, { width: 1440, height: 900 }]) {
  test(`one click starts local analysis with history collapsed at ${viewport.width} × ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openExperiment(page);
    const history = page.locator(".analysis-settings");
    const analyze = page.getByRole("button", { name: "Analisar", exact: true });
    const starts = () => page.evaluate(() => window.__desktopTest.calls.filter(c => c.command === "start_local_tracking"));

    await expect(history).not.toHaveAttribute("open", "");
    await expect(page.getByRole("combobox", { name: "Modelo local" })).toHaveCount(0);
    expect(await starts()).toHaveLength(0);
    await analyze.click();
    await expect.poll(starts).toHaveLength(1);
    expect((await starts())[0].args).toMatchObject({ experimentId: "ui-open-field", uploadId: "original-01", optimizeVideo: false,
      expectedVideoSha256: "a".repeat(64), config: { protocol: "open_field", strategy: "classical_roi_v1", maxWidth: 640, useOpenCL: false,
        referenceApproved: false, anatomyMode: "oft_resnet50_d", poseCropSource: "learned_landmark_region_v1" } });
    await expect(page.locator("dialog:modal")).toHaveCount(0);
    await expect(analyze).toBeDisabled();
    await expect(page.getByRole("switch")).toBeDisabled();
    await page.getByRole("tab", { name: "Resumo", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Resumo", exact: true })).toHaveAttribute("aria-selected", "true");
  });
}

for (const scenario of ["model-slow", "model-error"] as const) {
  test(`optional behavior model ${scenario} cannot block starting tracking`, async ({ page }) => {
    await openExperiment(page, scenario);
    await page.getByRole("button", { name: "Analisar", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__desktopTest.calls.filter(c => c.command === "start_local_tracking"))).toHaveLength(1);
  });
}

for (const scenario of ["stage-error", "start-error"] as const) {
  test(`${scenario} is visible and allows retrying`, async ({ page }) => {
    await openExperiment(page, scenario);
    const analyze = page.getByRole("button", { name: "Analisar", exact: true });
    const command = scenario === "stage-error" ? "get_staged_analysis_video" : "start_local_tracking";
    const attempts = () => page.evaluate(cmd => window.__desktopTest.calls.filter(c => c.command === cmd).length, command);
    const before = await attempts();
    await analyze.click();
    await expect(page.locator(".workflow-current-error")).toContainText("Falha de teste");
    await expect(analyze).toBeEnabled();
    await analyze.click();
    await expect.poll(attempts).toBe(before + 2);
    await expect(analyze).toBeEnabled();
  });
}

test("active jobs disable starting and changing the processing engine", async ({ page }) => {
  await openExperiment(page, "running");
  await expect(page.getByRole("button", { name: "Analisar", exact: true })).toBeDisabled();
  await expect(page.getByRole("switch")).toBeDisabled();
  await expect(page.locator("dialog:modal")).toHaveCount(0);
  await page.getByRole("tab", { name: "Resumo", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Resumo", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("local jobs queue across experiments, cancel in place, and recover after reload", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await prepareDesktop(page, "local-queue");
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  const queue = page.getByRole("region", { name: "Fila de análises locais" });
  const dashboard = page.getByRole("button", { name: "Visão geral", exact: true });

  async function open(title: string) {
    const heading = page.getByRole("heading", { name: title, exact: true });
    if (!await heading.isVisible()) await page.getByRole("button", { name: "Próxima página" }).click();
    await heading.click();
    await page.getByRole("tab", { name: "Análise", exact: true }).click();
    const engine = page.getByRole("switch");
    if (!await engine.isChecked()) await engine.press("Space");
  }
  const analyse = () => page.getByRole("button", { name: "Analisar", exact: true }).click();

  await open("Campo aberto de teste");
  await analyse();
  await expect.poll(() => page.evaluate(() => window.__desktopTest.calls.find(call =>
    call.command === "start_local_tracking")?.args.config)).toMatchObject({
    anatomyMode: "oft_resnet50_d", poseCropSource: "learned_landmark_region_v1",
  });
  await dashboard.click();
  await open("Campo aberto B");
  await analyse();
  await expect(page.getByRole("heading", { name: "Análise na fila" })).toBeVisible();
  await expect(page.getByLabel(/Tempo na fila:/)).toBeVisible();
  const tabs = page.getByRole("tablist", { name: "Áreas dos resultados de Campo Aberto" });
  const resultTabs = tabs.getByRole("tab", { name: /^(Vídeo|Rearing|Trajetória|Detalhes|Arquivos)$/ });
  await expect(resultTabs.and(page.locator(":disabled"))).toHaveCount(5);
  await dashboard.click();
  await open("Campo aberto C");
  await analyse();
  await dashboard.click();
  await expect(queue.getByRole("listitem").nth(0)).toContainText("Campo aberto de teste");
  await expect(queue.getByRole("listitem").nth(1)).toContainText("Na fila · posição 1");
  await expect(queue.getByRole("listitem").nth(2)).toContainText("Na fila · posição 2");
  await queue.getByRole("button", { name: "Cancelar análise de Campo aberto C" }).click();
  await expect(queue.getByRole("listitem")).toHaveCount(2);

  await page.reload();
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await expect(queue.getByRole("listitem")).toHaveCount(1);
  await expect(queue.getByRole("listitem")).toContainText("Campo aberto B");
  await expect(queue.getByRole("listitem")).toContainText("Em andamento");
  await open("Campo aberto B");
  await expect(resultTabs.and(page.locator(":disabled"))).toHaveCount(5);
  await page.evaluate(() => window.__desktopTest.finishLocalJob?.("queue-2", "succeeded"));
  await expect(resultTabs.and(page.locator(":enabled"))).toHaveCount(5);
  await tabs.getByRole("tab", { name: "Detalhes", exact: true }).click();
  await expect(page.getByRole("tabpanel", { name: "Detalhes", exact: true })).toBeVisible();
  await dashboard.click();
  await expect(queue).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const entries = JSON.parse(localStorage.getItem("behavetracker.experiments.v1") ?? "[]");
    return Object.fromEntries(entries.map((entry: { id: string; trackingSelection?: { jobId: string } }) =>
      [entry.id, entry.trackingSelection?.jobId ?? null]));
  })).toEqual({ "ui-open-field": "tracking-01", "oft-B": "queue-2", "oft-C": null });
});

test("cancelling an active job lets the user start a new analysis", async ({ page }) => {
  await openExperiment(page, "running");
  await page.getByText("Configuração e histórico de execuções", { exact: true }).click();
  await page.getByRole("button", { name: "Cancelar", exact: true }).click();
  const analyze = page.getByRole("button", { name: "Analisar", exact: true });
  await expect(analyze).toBeEnabled();
  await analyze.click();
  await expect.poll(() => page.evaluate(() => window.__desktopTest.calls.filter(c => c.command === "start_local_tracking"))).toHaveLength(1);
  expect(await page.evaluate(() => window.__desktopTest.calls.filter(c => c.command === "cancel_local_tracking"))).toHaveLength(1);
});

test("a cancellation failure is visible and cannot falsely unlock a still-running job", async ({ page }) => {
  await openExperiment(page, "cancel-error");
  await page.getByText("Configuração e histórico de execuções", { exact: true }).click();
  await page.getByRole("button", { name: "Cancelar", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Falha de teste ao cancelar");
  await expect(page.getByRole("button", { name: "Analisar", exact: true })).toBeDisabled();
  await page.getByRole("tab", { name: "Resumo", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Resumo", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("Analyze uses the selected engine and local mode needs no model selection", async ({ page }) => {
  await openExperiment(page);
  await page.locator(".analysis-engine-switch").click();
  await expect(page.getByRole("switch")).not.toBeChecked();
  const analyze = page.getByRole("button", { name: "Analisar", exact: true });
  await analyze.click();
  await expect(page.locator(".workflow-current-error")).toContainText("Nenhum runtime GPU elegível está disponível.");
  await page.getByRole("switch").press("Space");
  await expect(page.getByRole("switch")).toBeChecked();
  const starts = () => page.evaluate(() => window.__desktopTest.calls.filter(c => c.command === "start_local_tracking"));
  expect(await starts()).toHaveLength(0);
  await analyze.click();
  await expect.poll(starts).toHaveLength(1);
});

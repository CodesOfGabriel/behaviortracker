import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";
import type { RadialMazeExperiment } from "../../src/types";
import { expect, prepareDesktop, test } from "./desktop";

async function clickFrame(page: Page, frame: Locator, x: number, y: number) {
  await frame.scrollIntoViewIfNeeded();
  const point = await frame.evaluate((svg: SVGSVGElement, { x, y }) => {
    const { width, height } = svg.viewBox.baseVal;
    const scale = Math.min(width, height);
    const point = new DOMPoint(width / 2 + x * scale, height / 2 + y * scale).matrixTransform(svg.getScreenCTM()!);
    return { x: point.x, y: point.y };
  }, { x, y });
  await page.mouse.click(point.x, point.y);
}

for (const radial of [true, false]) {
  test(`Labirinto Radial salva na fase 3 com ${radial ? "braços automáticos" : "rastreamento disponível sem braços"}`, async ({ page }) => {
    await prepareDesktop(page, "empty");
    await page.goto("/");
    await expect(page.locator("#startup-splash")).toHaveCount(0);
    await page.locator(".topbar-actions").getByRole("button", { name: "Novo experimento" }).click();
    await page.getByRole("button", { name: /Labirinto Radial/ }).click();
    await page.getByLabel("Nome do experimento").fill("Sessão radial de teste");
    await page.getByLabel("ID científico do animal").fill("R1");
    await page.getByRole("button", { name: "Continuar", exact: true }).click();
    await page.locator('.ram-wizard input[type="file"]').setInputFiles(fileURLToPath(new URL("../fixtures/arena.mp4", import.meta.url)));
    await expect(page.getByRole("button", { name: "Continuar", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Continuar", exact: true }).click();

    const angles = Array.from({ length: 8 }, (_, i) => i * Math.PI / 4);
    const contour = radial ? angles.flatMap(angle => [
      [0.12 * Math.cos(angle - Math.PI / 8), 0.12 * Math.sin(angle - Math.PI / 8)],
      [0.42 * Math.cos(angle) + 0.05 * Math.sin(angle), 0.42 * Math.sin(angle) - 0.05 * Math.cos(angle)],
      [0.42 * Math.cos(angle) - 0.05 * Math.sin(angle), 0.42 * Math.sin(angle) + 0.05 * Math.cos(angle)],
    ]) : [[-0.45, -0.45], [0.45, -0.45], [0.45, 0.45], [-0.45, 0.45]];
    const frame = page.getByRole("img", { name: /Frame para marcar/ });
    for (const [x, y] of contour) await clickFrame(page, frame, x, y);
    await page.getByRole("button", { name: "Continuar: Potes" }).click();
    for (const [index, angle] of angles.entries()) {
      await clickFrame(page, frame, 0.37 * Math.cos(angle), 0.37 * Math.sin(angle));
      if (index < angles.length - 1) await page.getByRole("button", { name: "Próximo pote" }).click();
    }
    await page.getByRole("button", { name: "Continuar: Recompensas" }).click();
    await expect(page.getByText("Geometria · fase 3 de 3")).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Fases da geometria" }).getByRole("button")).toHaveCount(3);
    const save = page.getByRole("button", { name: "Salvar experimento de Labirinto Radial" });
    await expect(save).toBeDisabled();
    for (const pot of [1, 3, 5, 7]) await page.getByRole("button", { name: new RegExp(`Pote ${pot} de 8`) }).click();
    await save.click();

    await expect(page.getByRole("heading", { name: "Sessão radial de teste" })).toBeVisible();
    const saved = await page.evaluate((): RadialMazeExperiment => JSON.parse(localStorage.getItem("behavetracker.experiments.v1")!)
      .find((experiment: RadialMazeExperiment) => experiment.testType === "radial_arm_maze"));
    expect(saved.geometry.arms.filter(arm => arm.baited).map(arm => arm.id)).toEqual([1, 3, 5, 7]);
    expect(saved.geometry.eventGeometrySource).toBe(radial ? "contour_cups_v1" : undefined);
    if (radial) expect(saved.geometry.arms.every(arm => arm.polygonPx.length >= 3)).toBe(true);
    await page.getByRole("tab", { name: "Detalhes", exact: true }).click();
    const details = page.getByRole("tabpanel", { name: "Detalhes", exact: true });
    await expect(details.getByRole("heading", { name: "Resultado local" })).toBeVisible();
    await expect(details.getByRole("tablist")).toHaveCount(0);
    await page.getByRole("tab", { name: "Análise", exact: true }).click();
    await page.getByRole("button", { name: "Analisar", exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.__desktopTest.calls.find(call => call.command === "start_local_tracking")?.args.config))
      .toMatchObject({ protocol: "radial_arm_maze", anatomyMode: "wistar_lab_v1", walkablePolygonPx: saved.geometry.walkablePolygonPx,
        walkableMaskVersion: saved.geometry.walkableMaskVersion,
        rewardCups: saved.geometry.arms.filter(arm => arm.baited).map(arm => ({ id: arm.id, polygonPx: arm.cupPolygonPx })) });
  });
}

import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect, openExperiment, prepareDesktop } from "./desktop";

test("Sobre fits without scrolling at the minimum desktop window size", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 980, height: 620 });
  await prepareDesktop(page);
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await page.getByRole("button", { name: "Sobre", exact: true }).click();
  const about = page.locator(".about-page");
  await expect(about).toBeInViewport({ ratio: 1 });
  await expect(about.getByRole("region", { name: "Publicação científica" }).getByRole("link")).toBeInViewport({ ratio: 1 });
  const authors = about.getByRole("region", { name: "Autoria" });
  const acknowledgements = about.getByRole("region", { name: "Agradecimentos" });
  const institutions = about.getByRole("group", { name: "Instituições" });
  await expect(authors.getByRole("listitem")).toHaveCount(3);
  await expect(acknowledgements.getByRole("link", { name: "La Trobe University" })).toBeInViewport({ ratio: 1 });
  await expect(institutions.getByRole("img")).toHaveCount(3);
  const authorsBox = (await authors.boundingBox())!;
  const acknowledgementsBox = (await acknowledgements.boundingBox())!;
  const institutionsBox = (await institutions.boundingBox())!;
  expect(acknowledgementsBox.x - authorsBox.x - authorsBox.width).toBeGreaterThanOrEqual(12);
  expect(institutionsBox.y - authorsBox.y - authorsBox.height).toBeGreaterThanOrEqual(12);
  const ufpel = institutions.getByRole("img", { name: /UFPel/ });
  await expect.poll(() => ufpel.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  const seal = (await ufpel.boundingBox())!;
  const frame = (await ufpel.locator("..").boundingBox())!;
  expect(seal.width).toBeCloseTo(seal.height);
  expect(Math.abs(seal.x + seal.width / 2 - frame.x - frame.width / 2)).toBeLessThan(1);
  expect(Math.abs(seal.y + seal.height / 2 - frame.y - frame.height / 2)).toBeLessThan(1);
  await about.screenshot({ path: testInfo.outputPath("sobre.png") });
  expect(await page.locator("main").evaluate(main => main.scrollHeight - main.clientHeight)).toBe(0);
});

test("an optimized open-field video can be resumed after restarting the app", async ({ page }) => {
  await prepareDesktop(page, "video-prepared");
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await page.getByRole("button", { name: "Novo experimento", exact: true }).click();
  await page.getByRole("button", { name: /Campo Aberto/ }).click();
  await page.getByPlaceholder("Ex.: RAT_001").fill("RAT_042");
  await page.getByPlaceholder("Gerado automaticamente se ficar vazio").fill("Sessão de campo aberto");
  await page.getByRole("button", { name: "Continuar" }).click();
  await page.locator('.video-step input[type="file"]').setInputFiles("tests/fixtures/arena.mp4");
  await expect(page.locator(".wizard-heading").getByText("Rascunho salvo", { exact: true })).toBeVisible();
  await expect(page.getByText("Cópia otimizada para análise")).toBeVisible();

  await page.reload();
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await page.getByRole("button", { name: "Retomar rascunho de Campo Aberto" }).click();
  await expect(page.getByRole("heading", { name: "Vídeo da sessão" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "arena.mp4" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continuar" })).toBeEnabled();
  const calls = await page.evaluate(() => window.__desktopTest.calls);
  expect(calls).toContainEqual({ command: "get_staged_video_path", args: { experimentId: expect.any(String), uploadId: "optimized-upload" } });
  expect(calls.some(call => call.command === "begin_video_staging" || call.command === "prepare_analysis_video")).toBe(false);
  await page.getByRole("button", { name: "Voltar à etapa anterior" }).click();
  await expect(page.getByPlaceholder("Ex.: RAT_001")).toHaveValue("RAT_042");
  await expect(page.getByPlaceholder("Gerado automaticamente se ficar vazio")).toHaveValue("Sessão de campo aberto");

  const next = page.getByRole("button", { name: "Continuar" });
  await next.click();
  await next.click();
  await page.getByRole("button", { name: "Confirmar borda", exact: true }).click();
  await page.getByRole("button", { name: "Confirmar chão", exact: true }).click();
  await next.click();
  await page.getByRole("button", { name: "Criar e abrir Análise Completa" }).click();
  const tabs = page.getByRole("tablist", { name: "Áreas dos resultados de Campo Aberto" });
  await expect(tabs.getByRole("tab").and(page.locator(":disabled"))).toHaveCount(5);
});

test("video preparation fits within the minimum desktop window", async ({ page }) => {
  await page.setViewportSize({ width: 980, height: 620 });
  await prepareDesktop(page);
  await page.goto("/");
  await expect(page.locator("#startup-splash")).toHaveCount(0);
  await page.getByRole("button", { name: "Novo experimento", exact: true }).click();
  await page.getByRole("button", { name: /Campo Aberto/ }).click();
  await page.getByPlaceholder("Ex.: RAT_001").fill("RAT_001");
  const next = page.getByRole("button", { name: "Continuar" });
  await next.click();

  await expect(next).toBeInViewport({ ratio: 1 });
  await page.locator('.video-step input[type="file"]').setInputFiles("tests/fixtures/arena.mp4");
  await expect(page.getByRole("progressbar", { name: "Preparação do vídeo" })).toBeInViewport({ ratio: 1 });
  await expect(next).toBeInViewport({ ratio: 1 });
  await expect(next).toBeDisabled();
  expect(await page.locator("main").evaluate(main => main.scrollHeight - main.clientHeight)).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBe(0);
});

test("application forms use the shared select instead of platform menus", async () => {
  function audit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) audit(path);
      else if (path.endsWith(".tsx") && !path.endsWith(".test.tsx")) {
        expect(readFileSync(path, "utf8"), path).not.toMatch(/<(select|datalist)\b/);
      }
    }
  }
  audit(resolve("src"));
});

for (const viewport of [{ width: 980, height: 620 }, { width: 1440, height: 900 }]) {
  test(`open-field result tabs stay visible and disabled before analysis at ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openExperiment(page, "empty", []);
    const tabs = page.getByRole("tablist", { name: "Áreas dos resultados de Campo Aberto" });
    for (const name of ["Vídeo", "Rearing", "Trajetória", "Detalhes", "Arquivos"]) {
      const tab = tabs.getByRole("tab", { name, exact: true });
      await expect(tab).toBeVisible();
      await expect(tab).toBeDisabled();
      await expect(tab).toHaveCSS("opacity", "0.5");
    }
    const summary = tabs.getByRole("tab", { name: "Resumo", exact: true });
    const analysis = tabs.getByRole("tab", { name: "Análise", exact: true });
    await summary.click();
    await page.keyboard.press("ArrowRight");
    await expect(analysis).toBeFocused();
    await expect(analysis).toHaveAttribute("aria-selected", "true");
  });
}

test("tracking select supports keyboard, Escape and focus restoration", async ({ page }) => {
  await openExperiment(page);
  await page.getByRole("tab", { name: "Rearing", exact: true }).click();
  const tracking = page.getByRole("combobox", { name: "Tracking usado na análise comportamental" });
  await tracking.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("listbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(tracking).toBeFocused();
});

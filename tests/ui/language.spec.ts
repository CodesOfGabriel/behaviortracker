import { expect, prepareDesktop, test } from "./desktop";

test("settings switch the application language immediately and remember it across restarts", async ({ page }) => {
  await prepareDesktop(page);
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR");
  await page.getByRole("button", { name: "Abrir menu do usuário" }).click();
  await page.getByRole("button", { name: "Configurações", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Configurações" })).toBeVisible();
  await page.getByLabel("Nome completo").fill("Draft name");
  await page.getByRole("tab", { name: "Idioma", exact: true }).click();
  await page.getByRole("combobox", { name: "Idioma" }).click();
  await page.getByRole("option", { name: "English (US)" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Language" })).toHaveText("English (US)");
  await page.getByRole("tab", { name: "Researcher" }).click();
  await expect(page.getByLabel("Full name")).toHaveValue("Draft name");

  await page.getByRole("button", { name: "Overview", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Recent experiments" })).toBeVisible();
  await page.getByRole("heading", { name: "Campo aberto de teste", exact: true }).click();
  await expect(page.getByRole("tab", { name: "Summary", exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Analysis", exact: true }).click();
  const steps = page.getByRole("region", { name: "Processing steps" });
  await expect(steps.getByText("Detecting animal", { exact: true })).toBeVisible();
  await expect(steps.getByRole("button", { name: "Analyze", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Charts", exact: true }).click();
  await expect(page.getByRole("heading", { name: "No chart analyses" })).toBeVisible();
  await page.getByRole("button", { name: "About", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Authors" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Acknowledgments" })).toContainText("sharing the mathematical foundations");

  await page.getByRole("button", { name: "New experiment", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Select a protocol" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Radial Arm Maze/ })).toBeVisible();
  await page.getByRole("button", { name: /Forced Swim/ }).click();
  await expect(page.getByRole("heading", { name: "Configure Forced Swim" })).toBeVisible();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  await page.getByRole("button", { name: "Open user menu" }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Language", exact: true }).click();
  await page.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "Português (Brasil)" }).click();
  await expect(page.getByRole("heading", { name: "Configurações" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "pt-BR");
});

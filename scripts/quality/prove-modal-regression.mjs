// Negative control: disable the start action in an isolated source copy and
// verify the browser test detects that a click makes no tracking request.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { command } from "./core.mjs";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const require = createRequire(join(root, "package.json"));
const temporary = mkdtempSync(join(tmpdir(), "behavetracker-local-analysis-negative-"));
try {
  for (const name of ["src", "public", "tests", "index.html", "package.json", "package-lock.json", "vite.config.ts", "playwright.config.ts"]) {
    cpSync(join(root, name), join(temporary, name), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(temporary, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const source = join(temporary, "src/features/local/LocalAnalysisPanel.tsx");
  const original = readFileSync(source, "utf8");
  const mutated = original.replace("run: () => void run()", "run: () => undefined");
  if (mutated === original) throw new Error("A mutação não foi aplicada; atualize o controle negativo.");
  writeFileSync(source, mutated);
  const vite = join(dirname(require.resolve("vite/package.json")), "bin/vite.js");
  command(process.execPath, [vite, "build"], { cwd: temporary });
  const result = spawnSync(process.execPath, [require.resolve("@playwright/test/cli"), "test", "--project=chromium",
    "--grep", "one click starts local analysis with history collapsed at 980", "--reporter=json"],
  { cwd: temporary, encoding: "utf8", timeout: 120_000, maxBuffer: 5_000_000 });
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout);
  const failure = report.suites?.flatMap(suite => suite.specs ?? []).flatMap(spec => spec.tests ?? []).flatMap(test => test.results ?? []).flatMap(run => run.errors ?? []);
  const missingStart = failure.some(error => {
    const message = stripVTControlCharacters(error.message);
    return message.includes("toHaveLength") && /Received length:\s*0/.test(message);
  });
  if (result.status === 0 || report.stats?.unexpected !== 1 || !missingStart) {
    throw new Error("O controle negativo falhou por um motivo diferente da ausência da execução local.\n" + JSON.stringify({ stats: report.stats, errors: report.errors, failure }) + result.stderr);
  }
  mkdirSync(join(root, "test-results"), { recursive: true });
  writeFileSync(join(root, "test-results/local-analysis-negative-control.json"), JSON.stringify({
    mutation: "local analysis action does not start a job",
    expectedFailure: true, unexpectedFailures: report.stats.unexpected,
    errors: failure.map(error => error.message),
  }, null, 2));
  console.log("O teste detectou que o clique não iniciou uma execução local.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally { rmSync(temporary, { recursive: true, force: true }); }

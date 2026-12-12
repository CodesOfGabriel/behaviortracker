import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = path.join(root, "src-tauri");
const contracts = path.join(root, "models", "oft_resnet50_d");
const [pose, localizer, output] = process.argv.slice(2);

if (!pose || !localizer || !output) {
  throw new Error("Uso: node scripts/prepare-local-oft-resnet-pack.mjs pose.onnx localizer.onnx private/config.json");
}

const config = path.resolve(output);
const relativeOutput = path.relative(path.join(root, "private"), config);
if (!relativeOutput || relativeOutput.startsWith("..") || path.isAbsolute(relativeOutput)) {
  throw new Error("Salve a configuração do instalador local na pasta private/.");
}

const resources = {};
for (const [filename, input, contract] of [
  ["pose.onnx", pose, "manifest.json"],
  ["localizer.onnx", localizer, "landmark-region.json"],
]) {
  const file = realpathSync(input);
  const expected = JSON.parse(readFileSync(path.join(contracts, contract), "utf8")).files[filename];
  const stat = statSync(file);
  if (!stat.isFile() || stat.size !== expected.sizeBytes) {
    throw new Error(`Tamanho inválido para o modelo certificado ${filename}.`);
  }
  const sha256 = createHash("sha256");
  for await (const chunk of createReadStream(file)) sha256.update(chunk);
  if (sha256.digest("hex") !== expected.sha256) {
    throw new Error(`Integridade inválida para o modelo certificado ${filename}.`);
  }
  const source = path.relative(desktop, file).split(path.sep).join("/");
  resources[source] = `models/oft_resnet50_d/${filename}`;
}

mkdirSync(path.dirname(config), { recursive: true });
writeFileSync(config, JSON.stringify({ bundle: { resources } }, null, 2) + "\n", "utf8");
console.log("Configuração privada gerada com os dois modelos ONNX certificados.");

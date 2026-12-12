import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const directory = path.join(root, "models", "wistar_df_v2");
const mode = process.argv[2] ?? "--installer";
const digest = async file => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
};

async function verifyRemote(filename, pin) {
  const response = await fetch(pin.url);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${filename}`);
  const hash = createHash("sha256");
  let received = 0;
  for await (const block of response.body) {
    received += block.length;
    if (received > pin.sizeBytes) throw new Error(`Tamanho remoto excedido: ${filename}`);
    hash.update(block);
  }
  if (received !== pin.sizeBytes || hash.digest("hex") !== pin.sha256) throw new Error(`Integridade remota inválida: ${filename}`);
}

try {
  if (!["--installer", "--local", "--remote"].includes(mode)) throw new Error("Modo esperado: --installer, --local ou --remote");
  const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"));
  const config = JSON.parse(readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"));
  if (manifest.registryVersion !== "model-delivery-2" || manifest.bundleId !== "wistar_df_v2"
    || manifest.keypointCount !== 27 || manifest.releaseTag !== "models-wistar-df-v2-r1") throw new Error("Registro Wistar incompatível");
  const names = ["best_detector.pth", "snapshot-hrnet_w32-001.pt", "pytorch_config.yaml"];
  for (const filename of names) {
    const expected = manifest.files[filename];
    if (!expected || !/^[a-f0-9]{64}$/.test(expected.sha256) || !Number.isSafeInteger(expected.sizeBytes)
      || expected.sizeBytes <= 0 || (filename.endsWith(".yaml") ? expected.source !== "bundled-small-config" : expected.url !== `https://github.com/CodesOfGabriel/behaviortracker/releases/download/${manifest.releaseTag}/${filename}`)) {
      throw new Error(`Registro inválido: ${filename}`);
    }
    if (mode === "--local" || filename.endsWith(".yaml")) {
      const file = path.join(directory, filename);
      if (statSync(file).size !== expected.sizeBytes || await digest(file) !== expected.sha256) throw new Error(`Integridade local inválida: ${filename}`);
    }
    if (mode === "--remote" && expected.url) await verifyRemote(filename, expected);
  }
  const resources = Object.entries(config.bundle.resources);
  if (resources.some(([source, target]) => /\.(pth|pt|onnx)$/i.test(source) || /\.(pth|pt|onnx)$/i.test(target))) throw new Error("Checkpoint incluído no instalador");
  const lab = JSON.parse(readFileSync(path.join(root, "models", "wistar_lab_v1", "manifest.json"), "utf8"));
  const pose = lab.files["pose.onnx"];
  if (lab.modelId !== "wistar_lab_v1" || !/^models-wistar-lab-v1-c-\d{4}\.\d{2}\.\d{2}$/.test(lab.releaseTag)
    || !pose || !/^[a-f0-9]{64}$/.test(pose.sha256) || !Number.isSafeInteger(pose.sizeBytes) || pose.sizeBytes <= 0
    || pose.url !== `https://github.com/CodesOfGabriel/behaviortracker/releases/download/${lab.releaseTag}/pose.onnx`) {
    throw new Error("Registro Wistar Lab V1 incompatível com a release de pesos.");
  }
  for (const filename of ["pytorch_config.yaml", "manifest.json"]) {
    if (!resources.some(([source]) => source.endsWith(`/wistar_df_v2/${filename}`))) throw new Error(`Recurso pequeno ausente: ${filename}`);
  }
  const resnetTag = "models-oft-resnet50-d-2026.12.05";
  for (const [manifestName, filename] of [["manifest.json", "pose.onnx"], ["landmark-region.json", "localizer.onnx"]]) {
    const manifest = JSON.parse(readFileSync(path.join(root, "models", "oft_resnet50_d", manifestName), "utf8"));
    const pin = manifest.files[filename];
    if (manifest.releaseTag !== resnetTag || !pin || !/^[a-f0-9]{64}$/.test(pin.sha256)
      || !Number.isSafeInteger(pin.sizeBytes) || pin.sizeBytes <= 0
      || pin.url !== `https://github.com/CodesOfGabriel/behaviortracker/releases/download/${resnetTag}/${filename}`) {
      throw new Error(`Registro ResNet-50 D incompatível: ${filename}`);
    }
    if (mode === "--remote") await verifyRemote(filename, pin);
  }
  console.log(`Model Delivery v2 validado (${mode}); instalador sem checkpoints.`);
} catch (error) {
  console.error(`Verificação de modelos interrompida: ${error.message}`);
  process.exitCode = 1;
}

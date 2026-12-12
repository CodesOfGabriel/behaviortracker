const $ = id => document.getElementById(id);
const video = $("video");
const timeline = $("timeline");
const states = new Set([...$("state").options].map(option => option.value));
const landmarks = new Set([...$("point").options].map(option => option.value));
const visibilities = new Set([...$("visibility").options].map(option => option.value));
let manifest = null;
let intervals = [];
let anatomy = [];
let mediaUrl;
let pendingPoint;
let displayed = 0;

const status = message => { $("status").textContent = message; };
const subject = () => $("subject").value;
const boundary = frame => manifest.frameTimestampsSec[frame] ?? manifest.endSec;
const format = value => value.toFixed(3).replace(".", ",");
const labelOf = (id, value) => [...$(id).options].find(option => option.value === value)?.textContent;

function clearMedia() {
  $("review").disabled = true;
  cancelPoint();
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaUrl = undefined;
  video.removeAttribute("src");
  video.load();
}

async function mediaSha256(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function frameAt(time) {
  const pts = manifest.frameTimestampsSec;
  let start = 0;
  let end = pts.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (pts[middle] <= time + (manifest.reviewMedia?.maxPtsErrorSec ?? 0) + .000001) start = middle + 1;
    else end = middle;
  }
  return Math.max(0, start - 1);
}

function cancelPoint() {
  pendingPoint = null;
  video.classList.remove("pick");
}

function seek(index) {
  cancelPoint();
  video.pause();
  displayed = Math.max(0, Math.min(Number(timeline.max), index));
  video.currentTime = (boundary(displayed) + boundary(displayed + 1)) / 2;
  updatePosition();
}

function updatePosition() {
  timeline.value = String(displayed);
  $("time").textContent = `Quadro ${displayed} · ${format(boundary(displayed))} s`;
}

function trackDisplayedFrame() {
  if (!video.requestVideoFrameCallback) return;
  video.requestVideoFrameCallback((_, frame) => {
    if (manifest && !$("review").disabled) {
      displayed = frameAt(frame.mediaTime);
      updatePosition();
    }
    trackDisplayedFrame();
  });
}

function validateManifest(value) {
  const pts = value.frameTimestampsSec;
  if (value.schema !== "fst-review-recording-1" || !/^[a-f0-9]{64}$/.test(value.sourceSha256)
      || typeof value.sourceName !== "string" || !Number.isSafeInteger(value.sourceBytes) || value.sourceBytes <= 0
      || ![value.width, value.height].every(size => Number.isSafeInteger(size) && size > 0)
      || !Array.isArray(pts) || pts.length < 2 || pts[0] !== 0
      || pts.some((time, index) => !Number.isFinite(time) || index > 0 && time <= pts[index - 1])
      || !Number.isFinite(value.endSec) || value.endSec <= pts.at(-1) || !Array.isArray(value.subjects)
      || !value.subjects.length || value.subjects.some(id => typeof id !== "string" || !id.trim())
      || new Set(value.subjects).size !== value.subjects.length) throw new Error("Manifesto inválido.");
  if (value.reviewMedia && (typeof value.reviewMedia.name !== "string" || !Number.isSafeInteger(value.reviewMedia.bytes)
      || value.reviewMedia.bytes <= 0 || !/^[a-f0-9]{64}$/.test(value.reviewMedia.sha256)
      || !Number.isFinite(value.reviewMedia.maxPtsErrorSec) || value.reviewMedia.maxPtsErrorSec < 0 || value.reviewMedia.maxPtsErrorSec > .001001)) {
    throw new Error("Cópia de revisão inválida.");
  }
}

function validateInterval(row, other) {
  const { subjectId, state, startFrame, endFrame, startSec, endSec } = row;
  if (!manifest.subjects.includes(subjectId) || !states.has(state) || !Number.isInteger(startFrame) || !Number.isInteger(endFrame)
      || startFrame < 0 || endFrame <= startFrame || endFrame > manifest.frameTimestampsSec.length
      || startSec !== boundary(startFrame) || endSec !== boundary(endFrame)) throw new Error("Confira o início e o fim do intervalo.");
  if (other.some(item => item.subjectId === subjectId && startFrame < item.endFrame && item.startFrame < endFrame)) {
    throw new Error("Este intervalo se sobrepõe a uma anotação do mesmo animal.");
  }
}

function validatePoint(row) {
  const { subjectId, frameIndex, timestampSec, landmark, visibility, x, y } = row;
  if (!manifest.subjects.includes(subjectId) || !landmarks.has(landmark) || !visibilities.has(visibility)
      || !Number.isInteger(frameIndex) || frameIndex < 0 || frameIndex > Number(timeline.max) || timestampSec !== boundary(frameIndex)
      || (visibility === "visible" ? !(Number.isFinite(x) && x >= 0 && x < manifest.width && Number.isFinite(y) && y >= 0 && y < manifest.height)
        : x !== null || y !== null)) throw new Error("Anotação anatômica inválida.");
}

function samePoint(first, second) {
  return first.subjectId === second.subjectId && first.frameIndex === second.frameIndex && first.landmark === second.landmark;
}

function renderSaved() {
  $("counts").textContent = `${intervals.length} intervalos · ${anatomy.length} pontos`;
  const items = [];
  for (const [rows, kind] of [[intervals, "interval"], [anatomy, "point"]]) {
    rows.forEach((row, index) => {
      if (row.subjectId !== subject()) return;
      const item = document.createElement("li");
      const begin = kind === "interval" ? row.startFrame : row.frameIndex;
      item.textContent = kind === "interval"
        ? `${labelOf("state", row.state)} · ${format(row.startSec)}–${format(row.endSec)} s`
        : `${labelOf("point", row.landmark)} · ${labelOf("visibility", row.visibility)} · quadro ${row.frameIndex}`;
      const show = document.createElement("button");
      show.textContent = "Ver";
      show.onclick = () => seek(begin);
      const remove = document.createElement("button");
      remove.textContent = "Excluir";
      remove.onclick = () => { rows.splice(index, 1); renderSaved(); status("Anotação excluída."); };
      item.append(show, remove);
      items.push(item);
    });
  }
  const list = $("saved");
  list.replaceChildren(...items);
}

$("manifest").onchange = async ({ target }) => {
  if (!target.files[0]) return;
  try {
    const value = JSON.parse(await target.files[0].text());
    validateManifest(value);
    if (manifest && manifest.sourceSha256 !== value.sourceSha256 && (intervals.length || anatomy.length)) {
      throw new Error("Baixe a revisão atual e abra uma nova aba para outra gravação.");
    }
    clearMedia();
    manifest = value;
    $("subject").replaceChildren(...value.subjects.map(id => new Option(id, id)));
    $("media").disabled = false;
    timeline.max = String(value.frameTimestampsSec.length - 1);
    $("start").max = timeline.max;
    $("end").max = String(value.frameTimestampsSec.length);
    $("media").value = "";
    status(`Selecione ${value.reviewMedia?.name ?? value.sourceName}.`);
  } catch (error) { status(error.message); }
};

$("media").onchange = async ({ target }) => {
  const file = target.files[0];
  if (!file || !manifest) return;
  clearMedia();
  const selected = manifest;
  const media = selected.reviewMedia ?? { name: selected.sourceName, bytes: selected.sourceBytes, sha256: selected.sourceSha256 };
  if (file.name !== media.name || file.size !== media.bytes) {
    status(`Selecione o arquivo ${media.name} indicado no manifesto.`);
    return;
  }
  status("Verificando o arquivo da gravação…");
  const stillSelected = () => selected === manifest && file === target.files[0];
  try {
    const digest = await mediaSha256(file);
    if (!stillSelected()) return;
    if (digest !== media.sha256) {
      status("O conteúdo do vídeo não corresponde ao manifesto.");
      return;
    }
    mediaUrl = URL.createObjectURL(file);
    video.src = mediaUrl;
  } catch {
    if (stillSelected()) status("O navegador não conseguiu verificar o vídeo local.");
  }
};

video.onloadedmetadata = () => {
  if (!mediaUrl || video.currentSrc !== mediaUrl) return;
  const dimensionsMatch = manifest.reviewMedia
    ? video.videoWidth > 0 && Math.abs(video.videoHeight - video.videoWidth * manifest.height / manifest.width) <= 2
    : video.videoWidth === manifest.width && video.videoHeight === manifest.height;
  if (!dimensionsMatch || video.duration + .1 < manifest.endSec) {
    status("A resolução ou duração não corresponde ao manifesto.");
    return;
  }
  $("review").disabled = false;
  seek(0);
  renderSaved();
  status("Vídeo pronto para revisão.");
};
video.onerror = () => { if (mediaUrl) status("O navegador não conseguiu ler o vídeo original."); };
video.onplay = () => { cancelPoint(); $("play").textContent = "Pausar"; };
video.onpause = () => { $("play").textContent = "Reproduzir"; };
video.ontimeupdate = () => {
  if (!video.requestVideoFrameCallback && manifest) { displayed = frameAt(video.currentTime); updatePosition(); }
};
trackDisplayedFrame();

$("play").onclick = () => { if (video.paused) video.play().catch(error => status(error.message)); else video.pause(); };
$("rate").onchange = ({ target }) => { video.playbackRate = Number(target.value); };
timeline.oninput = () => seek(Number(timeline.value));
$("prev").onclick = () => seek(displayed - 1);
$("next").onclick = () => seek(displayed + 1);
$("subject").onchange = () => { cancelPoint(); $("start").value = ""; $("end").value = ""; renderSaved(); };
$("mark-start").onclick = () => { $("start").value = displayed; };
$("mark-end").onclick = () => { $("end").value = displayed; };
$("end-recording").onclick = () => { $("end").value = manifest.frameTimestampsSec.length; };
$("save-interval").onclick = () => {
  const startFrame = $("start").valueAsNumber;
  const endFrame = $("end").valueAsNumber;
  const row = { subjectId: subject(), state: $("state").value, startFrame, endFrame, startSec: boundary(startFrame), endSec: boundary(endFrame) };
  try {
    validateInterval(row, intervals);
    intervals.push(row);
    intervals.sort((a, b) => a.startFrame - b.startFrame);
    $("start").value = endFrame < manifest.frameTimestampsSec.length ? endFrame : "";
    $("end").value = "";
    renderSaved();
    status("Intervalo salvo.");
  } catch (error) { status(error.message); }
};

function storePoint(row) {
  try {
    validatePoint(row);
    const previous = anatomy.findIndex(existing => samePoint(existing, row));
    if (previous < 0) anatomy.push(row);
    else anatomy[previous] = row;
    renderSaved();
    status("Anotação anatômica salva.");
  } catch (error) { status(error.message); }
}

$("save-point").onclick = () => {
  video.pause();
  const row = { subjectId: subject(), frameIndex: displayed, timestampSec: boundary(displayed), landmark: $("point").value,
    visibility: $("visibility").value, x: null, y: null };
  cancelPoint();
  if (row.visibility !== "visible") storePoint(row);
  else if (video.seeking) status("Aguarde o quadro carregar.");
  else {
    pendingPoint = row;
    video.classList.add("pick");
    status("Clique no ponto visível no vídeo.");
  }
};
$("visibility").onchange = () => {
  cancelPoint();
  $("save-point").textContent = $("visibility").value === "visible" ? "Selecionar ponto no vídeo" : "Salvar visibilidade";
};
$("point").onchange = cancelPoint;
video.onclick = event => {
  if (!pendingPoint) return;
  const rectangle = video.getBoundingClientRect();
  const scale = Math.min(rectangle.width / video.videoWidth, rectangle.height / video.videoHeight);
  const shownWidth = video.videoWidth * scale;
  const shownHeight = video.videoHeight * scale;
  const x = (event.clientX - rectangle.left - (rectangle.width - shownWidth) / 2) / shownWidth * manifest.width;
  const y = (event.clientY - rectangle.top - (rectangle.height - shownHeight) / 2) / shownHeight * manifest.height;
  if (x < 0 || x >= manifest.width || y < 0 || y >= manifest.height) return;
  storePoint({ ...pendingPoint, x, y });
  cancelPoint();
};

$("export").onclick = () => {
  const reviewer = $("reviewer").value.trim();
  if (!reviewer || !intervals.length && !anatomy.length) { status("Informe o ID do anotador e salve pelo menos uma anotação."); return; }
  const data = { schema: "fst-blind-review-1", sourceSha256: manifest.sourceSha256, reviewer, intervals, anatomy };
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  anchor.download = `fst-${manifest.sourceSha256.slice(0, 12)}-${reviewer.replace(/[^a-z0-9_-]/gi, "_")}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 3000);
};

$("resume").onchange = async ({ target }) => {
  if (!target.files[0]) return;
  try {
    if (intervals.length || anatomy.length) throw new Error("Baixe a revisão atual e reabra o arquivo de anotação em outra aba.");
    const value = JSON.parse(await target.files[0].text());
    if (value.schema !== "fst-blind-review-1" || value.sourceSha256 !== manifest.sourceSha256
        || typeof value.reviewer !== "string" || !value.reviewer.trim() || !Array.isArray(value.intervals) || !Array.isArray(value.anatomy)) {
      throw new Error("As anotações não correspondem a esta gravação.");
    }
    value.intervals.forEach((row, index) => validateInterval(row, value.intervals.slice(0, index)));
    value.anatomy.forEach((row, index) => {
      validatePoint(row);
      if (value.anatomy.slice(0, index).some(other => samePoint(row, other))) throw new Error("O arquivo tem pontos duplicados.");
    });
    intervals = value.intervals;
    anatomy = value.anatomy;
    $("reviewer").value = value.reviewer;
    renderSaved();
    status("Anotações carregadas.");
  } catch (error) { status(error.message); }
  target.value = "";
};

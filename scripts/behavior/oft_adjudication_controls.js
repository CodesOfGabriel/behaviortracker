const $ = id => document.getElementById(id);
const data = JSON.parse($("dataset").textContent);
const cases = data.cases;
const marks = $("marks");
const pointLabels = {
  nose: "Focinho",
  head_midpoint: "Centro da cabeça",
  neck: "Nuca",
  mid_back: "Meio do dorso",
  tail_base: "Base da cauda",
};
const definitions = {
  nose: "Marque a extremidade anterior do focinho.",
  head_midpoint: "Marque o centro projetado entre a linha dos olhos e a base das orelhas.",
  neck: "Marque a região média dorsal entre a cabeça e o tronco.",
  mid_back: data.labelDefinition,
  tail_base: "Marque o ponto de inserção da cauda no tronco.",
};
const stateLabels = {visible: "Visível", occluded: "Ocluso", not_visible: "Fora de vista", uncertain: "Incerto"};
const reasons = {
  localization_over_20px: "Os pontos dos observadores ficaram mais de 20 px distantes.",
  visibility_disagreement: "Os observadores registraram estados de visibilidade diferentes.",
  missing_primary: "O ponto ainda precisa de um estado de visibilidade.",
};
const colors = {primary: "#58d9ec", second: "#ffc169", manual: "#b4f3b0"};
const storageKey = "oft-adjudicacao:" + data.datasetId;
const caseByKey = new Map(cases.map(item => [item.key, item]));
const empty = () => ({schemaVersion: 1, datasetId: data.datasetId, reviewerId: "", position: 0, decisions: {}});
const samePoint = (a, b) => a && b && a.visibility === b.visibility && a.xPx === b.xPx && a.yPx === b.yPx;
const selectName = $("case");
let state = empty();
let selected = "";
let pendingImage = 0;
let ready = false;

function checked(candidate) {
  if (candidate?.schemaVersion !== 1 || candidate.datasetId !== data.datasetId ||
      typeof candidate.reviewerId !== "string" || !cases[candidate.position] ||
      !Number.isInteger(candidate.position) || !candidate.decisions || typeof candidate.decisions !== "object") {
    throw new Error("A exportação pertence a outra revisão.");
  }
  const restored = empty();
  restored.reviewerId = candidate.reviewerId.slice(0, 120);
  restored.position = candidate.position;
  for (const [key, points] of Object.entries(candidate.decisions)) {
    const item = caseByKey.get(key);
    if (!item || !points || typeof points !== "object") throw new Error("Quadro fora da fila.");
    restored.decisions[key] = {};
    for (const [name, point] of Object.entries(points)) {
      if (!Object.hasOwn(item.points, name) || !Object.hasOwn(stateLabels, point?.visibility) ||
          !["manual", "primary", "second"].includes(point.choice)) throw new Error("Decisão inválida.");
      if (point.visibility === "visible" ? !(Number.isFinite(point.xPx) && Number.isFinite(point.yPx) &&
          point.xPx >= 0 && point.xPx < item.width && point.yPx >= 0 && point.yPx < item.height) :
          point.xPx !== null || point.yPx !== null) throw new Error("Coordenada inválida.");
      if (point.choice !== "manual" && !samePoint(point, item.points[name][point.choice])) {
        throw new Error("Uma marca original foi alterada.");
      }
      restored.decisions[key][name] = {choice: point.choice, visibility: point.visibility, xPx: point.xPx, yPx: point.yPx};
    }
  }
  return restored;
}

function persist(message = "Decisões salvas neste navegador.") {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
    $("status").textContent = message;
  } catch {
    $("status").textContent = "Use Baixar decisões para guardar o progresso.";
  }
}

try {
  const saved = localStorage.getItem(storageKey);
  if (saved) state = checked(JSON.parse(saved));
} catch {
  $("status").textContent = "Restaure o arquivo de decisões para continuar.";
}

function entries(item) { return state.decisions[item.key] ?? {}; }
function isPending(item) { return Object.keys(item.points).some(name => !entries(item)[name]); }
function circle(point, color, radius, filled) {
  if (point?.visibility !== "visible") return;
  const mark = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  for (const [name, value] of Object.entries({cx: point.xPx, cy: point.yPx, r: radius, fill: filled ? color : "none",
    stroke: filled ? "#101715" : color, "stroke-width": "2", "vector-effect": "non-scaling-stroke"})) {
    mark.setAttribute(name, value);
  }
  marks.append(mark);
}

function renderDecision() {
  const item = cases[state.position];
  const notes = item.points[selected];
  const decision = entries(item)[selected];
  $("current").textContent = pointLabels[selected];
  $("reason").textContent = reasons[notes.reason];
  $("definition").textContent = definitions[selected];
  if (decision) {
    const who = decision.choice === "manual" ? "Adjudicação" : data.observerIds[decision.choice];
    $("decision").textContent = `${who} · ${stateLabels[decision.visibility]}`;
  } else {
    $("decision").textContent = "Sem decisão";
  }
  $("clear").disabled = !decision;
  $("save").disabled = !state.reviewerId.trim();
  $("previous").disabled = state.position === 0;
  $("next").disabled = state.position === cases.length-1;
  $("pending").disabled = !cases.some(isPending);
  $("landmarks").replaceChildren(...Object.keys(item.points).map(name => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = pointLabels[name] + (entries(item)[name] ? " · decidido" : "");
    button.setAttribute("aria-pressed", String(selected === name));
    button.addEventListener("click", () => { selected = name; renderDecision(); });
    return button;
  }));
  $("sources").replaceChildren(...["primary","second"].map(origin => {
    const button = document.createElement("button");
    const point = notes[origin];
    button.type = "button";
    button.textContent = point ? `Usar ${data.observerIds[origin]} · ${stateLabels[point.visibility]}` :
      `${data.observerIds[origin]} · sem marca`;
    button.style.borderColor = colors[origin];
    button.disabled = !ready || !point;
    button.addEventListener("click", () => record({...point, choice: origin}));
    return button;
  }));
  $("custom").querySelectorAll("button").forEach(button => { button.disabled = !ready; });
  const done = cases.filter(item => !isPending(item)).length;
  const points = Object.values(state.decisions).reduce((n, row) => n+Object.keys(row).length, 0);
  const total = cases.reduce((n, row) => n+Object.keys(row.points).length, 0);
  $("progress").textContent = `${done} de ${cases.length} quadros · ${points} de ${total} decisões`;
  marks.replaceChildren();
  const radius = Math.max(4,item.width/250);
  if (ready && $("show-observers").checked) {
    circle(notes.primary,colors.primary,radius,false);
    circle(notes.second,colors.second,radius*1.5,false);
  }
  if (ready) circle(decision,colors.manual,radius*.7,true);
}

function record(point) {
  const item = cases[state.position];
  const next = {...entries(item)};
  if (point) next[selected] = point;
  else delete next[selected];
  if (Object.keys(next).length) state.decisions[item.key] = next;
  else delete state.decisions[item.key];
  persist();
  renderDecision();
}

async function show(position) {
  state.position = position;
  const item = cases[position];
  selected = Object.keys(item.points).find(name => !entries(item)[name]) ?? Object.keys(item.points)[0];
  const request = ++pendingImage;
  ready = false;
  selectName.value = position;
  $("reviewer").value = state.reviewerId;
  $("stage").style.aspectRatio = `${item.width} / ${item.height}`;
  marks.setAttribute("viewBox", `0 0 ${item.width} ${item.height}`);
  renderDecision();
  const photo = $("photo");
  photo.src = "data:image/jpeg;base64," + $("image-"+position).textContent.trim();
  try {
    await photo.decode();
    if (request !== pendingImage) return;
    if (photo.naturalWidth !== item.width || photo.naturalHeight !== item.height) throw new Error("Dimensões divergentes.");
    ready = true;
    renderDecision();
  } catch {
    if (request === pendingImage) $("status").textContent = "Não foi possível abrir o quadro.";
  }
}

function go(position) {
  if (!cases[position]) return;
  void show(position);
  persist();
}

for (const [i,item] of cases.entries()) selectName.add(new Option(`${item.filename} · quadro ${item.frameIndex}`,i));
selectName.addEventListener("change",()=>go(Number(selectName.value)));
$("previous").addEventListener("click",()=>go(state.position-1));
$("next").addEventListener("click",()=>go(state.position+1));
$("pending").addEventListener("click",()=>{
  const index = cases.findIndex((item,i)=>i>state.position && isPending(item));
  go(index<0 ? cases.findIndex(isPending) : index);
});
$("zoom").addEventListener("change",event=>{ $("stage").style.width = event.target.value + "%"; });
$("show-observers").addEventListener("change",renderDecision);
$("clear").addEventListener("click",()=>record(null));
$("reviewer").addEventListener("input",event=>{ state.reviewerId = event.target.value; persist(); renderDecision(); });
$("custom").addEventListener("click",event=>{
  if (ready && Object.hasOwn(stateLabels,event.target.dataset.state)) {
    record({choice:"manual",visibility:event.target.dataset.state,xPx:null,yPx:null});
  }
});
marks.addEventListener("click", event=>{
  const transform = marks.getScreenCTM();
  if (!ready || !transform) return;
  const source = new DOMPoint(event.clientX,event.clientY).matrixTransform(transform.inverse());
  const item = cases[state.position];
  const xPx = Math.floor(source.x), yPx = Math.floor(source.y);
  if (xPx>=0 && yPx>=0 && xPx<item.width && yPx<item.height) record({choice:"manual",visibility:"visible",xPx,yPx});
});
$("save").addEventListener("click",()=>{
  if (!state.reviewerId.trim()) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(state,null,2)],{type:"application/json"}));
  link.download = "OFT-adjudicacao-decisoes.json";
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),10000);
});
$("restore-button").addEventListener("click",()=>$("restore").click());
$("restore").addEventListener("change",async event=>{
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  try {
    const restored = checked(JSON.parse(await file.text()));
    if (Object.values(state.decisions).some(row=>Object.keys(row).length) && !confirm("Restaurar e substituir as decisões abertas?")) return;
    state = restored;
    persist("Decisões restauradas.");
    await show(state.position);
  } catch (error) {
    $("status").textContent = error.message;
  }
});
void show(state.position);

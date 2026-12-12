let boxMode = false;
let boxDrag = null;
let ignoreDragClick = false;

function setBoxMode(active) {
  boxMode = active;
  boxDrag = null;
  marks.classList.toggle("box-mode", active);
}

function boxCorners(points) {
  const [first, last] = boxPointNames.map(name => points[name]);
  if (first?.visibility === "visible" && last?.visibility === "visible" &&
      first.xPx < last.xPx && first.yPx < last.yPx) {
    return [first, last];
  }
  return null;
}

function boxReviewed(points) {
  const [first, last] = boxPointNames.map(name => points[name]);
  return Boolean(boxCorners(points) || first && last &&
    (first.visibility !== "visible" || last.visibility !== "visible"));
}

function paintBox(points) {
  const saved = boxCorners(points);
  const pending = boxDrag?.moved ? [boxDrag.start, boxDrag.end] : null;
  const corners = pending ?? saved;
  marks.setAttribute("aria-label", boxMode ? "Arraste na imagem para desenhar a caixa corporal" :
    "Clique na imagem para marcar o ponto anatômico ou arraste para desenhar a caixa corporal");
  $("draw-box").setAttribute("aria-pressed", String(boxMode));
  $("draw-box").disabled = !frameReady;
  $("uncertain-box").disabled = !frameReady;
  $("clear-box").disabled = !frameReady || !boxPointNames.some(name => points[name]);
  $("box-status").textContent = saved ? "Caixa marcada" : boxReviewed(points) ? "Caixa incerta" : "Caixa pendente";
  if (!frameReady || !corners) return;
  const [first, last] = corners;
  const rectangle = document.createElementNS("http://www.w3.org/2000/svg", "rect");
  rectangle.id = "body-box";
  rectangle.setAttribute("x", Math.min(first.xPx, last.xPx));
  rectangle.setAttribute("y", Math.min(first.yPx, last.yPx));
  rectangle.setAttribute("width", Math.abs(first.xPx - last.xPx) + 1);
  rectangle.setAttribute("height", Math.abs(first.yPx - last.yPx) + 1);
  rectangle.setAttribute("fill", "none");
  rectangle.setAttribute("stroke", "#79e2cb");
  rectangle.setAttribute("stroke-width", "2");
  rectangle.setAttribute("vector-effect", "non-scaling-stroke");
  rectangle.setAttribute("pointer-events", "none");
  marks.prepend(rectangle);
}

function boxPosition(event) {
  const transform = marks.getScreenCTM();
  if (!transform) return null;
  const position = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  const {width, height} = ordered[state.position].recording;
  return {
    xPx: Math.max(0, Math.min(width - 1, Math.floor(position.x))),
    yPx: Math.max(0, Math.min(height - 1, Math.floor(position.y))),
  };
}

function saveBox(first, last) {
  const points = {...currentPoints()};
  for (const name of boxPointNames) delete points[name];
  if (first && last) {
    points[boxPointNames[0]] = first;
    points[boxPointNames[1]] = last;
  }
  setBoxMode(false);
  saveFramePoints(points);
}

$("draw-box").addEventListener("click", () => { setBoxMode(!boxMode); renderPoints(); });
$("uncertain-box").addEventListener("click", () => {
  const unknown = {visibility: "uncertain", xPx: null, yPx: null};
  saveBox(unknown, unknown);
});
$("clear-box").addEventListener("click", () => saveBox(null, null));

marks.addEventListener("pointerdown", event => {
  if (!event.isPrimary || event.button !== 0) return;
  ignoreDragClick = false;
  if (!frameReady || (!boxMode && event.pointerType === "touch")) return;
  const start = boxPosition(event);
  if (!start) return;
  boxDrag = {id: event.pointerId, start, end: start, x: event.clientX, y: event.clientY, moved: false};
  marks.setPointerCapture(event.pointerId);
});
marks.addEventListener("pointermove", event => {
  if (boxDrag?.id !== event.pointerId) return;
  const end = boxPosition(event);
  if (!end) return;
  boxDrag.moved ||= Math.hypot(event.clientX - boxDrag.x, event.clientY - boxDrag.y) >= 5;
  boxDrag.end = end;
  if (boxDrag.moved) renderPoints();
});
marks.addEventListener("pointerup", event => {
  if (boxDrag?.id !== event.pointerId) return;
  const {start, x, y, moved} = boxDrag;
  boxDrag = null;
  const end = boxPosition(event);
  ignoreDragClick = moved || Math.hypot(event.clientX - x, event.clientY - y) >= 5;
  if (ignoreDragClick && end && start.xPx !== end.xPx && start.yPx !== end.yPx) {
    saveBox(
      {visibility: "visible", xPx: Math.min(start.xPx, end.xPx), yPx: Math.min(start.yPx, end.yPx)},
      {visibility: "visible", xPx: Math.max(start.xPx, end.xPx), yPx: Math.max(start.yPx, end.yPx)},
    );
  } else {
    renderPoints();
  }
});
for (const eventName of ["pointercancel", "lostpointercapture"]) {
  marks.addEventListener(eventName, event => {
    if (boxDrag?.id !== event.pointerId) return;
    boxDrag = null;
    renderPoints();
  });
}

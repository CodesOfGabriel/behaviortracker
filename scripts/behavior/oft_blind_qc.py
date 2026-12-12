"""Build and score a blinded OFT landmark and body-box review."""

import argparse
import base64
from collections import Counter, defaultdict
from hashlib import sha256 as digest
import json
import math
from pathlib import Path
import random
from statistics import median, quantiles

from consolidate_oft_review import (
    DATA_MARKER, DEVELOPMENT, POINTS, coordinates, read_json, review_html, verify, write_csv,
)
from oft_dataset_registry import sha256, write_json

BOX_POINTS = ("box_upper_left", "box_lower_right")
SCHEMA = "wistar_anatomy_v1_blind_qc"


def clean_jpeg_metadata(jpeg):
    """Remove metadata segments while preserving the original JPEG image scan."""
    if not jpeg.startswith(b"\xff\xd8") or not jpeg.endswith(b"\xff\xd9"):
        raise ValueError("Expected a complete JPEG")
    output = bytearray(jpeg[:2])
    pos = 2
    while pos < len(jpeg):
        if jpeg[pos] != 0xff or pos+4 > len(jpeg):
            raise ValueError("Malformed JPEG header")
        marker = jpeg[pos+1]
        if marker == 0xda:
            return bytes(output) + jpeg[pos:]
        length = int.from_bytes(jpeg[pos+2:pos+4], "big")
        end = pos+2+length
        if length < 2 or end > len(jpeg):
            raise ValueError("Malformed JPEG segment")
        # JFIF and Adobe color interpretation may be relevant to decoding.
        if marker not in (*range(0xe1,0xee),0xef,0xfe):
            output.extend(jpeg[pos:end])
        pos = end
    raise ValueError("JPEG scan is missing")


def selection(plan, first, seed):
    rng = random.Random(seed)
    selected = []
    image_index = 0
    for recording in plan["recordings"]:
        entries, scores = [], {}
        for frame in recording["frames"]:
            index = frame["frameIndex"]
            source_key = f'{recording["videoId"]}:{index}'
            if recording["filename"] in DEVELOPMENT:
                labels = first["annotations"].get(source_key, {}).get("points", {})
                hidden = sum(labels.get(point, {}).get("visibility") != "visible" for point in POINTS)
                head, tail = (labels.get(point, {}) for point in ("head_midpoint", "tail_base"))
                length = math.dist((head["xPx"], head["yPx"]), (tail["xPx"], tail["yPx"])) if (
                    head.get("visibility") == tail.get("visibility") == "visible"
                ) else math.inf
                scores[image_index] = (-hidden, length, rng.random())
                entries.append(dict(**{key: recording[key] for key in (
                    "videoId", "filename", "videoSha256", "width", "height",
                )}, **frame, imageIndex=image_index, originalKey=source_key))
            image_index += 1
        if entries:
            if len(entries) < 40:
                raise ValueError("QC requires 40 frames per development recording")
            representative = rng.sample(entries, 25)
            regular = {row["imageIndex"] for row in representative}
            priority = sorted((row for row in entries if row["imageIndex"] not in regular),
                              key=lambda row: scores[row["imageIndex"]])[:15]
            selected.extend(dict(**row, stratum="random") for row in representative)
            selected.extend(dict(**row, stratum="difficulty_enriched") for row in priority)
    if not selected:
        raise ValueError("Development frames are absent")
    rng.shuffle(selected)
    return selected


def adapt_template(before, after):
    original = before.decode("utf-8")
    text = original.replace("Revisão humana · Campo Aberto", "Revisão cega de Campo Aberto")
    text = text.replace('<label>Vídeo <select id="video"></select></label>', '<label>Quadro cego <select id="video"></select></label>')
    text = text.replace('<label>Quadro <input id="frame"', '<label hidden>Quadro <input id="frame"')
    text = text.replace('<label>Animal deste vídeo <input id="animal"', '<label hidden>Animal deste vídeo <input id="animal"')
    text = text.replace('aside label {', 'aside label[hidden] { display: none; }\n  aside label {')
    text = text.replace('#marks.ready {', '#marks.box-mode.ready { touch-action: none; }\n  #marks.ready {')
    text = text.replace('#next, .point[aria-pressed="true"] {',
                        '#next, .point[aria-pressed="true"], #draw-box[aria-pressed="true"] {')
    text = text.replace('<label>Identificador do anotador', '''
    <h2 style="margin-top: 14px">Caixa corporal</h2>
    <p class="muted">Arraste sobre a imagem para contornar o corpo visível. Exclua a cauda distal e as sombras.</p>
    <div class="row">
      <button type="button" id="draw-box" aria-pressed="false">Desenhar caixa</button>
      <button type="button" id="uncertain-box">Marcar incerta</button>
      <button type="button" id="clear-box">Limpar caixa</button>
    </div>
    <p id="box-status" class="muted" role="status"></p>
    <label>Identificador do anotador''')
    script = after.decode("utf-8")
    marker = 'const info = (framePosition + 1)'
    old_info = next((line for line in script.splitlines() if marker in line), None)
    if text == original or old_info is None:
        raise ValueError("The original review template does not match the QC adapter")
    end = script.index('  $("frame-info").textContent = info;', script.index(old_info))
    script = script[:script.index(old_info)] + '  const info = recording.filename;\n' + script[end:]
    controls = Path(__file__).with_name("oft_blind_box_controls.js").read_text(encoding="utf-8")
    old_commit = """  if (Object.keys(points).length) state.annotations[key] = createAnnotation(entry, points);
  else delete state.annotations[key];
  persist();
  renderPoints();
  updateProgress();
}"""
    hooks = {
        "function freshState() {": f"const boxPointNames = {json.dumps(BOX_POINTS)};\n\nfunction freshState() {{",
        "!landmarks.some(([id]) => id === name)": "!(landmarks.some(([id]) => id === name) || boxPointNames.includes(name))",
        "() => { pointIndex = index; renderPoints(); }": "() => { setBoxMode(false); pointIndex = index; renderPoints(); }",
        "Object.keys(annotation.points).length === landmarks.length":
            "landmarks.every(([name]) => annotation.points[name]) && boxReviewed(annotation.points)",
        "String(index === pointIndex)": "String(!boxMode && index === pointIndex)",
        '$("help").textContent = landmarks[pointIndex][2];':
            '$("help").textContent = boxMode ? "Arraste de um lado ao outro do corpo para desenhar a caixa." : landmarks[pointIndex][2];',
        '$("clear").disabled = !points[landmarks[pointIndex][0]];':
            '$("clear").disabled = boxMode || !points[landmarks[pointIndex][0]];',
        "{ button.disabled = !frameReady; }": "{ button.disabled = !frameReady || boxMode; }",
        "  marks.replaceChildren();\n  if (!frameReady) return;":
            "  marks.replaceChildren();\n  paintBox(points);\n  if (!frameReady) return;",
        "function storePoint(point) {\n  const entry = ordered[state.position];\n  const key = entryKey(entry);":
            "function storePoint(point) {",
        old_commit: """  if (point && landmarks.every(([name]) => points[name]) && !boxReviewed(points)) setBoxMode(true);
  saveFramePoints(points);
}

function saveFramePoints(points) {
  const entry = ordered[state.position];
  const key = entryKey(entry);
""" + old_commit,
        "  pointIndex = pending >= 0 ? pending : 0;":
            "  pointIndex = pending >= 0 ? pending : 0;\n  setBoxMode(pending === -1 && !boxReviewed(currentPoints()));",
        'marks.addEventListener("click", event => {\n  if (!frameReady) return;':
            'marks.addEventListener("click", event => {\n  if (!frameReady || boxMode || ignoreDragClick) return;',
        "\nvoid renderFrame();\n</script>": "\n" + controls + "\nvoid renderFrame();\n</script>",
    }
    for source, replacement in hooks.items():
        if script.count(source) != 1:
            raise ValueError(f"Unexpected QC template hook: {source[:70]}")
        script = script.replace(source, replacement)
    script = script.replace(" quadros anotados · ", " quadros completos · ").replace(' + " vídeos"', ' + " imagens"')
    script = script.replace("Revisao-Campo-Aberto-progresso.json", "OFT-revisao-cega.json")
    return text.encode(), script.encode()


def build(root, html, observer_file, key_file, seed):
    manifest = verify(root)
    if manifest["originalHtmlSha256"] != sha256(html):
        raise ValueError("Original HTML differs from the intake manifest")
    if observer_file.exists() or key_file.exists() or observer_file.resolve() == key_file.resolve():
        raise FileExistsError("Choose new, distinct reviewer and custodian paths")
    first = read_json(root/"annotations/original_review.json")
    picks = selection(read_json(root/"metadata/annotation-plan.json"), first, seed)
    _, before, after, images = review_html(html, [row["imageIndex"] for row in picks])
    before, after = adapt_template(before, after)
    recordings = []
    for ordinal, row in enumerate(picks, 1):
        item_id = f"QC-{ordinal:03d}"
        printable = dict(videoId=item_id, filename=item_id, videoSha256="", width=row["width"],
                         height=row["height"], frames=[{"frameIndex": 0, "timestampSec": 0}])
        row["blindId"] = item_id
        source = base64.b64decode(images[row["imageIndex"]], validate=True)
        jpeg = clean_jpeg_metadata(source)
        row["sourceJpegSha256"] = digest(source).hexdigest()
        row["jpegSha256"] = digest(jpeg).hexdigest()
        images[row["imageIndex"]] = base64.b64encode(jpeg)
        recordings.append(printable)
    identity = digest(json.dumps([SCHEMA, [(r["blindId"], r["jpegSha256"]) for r in picks]]).encode()).hexdigest()
    payload = json.dumps(dict(datasetId=identity, anatomySchema=SCHEMA, recordings=recordings), separators=(",", ":"))
    observer_file.parent.mkdir(exist_ok=True, parents=True)
    key_file.parent.mkdir(exist_ok=True, parents=True)
    with observer_file.open("xb") as stream:
        stream.write(before + DATA_MARKER + payload.encode() + b"</script>\n")
        for i, row in enumerate(picks):
            stream.write(f'<script id="image-{i}" type="application/octet-stream">'.encode())
            stream.write(images[row["imageIndex"]] + b"</script>\n")
        stream.write(after)
    write_json(key_file, dict(datasetId=identity, observerPackageSha256=sha256(observer_file), seed=seed, frames=picks))
    print(f"Packaged {len(picks)} frames. Keep the custodian key separate.")


def agreement(root, key_path, observer_path, output, observer_confirmation=None):
    verify(root)
    key, second, first = map(read_json, (key_path, observer_path, root/"annotations/original_review.json"))
    if (second.get("schemaVersion") != 1 or second.get("datasetId") != key["datasetId"]
            or second.get("anatomySchema") != SCHEMA):
        raise ValueError("The review export does not match the blinded package")
    export_hash = sha256(observer_path)
    observer = second["annotatorId"].strip()
    confirmation_hash = None
    provenance = "distinct_annotator_ids"
    if observer_confirmation:
        confirmation = read_json(observer_confirmation)
        if confirmation.get("observerExportSha256") != export_hash or not confirmation.get("source", "").strip():
            raise ValueError("Observer confirmation does not match this review export")
        observer = confirmation["observerId"].strip()
        confirmation_hash = sha256(observer_confirmation)
        provenance = "distinct_observer_confirmed"
    if not observer or observer.casefold() == first["annotatorId"].strip().casefold():
        raise ValueError("Use the blinded package export from a distinct observer")
    exact = {f'{row["blindId"]}:0': row for row in key["frames"]}
    if set(second["annotations"]) - set(exact):
        raise ValueError("The second observer export contains unplanned frames")
    rows, boxes, counters, distances = [], [], defaultdict(Counter), defaultdict(list)
    fully_reviewed = 0
    for blind_key, source in exact.items():
        original = first["annotations"].get(source["originalKey"], {}).get("points", {})
        entry = second["annotations"].get(blind_key)
        observed = entry["points"] if entry else {}
        if entry and ((entry["videoId"], entry["frameIndex"], entry["timestampSec"]) != (source["blindId"], 0, 0)
                      or not set(observed) <= set((*POINTS, *BOX_POINTS))):
            raise ValueError("Invalid second-observer annotation identity")
        fully_reviewed += set(POINTS) <= set(observed)
        for name, point in observed.items():
            coordinates(point, source["width"], source["height"])
        ident = dict(video_id=source["videoId"], frame_index=source["frameIndex"], timestamp_sec=source["timestampSec"],
                     video_sha256=source["videoSha256"], stratum=source["stratum"])
        for name in POINTS:
            a, b = original.get(name, {}), observed.get(name, {})
            states = a.get("visibility", "missing"), b.get("visibility", "missing")
            error = (math.dist((a["xPx"], a["yPx"]), (b["xPx"], b["yPx"])) if states == ("visible", "visible") else None)
            for group in (("pooled", name), (source["filename"], name), (source["stratum"], name)):
                counters[group][states] += 1
                if error is not None:
                    distances[group].append(error)
            rows.append(dict(**ident, landmark=name, first_visibility=states[0], second_visibility=states[1],
                             distance_px=error))
        ul, lr = (observed.get(name, {}) for name in BOX_POINTS)
        if ul.get("visibility") == lr.get("visibility") == "visible":
            x, y = ul["xPx"], ul["yPx"]
            w, h = lr["xPx"]-x+1, lr["yPx"]-y+1
            if min(w, h) <= 1:
                raise ValueError(f"Misordered or degenerate box corners for {source['blindId']}")
            boxes.append(dict(**ident, x=x, y=y, width=w, height=h))
    groups = []
    for (group, point), table in counters.items():
        values = distances[group, point]
        paired = sum(count for states, count in table.items() if "missing" not in states)
        groups.append(dict(group=group, landmark=point, paired_visibility_rows=paired,
                           disagreements=sum(n for (a,b), n in table.items() if a != b and "missing" not in (a,b)),
                           both_visible=len(values), median_px=median(values) if values else None,
                           p95_px=quantiles(values, n=100, method="inclusive")[94] if len(values)>1 else next(iter(values), None),
                           visibility_counts=[dict(first=a, second=b, count=n) for (a,b), n in sorted(table.items())]))
    output.mkdir(parents=True, exist_ok=False)
    write_csv(output/"observer_pairs.csv", tuple(rows[0]), rows)
    write_csv(output/"verified_boxes.csv", (*ident, "x", "y", "width", "height"), boxes)
    write_json(output/"agreement.json", dict(firstSha256=sha256(root/"annotations/original_review.json"),
        secondSha256=export_hash, custodianKeySha256=sha256(key_path), observerConfirmationSha256=confirmation_hash,
        observerStatus=provenance, observerId=observer, exportObserverId=second["annotatorId"],
        sampleFrames=len(exact), secondObserverLabeledFrames=len(second["annotations"]),
        independentBoxes=len(boxes),
        secondObserverCompleteLandmarkFrames=fully_reviewed, aggregation=groups))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    make = commands.add_parser("build")
    for name in ("root", "html", "observer-file", "key-file"):
        make.add_argument(f"--{name}", type=Path, required=True)
    make.add_argument("--seed", type=int, default=34221)
    score = commands.add_parser("score")
    for name in ("root", "key-path", "observer-path", "output"):
        score.add_argument(f"--{name}", type=Path, required=True)
    score.add_argument("--observer-confirmation", type=Path,
                       help="Hash-bound laboratory confirmation when the export names the wrong observer")
    args = vars(cli.parse_args())
    command = args.pop("command")
    (build if command == "build" else agreement)(**args)


if __name__ == "__main__":
    main()

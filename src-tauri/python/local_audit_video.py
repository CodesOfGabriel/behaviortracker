"""Render saved local observations over the exact video used for tracking."""
from itertools import groupby
from collections import deque
import json
import math
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time


OBSERVED = "B4DE51"  # ASS colors are BGR.
UNCERTAIN = "64C5FF"
PREDICTED = "F19DD5"
MISSING = "A0A0A0"
REGION = "E7A66B"
AXIS = "FFE76B"
VISUALIZATION_VERSION = "local-audit-14"
WISTAR_VISUALIZATION_VERSION = "local-audit-15"
RESNET_D_VISUALIZATION_VERSION = "local-audit-19"


def head_triangle(head, tail, radius):
    length = math.hypot(head["x"]-tail["x"], head["y"]-tail["y"])
    if not math.isfinite(length) or length < 1e-6:
        return []
    x, y = (head["x"]-tail["x"])/length, (head["y"]-tail["y"])/length
    return [(head["x"]+x*radius, head["y"]+y*radius),
            (head["x"]-x*radius*.7-y*radius*.7, head["y"]-y*radius*.7+x*radius*.7),
            (head["x"]-x*radius*.7+y*radius*.7, head["y"]-y*radius*.7-x*radius*.7)]


def head_tail_markers(sample):
    layers = sample.get("oftLayers") or {}
    estimate = layers.get("visualization")
    if estimate is None:
        estimate = layers.get("orientation")
    if estimate and estimate.get("state", "estimated") == "estimated":
        head, tail = estimate.get("head"), estimate.get("tailBase")
        if head and tail:
            return head, tail
    return None


def anatomical_marker_size(sample, head, tail, scale=(1, 1)):
    """Return output-pixel radii and stroke from the torso's apparent area."""
    box = sample.get("bbox") or ((sample.get("oftLayers") or {}).get("visualization") or {}).get("box")
    length = math.hypot((head["x"]-tail["x"])*scale[0], (head["y"]-tail["y"])*scale[1])
    if box and box["width"] > 0 and box["height"] > 0:
        area_scale = math.sqrt(box["width"]*box["height"]*scale[0]*scale[1])
    else:
        area_scale = length*.6
    # A detector box can include the long tail; the torso axis caps its influence.
    size = max(2.4, min(area_scale*.068, max(2.4, length*.095)))
    return size, max(1.8, size*.70), max(.7, min(1.5, size*.14))


def anatomical_outline(points, estimated):
    if not estimated:
        return [points]
    if len(points) > 5:
        return [[points[i], points[i+1]] for i in range(0, len(points)-1, 2)]
    return [[a, (a[0]+.65*(b[0]-a[0]), a[1]+.65*(b[1]-a[1]))] for a, b in zip(points, points[1:])]


def marker_colors(image, point, scale, radius, *, head):
    """Choose a color and contrasting outline, both in ASS BGR notation."""
    bright = False
    if image is not None:
        height, width = image.shape[:2]
        x = min(width-1, max(0, round(point["x"]*scale[0])))
        y = min(height-1, max(0, round(point["y"]*scale[1])))
        radius = max(2, round(radius*max(scale)))
        b, g, r = image[max(0,y-radius):y+radius+1,max(0,x-radius):x+radius+1].mean(axis=(0,1))
        bright = .114*b + .587*g + .299*r >= 128
    if bright:
        return ("543707" if head else "631451"), "FFFFFF"
    return ("FFFF40" if head else "FF90FF"), "111111"


def accepted_body(row, is_fst=False):
    if is_fst:
        return row.get("presence") == "IN_TANK"
    if row.get("status") in {"missing", "jump"} or row.get("reason") in {"camera_shift", "occluded",
            "researcher_intervention", "researcher_intervention_pending", "animal_removed"}:
        return False
    if row.get("source") in {"predicted", "recovered"}:
        return False
    if row.get("trackingAccepted") is False:
        return False
    quality = row.get("localQuality") or {}
    if quality and quality.get("tracking") != "observed":
        return False
    return row.get("trackingAccepted") is True or row.get("status") == "valid"


def visible_silhouette(row, is_fst=False):
    if not row.get("bbox") or not row.get("contour"):
        return False
    if is_fst:
        return row.get("presence") == "IN_TANK"
    return row.get("status") not in {"missing", "out_of_arena"} and row.get("source") != "predicted"


def silhouette_axis(contour, direction_hint=None):
    """Body-core direction only; an ambiguous mask never inherits an old axis."""
    from body_axis import measure
    points = measure(contour)["points"]
    return [(p["x"], p["y"]) for p in points] or None


class DisplacementChart:
    """Série causal em px/s do centro da caixa; lacunas nunca viram zeros."""
    def __init__(self, is_fst=False):
        self.is_fst = is_fst
        self.previous = {}
        self.history = deque()
        self.pairs = 0

    def update(self, index, timestamp, items):
        values = {}
        for _, _, box, row in items:
            subject = row.get("animalId", "body")
            value = None
            old = self.previous.pop(subject, None)
            if box and accepted_body(row, self.is_fst):
                center = (box["x"]+box["width"]/2, box["y"]+box["height"]/2)
                if all(math.isfinite(v) for v in center):
                    dt = timestamp-old[1] if old else 0
                    if old and old[0] == index-1 and 0 < dt <= .5:
                        value = math.dist(center, old[2])/dt
                        self.pairs += 1
                    self.previous[subject] = (index, timestamp, center)
            values[subject] = value
        self.history.append((timestamp, values))
        while self.history and self.history[0][0] < timestamp-10:
            self.history.popleft()
        return values

    def drawing(self, timestamp, values, width, height):
        margin = max(6, round(height*.02))
        panel_w = min(width-2*margin, max(100, round(width*.29)))
        panel_h = min(height-2*margin, max(76, round(height*.23)))
        left, top = width-margin-panel_w, margin
        font = max(8, round(height*.019))
        scale = (1, 1)
        parts = [filled_rectangle(left, top, panel_w, panel_h, "17140F", "25")]
        def text(x, y, value, color="FFFFFF", size=font):
            size = max(6., min(size, (panel_w-12)/max(1., len(value)*.55)))
            parts.append(rf"{{\an7\pos({x},{y})\p0\fs{size:.1f}\1a&H00&\1c&H{color}&\bord0}}{value}")
        text(left+6, top+4, "DESLOCAMENTO - IMAGEM")
        current = "  ".join((f"C{i+1}: " if self.is_fst else "")+
                            (f"{v:.1f}" if v is not None else "--") for i, v in enumerate(values.values()))
        text(left+6, top+font+7, current+" px/s", OBSERVED)
        x0, x1 = left+18, left+panel_w-8
        y0, y1 = top+font*2+13, top+panel_h-font-9
        parts.append(outline([(x0, y0), (x0, y1)], MISSING, .7, scale))
        parts.append(outline([(x0, y1), (x1, y1)], MISSING, .7, scale))
        cap = max(2., max((v for _, series in self.history for v in series.values() if v is not None), default=0))
        text(left+3, y0, f"{cap:.0f}", MISSING, max(6, font-2))
        text(left+5, y1-font, "0", MISSING, max(6, font-2))
        any_pairs = False
        for subject_index, subject in enumerate(values):
            color = OBSERVED if subject_index == 0 else PREDICTED
            segment = []
            def flush():
                if len(segment) >= 2:
                    commands = " ".join(f"m {a[0]} {a[1]} l {b[0]} {b[1]}"
                                        for a, b in zip(segment, segment[1:]))
                    parts.append(rf"{{\an7\pos(0,0)\p1\bord{max(1, height*.002)}\1a&HFF&\3c&H{color}&}}"
                                 +commands+r"{\p0}")
            for time_sec, series in self.history:
                value = series.get(subject)
                if value is None:
                    flush(); segment = []
                    continue
                any_pairs = True
                point = (round(x0+(time_sec-timestamp+10)/10*(x1-x0)), round(y1-value/cap*(y1-y0)))
                # Um ponto por coluna, preservando a interrupção em cada lacuna.
                if segment and segment[-1][0] == point[0]:
                    segment[-1] = point
                else:
                    segment.append(point)
            flush()
        if not any_pairs:
            text(x0+3, y0+max(0, (y1-y0-font)//2), "Sem pares observados", MISSING, max(6, font-1))
        text(x0, y1+3, "-10 s", MISSING, max(6, font-1))
        text(x1-font*3, y1+3, "agora", MISSING, max(6, font-1))
        return parts


class RenderCancelled(Exception):
    pass


def ass_time(centiseconds):
    seconds, fraction = divmod(centiseconds, 100)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}:{minutes:02d}:{seconds:02d}.{fraction:02d}"


def event(start, end, text, layer=0):
    return f"Dialogue: {layer},{ass_time(start)},{ass_time(end)},Audit,,0,0,0,,{text}\n"


def video_point(point, motion):
    if not motion:
        return point
    a, b, c, d, e, f = motion
    x, y = point
    return a*x+b*y+c, d*x+e*y+f


def outline(points, color, stroke, scale, motion=None):
    points = (video_point(point, motion) for point in points)
    coordinates = " l ".join(f"{round(x * scale[0])} {round(y * scale[1])}" for x, y in points)
    return (rf"{{\an7\pos(0,0)\p1\bord{stroke}\1a&HFF&\3c&H{color}&}}"
            rf"m {coordinates}{{\p0}}")


def rectangle(box, color, stroke, scale, motion=None):
    left, top = box["x"], box["y"]
    right, bottom = left + box["width"], top + box["height"]
    return outline([(left, top), (right, top), (right, bottom), (left, bottom)], color, stroke, scale, motion)


def filled_rectangle(x, y, width, height, color, alpha="00"):
    return (rf"{{\an7\pos(0,0)\p1\bord0\1c&H{color}&\1a&H{alpha}&}}"
            rf"m {round(x)} {round(y)} l {round(x+width)} {round(y)} "
            rf"{round(x+width)} {round(y+height)} {round(x)} {round(y+height)}{{\p0}}")


def observations(root, is_fst):
    if is_fst:
        result = json.loads((root / "result.json").read_text(encoding="utf-8"))
        animals = {tank["animalId"]: index for index, tank in enumerate(result["tanks"], 1)}
        for index, rows in groupby(result["frames"], key=lambda row: row["frame"]):
            rows = list(rows)
            if {row["animalId"] for row in rows} != animals.keys() or len(rows) != len(animals):
                raise ValueError("Registros de presença incompletos para o vídeo de auditoria")
            rows.sort(key=lambda row: animals[row["animalId"]])
            items = []
            for row in rows:
                label, color = {"IN_TANK": ("Presente", OBSERVED), "UNCERTAIN": ("Incerto", UNCERTAIN),
                                "NOT_IN_TANK": ("Ausente", MISSING)}[row["presence"]]
                box = row.get("bbox") if row["presence"] != "NOT_IN_TANK" else None
                items.append((f"Cilindro {animals[row['animalId']]}: {label}", color, box, row))
            yield index, rows[0]["timestampSec"], items
        return
    with (root / "samples.jsonl").open(encoding="utf-8") as samples:
        for line in samples:
            row = json.loads(line)
            if row.get("reason") == "researcher_intervention":
                label, color = "Tracking encerrado (intervenção do pesquisador)", MISSING
            elif row.get("reason") == "researcher_intervention_pending":
                label, color = "Tracking suspenso (possível intervenção)", UNCERTAIN
            elif row["status"] == "missing":
                label, color = "Sem detecção", MISSING
            elif row["source"] == "predicted":
                label, color = "Previsto", PREDICTED
            elif row.get("reason") == "camera_shift":
                label, color = "Incerto (movimento da câmera)", UNCERTAIN
            elif row["status"] != "valid":
                label, color = "Incerto", UNCERTAIN
            elif row["source"] == "manual":
                label, color = "Caixa manual", OBSERVED
            else:
                label, color = "Observado", OBSERVED
            box = row.get("bbox") if row["status"] != "missing" else None
            yield row["frameIndex"], row["timestampSec"], [(label, color, box, row)]


def wistar_drawings(pose, stroke, scale, height, motion=None, preview=None):
    colors={"nose":"64D1FF","head_midpoint":"EFD865","neck":"8EE48C","tail_base":"F7A4E7"}
    names={"nose":"focinho","head_midpoint":"cabeça","neck":"nuca","tail_base":"cauda"}
    colors["mid_back"]="FFABC3"
    names["mid_back"]="dorso"
    learned = pose.get("cropSource") == "learned_landmark_region_v1"
    skeleton=pose.get("skeleton")
    if skeleton:
        path=[(p["x"],p["y"]) for p in skeleton["points"]]
        estimated=skeleton["state"]=="estimated"
        color="5FD8FF" if estimated else "BDB3AB" if skeleton["state"]=="geometry" else "EDF4E7"
        for section in anatomical_outline(path,estimated):
            yield outline(section,color,stroke,scale,motion)
    for part,state in pose["landmarks"].items():
        marker = preview.get(part) if preview is not None else None
        p = (marker or {}).get("point") if preview is not None else state["point"]
        marker_motion = None if preview is not None else motion
        if p and (marker is not None or state["state"]!="unknown"):
            radius=max(3,2*stroke)/max(scale)
            loop=[(p["x"]+radius*math.cos(i*math.tau/16),p["y"]+radius*math.sin(i*math.tau/16)) for i in range(17)]
            yield outline(loop,colors[part],stroke,scale,marker_motion)
            if (marker or state)["state"]=="observed":
                x, y = video_point((p["x"], p["y"]), marker_motion)
                yield filled_rectangle(x*scale[0]-stroke,y*scale[1]-stroke,2*stroke,2*stroke,colors[part])
    angle=pose["orientation"]
    labels={"observed":"Duas âncoras aceitas","estimated":"Orientação estimada","unoriented":"Eixo sem direção","unknown":"Orientação desconhecida"}
    orientation_label = labels[angle["state"]]
    if angle["state"] == "estimated" and angle["angleDeg"] is not None:
        orientation_label += f" ({angle['angleDeg']:.1f}°)"
    states={"observed":"aceito","estimated":"estimado","unknown":"desconhecido"}
    signed=[]
    for part, value in pose["landmarks"].items():
        score="" if value["score"] is None else f" ({value['score']:.2f})"
        signed.append(f"{names[part]} {states[value['state']]}{score}")
    if learned:
        model_name = "ResNet-50 D com localizador aprendido (experimental)"
    elif pose.get("cropSource") == "observed_body_fallback":
        model_name = "ResNet-50 D com caixa corporal observada (experimental)"
    else:
        model_name = "ResNet-50 D (experimental)" if pose.get("modelId") == "oft_resnet50_d" else "Wistar Lab V1"
    yield rf"{{\an1\pos(8,{height - 8})}}{model_name} · {orientation_label}\N"+" · ".join(signed)


def resnet_body_overlay(sample, pose):
    """Render the observed silhouette independently of neural landmark availability."""
    box = sample.get("bbox")
    quality = sample.get("localQuality") or {}
    if (not box or sample.get("source") != "segmented" or not accepted_body(sample)
            or quality.get("identity") == "unverified" or quality.get("geometry", "floor") not in {"floor", "boundary"}):
        return None, None
    x, y, w, h = (box[key] for key in ("x", "y", "width", "height"))
    for name in ("head_midpoint", "mid_back", "tail_base"):
        landmark = pose["landmarks"].get(name, {})
        point = landmark.get("point")
        if (quality.get("geometry") != "boundary" and landmark.get("state") == "observed" and point
                and not (x <= point["x"] <= x+w and y <= point["y"] <= y+h)):
            return None, None
    contour = sample.get("contour") or []
    if len(contour) >= 3 and all(math.isfinite(p["x"]) and math.isfinite(p["y"]) for p in contour):
        return [(p["x"], p["y"]) for p in contour], None
    return None, box


def write_annotations(path, root, config, width, height, cancelled, behavior_predictions=None):
    from body_axis import BodyAxisFilter
    scale = width / config["width"], height / config["height"]
    font = max(12, round(height * .032))
    stroke = max(1, round(height * .003))
    is_fst = config.get("protocol") == "forced_swim"
    is_open_field = config.get("protocol", "open_field") == "open_field"
    polygon = config.get("walkablePolygonPx") or (config.get("arena") or {}).get("cornersPx", [])
    floor_points = [(p["x"], p["y"]) for p in polygon]
    status_file = root/"status.json"
    registered = not is_fst and status_file.is_file() and bool(json.loads(status_file.read_text(encoding="utf-8")).get("cameraRegistration"))
    resnet_d = config.get("anatomyMode") == "oft_resnet50_d"
    wistar_lab = resnet_d or config.get("anatomyMode") == "wistar_lab_v1"
    if config.get("protocol") == "radial_arm_maze" and not (root / "wistar-lab.jsonl").is_file():
        wistar_lab = False
    anatomy={}
    preview = {}
    if wistar_lab:
        with (root/"wistar-lab.jsonl").open(encoding="utf-8") as sidecar:
            anatomy={p["frameIndex"]:p for p in map(json.loads,sidecar)}
        if config.get("orientationRecovery") == "conservative_v2":
            with (root/"wistar-orientation-recovery.jsonl").open(encoding="utf-8") as sidecar:
                for recovery in map(json.loads, sidecar):
                    pose = anatomy[recovery["frameIndex"]]
                    if pose["timestampSec"] != recovery["timestampSec"]:
                        raise ValueError("Relógio divergente na recuperação de orientação.")
                    for key in ("orientation", "skeleton"):
                        if key in recovery:
                            pose[key] = recovery[key]
                    if "landmarks" in recovery:
                        pose["landmarks"] = {key: dict(value, state="estimated") if value.get("point") else value
                                             for key, value in recovery["landmarks"].items()}
        if resnet_d:
            from resnet_preview import prepare_preview
            with (root/"samples.jsonl").open(encoding="utf-8") as samples:
                keys = ("frameIndex", "timestampSec", "source", "status", "reason", "trackingAccepted", "localQuality", "arenaToVideo")
                preview = prepare_preview(({key: sample.get(key) for key in keys} for sample in map(json.loads, samples)), anatomy)
    chart = DisplacementChart(is_fst)
    skeleton_frames = 0
    uncertain_skeletons = 0
    inferred_skeletons = 0
    marker_frames = 0
    axis_filters, axis_reasons = {}, {}
    background = None
    background_scale = (1, 1)
    reference = root/"background-reference.png"
    if is_open_field and reference.is_file():
        import cv2
        background = cv2.imread(str(reference), cv2.IMREAD_COLOR)
        if background is not None:
            background_scale = (background.shape[1]/config["width"], background.shape[0]/config["height"])
    predictions = []
    layer_predictions = {}
    layer_file = root/"rearing_predictions.jsonl"
    if layer_file.is_file() and config.get("protocol") == "open_field":
        layer_predictions = {row["frameIndex"]:row for row in map(json.loads, layer_file.read_text(encoding="utf-8").splitlines())}
    prediction_cursor = 0
    if behavior_predictions and config.get("protocol") == "open_field":
        with Path(behavior_predictions).open(encoding="utf-8") as source:
            predictions = [json.loads(line) for line in source]
    with path.open("w", encoding="utf-8") as out:
        out.write(f"""[Script Info]
ScriptType: v4.00+
PlayResX: {width}
PlayResY: {height}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Audit,Arial,{font},&H00FFFFFF,&H00FFFFFF,&H00121714,&H00000000,0,0,0,0,100,100,0,0,1,2,0,7,8,8,8,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
""")
        previous = None

        def write_frame(row, end):
            nonlocal skeleton_frames, uncertain_skeletons, inferred_skeletons, prediction_cursor, marker_frames
            start, index, timestamp, items = row
            while prediction_cursor < len(predictions) and predictions[prediction_cursor]["endSec"] <= timestamp:
                prediction_cursor += 1
            prediction = predictions[prediction_cursor] if prediction_cursor < len(predictions) else None
            prediction = prediction if prediction and prediction["timestampSec"] <= timestamp < prediction["endSec"] else None
            if predictions:
                classification = prediction["classification"] if prediction else "UNKNOWN"
                behavior_color = "E094C0" if classification.startswith("REARING_") else MISSING if classification == "UNKNOWN" else OBSERVED
                if classification.startswith("REARING_"):
                    items = [(label, behavior_color, box, sample) for label, _, box, sample in items]
            labels = r"\N".join(rf"{{\1c&H{color}&}}{label}" for label, color, _, _ in items)
            resnet_shapes = {}
            if resnet_d:
                pose = anatomy.get(index)
                if pose is None or pose["timestampSec"] != timestamp:
                    raise ValueError("Série anatômica incompatível com o relógio do vídeo de auditoria")
                resnet_shapes = {i: resnet_body_overlay(sample, pose) for i, (_, _, _, sample) in enumerate(items)}
                if config.get("showBodyContour", True) and not any(contour for contour, _ in resnet_shapes.values()):
                    reason = "Máscara rejeitada" if any(sample.get("contour") for _, _, _, sample in items) else "Máscara não produzida"
                    labels += rf"\N{{\1c&H{UNCERTAIN}&}}Contorno corporal indisponível · {reason}"
            if predictions:
                label = {"NON_REARING": "NAO REARING", "REARING_SUPPORTED": "REARING | COM APOIO",
                         "REARING_UNSUPPORTED": "REARING | SEM APOIO", "REARING_UNSPECIFIED": "REARING | APOIO INDETERMINADO",
                         "UNKNOWN": "COMPORTAMENTO INCERTO"}[classification]
                score = prediction.get("pRearing") if prediction else None
                if score is not None and classification.startswith("REARING_"):
                    label += f" | {'confianca' if prediction.get('scoreKind') == 'probability' else 'model score'} {score*100:.0f}%"
                labels += rf"\N{{\1c&H{behavior_color}&}}{label}"
            if not is_open_field or wistar_lab:
                out.write(event(start, end, rf"AUDITORIA LOCAL  |  Frame {index + 1}  |  {timestamp:.3f} s\N{labels}", 2))
            for i, (_, color, box, sample) in enumerate(items):
                motion = sample.get("arenaToVideo")
                if registered and floor_points and sample.get("reason") != "camera_shift":
                    out.write(event(start, end, outline(floor_points, REGION, stroke, scale, motion)))
                if wistar_lab:
                    pose=anatomy.get(index)
                    if pose is None or pose["timestampSec"]!=timestamp:
                        raise ValueError("Série anatômica incompatível com o relógio do vídeo de auditoria")
                    if resnet_d:
                        contour, body_box = resnet_shapes[i]
                        body_color = UNCERTAIN if sample.get("status") != "valid" or (sample.get("localQuality") or {}).get("geometry") == "boundary" else OBSERVED
                        if contour and config.get("showBodyContour", True):
                            out.write(event(start, end, outline(contour, body_color, stroke+1, scale, motion), 1))
                        elif body_box:
                            out.write(event(start, end, rectangle(body_box, body_color, stroke, scale, motion), 1))
                    elif box:
                        out.write(event(start,end,rectangle(box,color,stroke,scale,motion),1))
                        if not pose.get("skeleton"):
                            x, y = video_point((box["x"]+box["width"]/2, box["y"]+box["height"]/2), motion)
                            out.write(event(start,end,filled_rectangle(x*scale[0]-stroke,y*scale[1]-stroke,2*stroke,2*stroke,color),1))
                    for drawing in wistar_drawings(pose,stroke,scale,height,motion,preview.get(index, {}) if resnet_d else None):
                        out.write(event(start,end,drawing,2))
                    skeleton_frames+=pose.get("skeleton") is not None
                    inferred_skeletons+=bool(pose.get("skeleton") and pose["skeleton"]["state"]=="estimated")
                    continue
                visual=(sample.get("oftLayers") or {}).get("visualization") if is_open_field else None
                if visual:
                    box = (visual.get("box") or box) if visual.get("state") not in {"stopped", "suspended"} else None
                if box:
                    out.write(event(start, end, rectangle(box, color, stroke, scale, motion), 1))
                subject = sample.get("animalId", "body")
                observation = axis_filters.setdefault(subject, BodyAxisFilter()).update({**sample, "frameIndex":index, "timestampSec":timestamp})
                axis_reasons[observation["reason"]] = axis_reasons.get(observation["reason"], 0)+1
                path = [(p["x"],p["y"]) for p in observation["points"]]
                if visual:path=[(p["x"],p["y"]) for p in visual["points"]]
                if path:
                    uncertain = not accepted_body(sample, is_fst) or bool(visual and visual.get("source")!="observed_geometry")
                    axis_color = UNCERTAIN if uncertain else AXIS
                    uncertain_skeletons += int(uncertain)
                    skeleton_frames += 1
                    inferred_skeletons += bool(visual and visual.get("source")!="observed_geometry")
                    for a, b in zip(path, path[1:]):
                        out.write(event(start, end, outline([a, b], axis_color, stroke, scale, motion), 1))
                    for x, y in (video_point(point, motion) for point in path):
                        radius = max(2, round(height*.003))
                        out.write(event(start, end, filled_rectangle(x*scale[0]-radius, y*scale[1]-radius,
                                                                    radius*2, radius*2, axis_color), 1))
                    if not is_open_field:
                        out.write(event(start, end, rf"{{\an1\pos(8,{height-8})\fs{max(10, round(font*.7))}}}"+
                                        ("Silhueta incerta | " if uncertain else "")+
                                        "Eixo da silhueta estimado - sem identidade anatômica", 2))
                markers = head_tail_markers(sample)
                if markers and sample.get("reason") not in ("researcher_intervention", "researcher_intervention_pending"):
                    head, tail = markers
                    head_pixels, tail_radius, marker_stroke = anatomical_marker_size(sample, head, tail, scale)
                    head_radius = head_pixels/max(scale)
                    triangle = head_triangle(head,tail,head_radius)
                    circle = [(tail["x"]+tail_radius*math.cos(i*math.tau/16)/scale[0],
                               tail["y"]+tail_radius*math.sin(i*math.tau/16)/scale[1]) for i in range(17)]
                    if triangle:
                        marker_frames += 1
                        estimated = bool(((visual or {}).get("temporal") or {}).get("occlusionBridge"))
                        for points, point, radius, is_head in (([*triangle,triangle[0]],head,head_radius,True),
                                                                  (circle,tail,tail_radius/max(scale),False)):
                            color, border = marker_colors(background, point, background_scale, radius, head=is_head)
                            for segment in anatomical_outline(points, estimated):
                                out.write(event(start,end,outline(segment,border,marker_stroke+1,scale,motion),2))
                                out.write(event(start,end,outline(segment,color,marker_stroke,scale,motion),2))
                candidate = layer_predictions.get(index)
                if not is_open_field and candidate and candidate.get("classification", "").startswith("REARING_"):
                    out.write(event(start,end,rf"{{\an1\pos(8,{height-35})\fs{max(11,font*.7):.1f}}}REARING - proposta para revisao",2))
            values = chart.update(index, timestamp, items)
            for drawing in chart.drawing(timestamp, values, width, height):
                out.write(event(start, end, drawing, 3))

        for expected, (index, timestamp, items) in enumerate(observations(root, is_fst)):
            if cancelled():
                raise RenderCancelled()
            if index != expected or not math.isfinite(timestamp) or (previous is None and timestamp != 0) or (
                previous and timestamp - previous[2] < .002
            ):
                raise ValueError("Frames ou timestamps inconsistentes para renderizar a auditoria")
            # Change overlays between video frames, away from rounding at their exact PTS.
            # The filter stretches PTS 10×, giving ASS ticks of 1 ms of source time.
            start = round((timestamp + previous[2]) * 500) if previous else 0
            if previous:
                write_frame(previous, start)
            previous = start, index, timestamp, items
        if previous is None:
            raise ValueError("A execução não contém observações para renderizar")
        last_end = math.ceil(previous[2] * 1000) + 100
        write_frame(previous, last_end)
        if is_fst:
            for tank in config["tanks"]:
                out.write(event(0, last_end, rectangle(tank["roiPx"], REGION, stroke, scale)))
        elif floor_points and not registered:
            out.write(event(0, last_end, outline(floor_points, REGION, stroke, scale)))
    return {"version": RESNET_D_VISUALIZATION_VERSION if resnet_d else WISTAR_VISUALIZATION_VERSION if wistar_lab else VISUALIZATION_VERSION,
            "skeletonMethod": "wistar-lab-anatomy-1" if wistar_lab else "body-axis-2", "axisQualityReasons":axis_reasons,
            "anatomicalPose": wistar_lab, "skeletonFrames": skeleton_frames,
            "inferredSkeletonFrames":inferred_skeletons,
            "textOverlay": not is_open_field, "headMarker": "none" if wistar_lab else "hollow_triangle", "headTailMarkerFrames": marker_frames,
            "uncertainSkeletonObservations": uncertain_skeletons, "skeletonVisibility": "body_core_and_temporal_outlier_gate",
            "displacementChart": {"visible":True,"position": "top_right", "units": "px/s", "reference": "box_center",
                                  "coordinateSpace": "arena_reference_image" if registered else "source_image",
                                  "windowSec": 10, "maxPairGapSec": .5,
                                  "validPairs": chart.pairs, "scientificMetric": False}}


def render(request, root, destination, cancelled):
    config, video = request["config"], request["video"]
    if not Path(video).is_file():
        raise ValueError("O vídeo usado na análise saiu do cache. Analise novamente com o arquivo original.")
    preparation = config.get("videoPreparation")
    width, height = ((preparation["uploadWidth"], preparation["uploadHeight"])
                     if preparation else (config["width"], config["height"]))
    orientation = [] if config.get("autorotate", False) or preparation and preparation["status"] != "optimized" else ["-noautorotate"]
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="audit-", dir=root) as work:
        work = Path(work)
        visualization = write_annotations(work / "annotations.ass", root, config, width, height, cancelled, request.get("behaviorPredictions"))
        with TemporaryDirectory(prefix="audit-", dir=destination.parent) as staging:
            partial = Path(staging) / "video.mp4"
            filters = ("settb=1/1000000,setpts=(PTS-STARTPTS)*10,ass=annotations.ass,"
                       "setpts=PTS/10,pad=ceil(iw/2)*2:ceil(ih/2)*2")
            with (work / "ffmpeg.log").open("w+b") as log:
                with subprocess.Popen([
                    request["ffmpeg"], "-nostdin", "-v", "error", *orientation, "-i", video,
                    "-map", "0:v:0", "-vf", filters, "-an", "-c:v", "libx264", "-preset", "veryfast",
                    # Avoid an MP4 edit list clipping the final VFR frame.
                    # Disabling B frames also keeps the original zero PTS origin.
                    "-crf", "20", "-bf", "0", "-use_editlist", "0", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", "-enc_time_base", "1:1000000",
                    "-movflags", "+faststart", str(partial),
                ], cwd=work, stdout=subprocess.DEVNULL, stderr=log) as child:
                    try:
                        while child.poll() is None:
                            if cancelled():
                                raise RenderCancelled()
                            time.sleep(.15)
                    finally:
                        if child.poll() is None:
                            child.kill()
                if child.returncode != 0:
                    log.seek(0)
                    details = log.read(1200).decode("utf-8", errors="replace").strip()
                    raise ValueError(f"O FFmpeg não conseguiu renderizar o vídeo de auditoria. {details}".strip())
            if cancelled():
                raise RenderCancelled()
            if not partial.is_file() or partial.stat().st_size == 0:
                raise ValueError("O FFmpeg não gerou o vídeo de auditoria")
            os.replace(partial, destination)
            metadata = Path(request.get("overlayMetadataRoot", root))/"video_overlay.json"
            temporary = metadata.with_suffix(".tmp")
            temporary.write_text(json.dumps(visualization, ensure_ascii=False, allow_nan=False), encoding="utf-8")
            os.replace(temporary, metadata)
            return visualization


def finalize(request, root, report, parent, write_json):
    destination = request.get("auditVideo")
    if not destination or report["state"] != "succeeded":
        return
    status = root / "status.json"
    write_json(status, {**report, "state": "running", "phase": "rendering"})
    render_started=time.perf_counter()
    try:
        report["videoVisualization"] = render(request, root, Path(destination), lambda: (root / "cancel").exists() or os.getppid() != parent)
    except RenderCancelled:
        report["state"] = "cancelled"
    except (OSError, ValueError, KeyError, TypeError) as error:
        report["videoError"] = str(error)[:1500]
    report["phase"] = "complete"
    if report.get("wistarLab"):
        report["wistarLab"]["stageSeconds"]["rendering"]=time.perf_counter()-render_started


if __name__ == "__main__":
    request_path, destination, ffmpeg = map(Path, sys.argv[1:])
    try:
        request = json.loads(request_path.read_text(encoding="utf-8"))
        request["ffmpeg"] = str(ffmpeg)
        parent = os.getppid()
        render(request, request_path.parent, destination, lambda: os.getppid() != parent)
    except (OSError, ValueError, KeyError, TypeError, RenderCancelled) as error:
        print(str(error) or "Renderização interrompida", file=sys.stderr)
        raise SystemExit(1)

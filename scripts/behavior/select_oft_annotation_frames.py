"""Create repeatable Open Field annotation rounds on frozen training recordings."""

import argparse
from bisect import bisect_left, insort
from collections import Counter
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory

from build_oft_pose_dataset import ANATOMY_SCHEMA
from compare_oft_anatomy import PTS_TOLERANCE_SECONDS
from oft_dataset_registry import CATALOG_VERSION, annotation_frame, load_frozen_splits, sha256, write_json
from oft_pose_cohort import Recording, load_tracking_samples, original_crop, read_json
from wistar_lab import GATE


ROUND_VERSION = "oft-training-review-1"
SIGNALS = ("orientation_disagreement", "low_anatomy_score", "curved_body",
           "ambiguous_orientation", "arena_boundary", "temporal_coverage")


def vector(head, tail):
    if not head or not tail:
        return None
    dx, dy = head["x"]-tail["x"], head["y"]-tail["y"]
    length = math.hypot(dx, dy)
    return (dx/length, dy/length) if math.isfinite(length) and length > 0 else None


def frame_signals(row, wistar):
    signals = {}
    layers = row.get("oftLayers") or {}
    direction = layers.get("orientation") or {}
    if wistar and wistar.get("anatomicalSearchBox"):
        landmarks = wistar["landmarks"]
        head, tail = (landmarks.get(key) or {} for key in ("head_midpoint", "tail_base"))
        scores = [point["score"] for point in (head, tail) if point.get("score") is not None
                  and math.isfinite(point["score"]) and 0 <= point["score"] <= 1]
        if scores and min(scores) < GATE:
            signals["low_anatomy_score"] = 1-min(scores)
        neural = vector(head.get("point"), tail.get("point"))
        silhouette = vector(direction.get("head"), direction.get("tailBase"))
        if neural and silhouette and direction.get("source") == "tail_silhouette":
            cosine = sum(a*b for a, b in zip(neural, silhouette))
            if cosine <= -.5:
                signals["orientation_disagreement"] = -cosine
    axis = row.get("bodyAxis") or {}
    if axis.get("reason") == "concave_body":
        signals["curved_body"] = 1.
    if direction.get("state") == "ambiguous" or direction.get("source") == "temporal_estimate":
        signals["ambiguous_orientation"] = 1.
    if (row.get("localQuality") or {}).get("geometry") in {"boundary", "wall_projection"}:
        signals["arena_boundary"] = 1.
    return signals


def distance_to_selection(time, reserved):
    offset = bisect_left(reserved, time)
    previous = time-reserved[offset-1] if offset else math.inf
    following = reserved[offset]-time if offset < len(reserved) else math.inf
    return min(previous, following)


def select_frames(times, samples, anatomy, dimensions, reserved_frames, count, min_gap):
    reserved = {frame["frameIndex"] for frame in reserved_frames}
    clock = sorted(times[index] for index in reserved)
    candidates = {index: frame_signals(row, anatomy.get(index))
                  for index, row in samples.items() if index not in reserved and original_crop(row, dimensions) is not None}
    selected = []
    while candidates and len(selected) < count:
        distances = {index: distance_to_selection(times[index], clock) for index in candidates}
        candidates = {index: value for index, value in candidates.items() if distances[index] >= min_gap}
        previous_count = len(selected)
        for signal in SIGNALS:
            if signal == "temporal_coverage" and len(selected) > previous_count:
                # Cover the available difficulty signals before spending budget on time alone.
                break
            eligible = (index for index, values in candidates.items() if signal in values or signal == "temporal_coverage")
            index = max(eligible, default=None, key=lambda i: (candidates[i].get(signal, 0), distances[i], -i))
            if index is None:
                continue
            selected.append(dict(**annotation_frame(times, index), category=signal,
                                 signals=list(candidates.pop(index))))
            insort(clock, times[index])
            for near in list(candidates):
                distances[near] = min(distances[near], abs(times[near]-times[index]))
                if distances[near] < min_gap:
                    del candidates[near]
            if len(selected) >= count:
                break
    return selected


def read_anatomy(directory, samples):
    report = read_json(directory/"status.json").get("wistarLab") or {}
    artifact = directory/"wistar-lab.jsonl"
    if not report or not artifact.is_file():
        return {}, None
    digest = sha256(artifact)
    rows = {}
    with artifact.open(encoding="utf-8") as stream:
        for line in stream:
            row = json.loads(line)
            index = row["frameIndex"]
            tracking = samples.get(index)
            if (not tracking or index in rows or row.get("modelSha256") != report["modelSha256"]
                    or row.get("trackingBox") != tracking.get("bbox")
                    or not math.isfinite(row["timestampSec"])
                    or abs(row["timestampSec"]-tracking["timestampSec"]) > PTS_TOLERANCE_SECONDS):
                raise ValueError(f"Anatomia não corresponde ao rastreamento no quadro {index}")
            rows[index] = row
    if sha256(artifact) != digest or len(rows) != report["frames"]:
        raise ValueError("A anotação automática de anatomia está incompleta ou foi alterada")
    return rows, digest


def checked_plans(catalog_path, splits_path, previous):
    catalog = read_json(catalog_path)
    raw = read_json(splits_path)
    if catalog.get("schemaVersion") != CATALOG_VERSION or raw["catalogSha256"] != sha256(catalog_path):
        raise ValueError("Catálogo difere da partição congelada")
    frozen = load_frozen_splits(splits_path, raw["recordings"])
    original_path = splits_path.with_name("annotation-plan.json")
    if sha256(original_path) != frozen["annotationPlanSha256"]:
        raise ValueError("Plano original difere da versão congelada")
    original = read_json(original_path)
    sources = {item["videoId"]: item for item in catalog["recordings"]}
    identities = {item["video_id"]: item for item in frozen["recordings"]}
    if len(sources) != len(catalog["recordings"]) or set(sources) != set(identities) or any(
        sources[video]["videoSha256"] != item["sha256"] for video, item in identities.items()
    ):
        raise ValueError("Gravações e partições congeladas não coincidem")
    original_rows = {item["videoId"]: item for item in original["recordings"]}
    if set(original_rows) != set(sources) or any(
        row["partition"] != frozen["videos"][video] or row["animalId"] != identities[video]["animal_id"]
        or row["videoSha256"] != identities[video]["sha256"] for video, row in original_rows.items()
    ):
        raise ValueError("Plano original diverge da identidade congelada")
    plan = read_json(previous) if previous else original
    plan_rows = {item["videoId"]: item for item in plan["recordings"]}
    if (plan.get("anatomySchema") != ANATOMY_SCHEMA or plan.get("schemaVersion") != 1
            or len(plan_rows) != len(plan["recordings"]) or set(plan_rows) != set(original_rows)):
        raise ValueError("Plano anterior incompatível")
    for video_id, item in plan_rows.items():
        base = original_rows[video_id]
        if item["partition"] != "train" or base["partition"] != "train":
            if item != base:
                raise ValueError("Uma rodada alterou a validação ou o teste congelado")
            continue
        if any(item.get(key) != value for key, value in base.items() if key != "frames"):
            raise ValueError("Uma rodada alterou a identidade de treino congelada")
        retained = {frame["frameIndex"]: frame for frame in item["frames"]}
        times = sources[video_id]["timestampsSec"]
        if (len(retained) != len(item["frames"])
                or any(retained.get(frame["frameIndex"]) != frame for frame in base["frames"])
                or any(not 0 <= index < len(times) or annotation_frame(times, index) != frame
                       for index, frame in retained.items())):
            raise ValueError("Quadros do plano anterior foram alterados")
    return sources, frozen, plan


def run(catalog_path, splits_path, tracking, output, count, min_gap, previous=None):
    if count < 1 or not math.isfinite(min_gap) or min_gap <= 0:
        raise ValueError("Número de quadros e intervalo mínimo precisam ser positivos")
    if output.exists():
        raise FileExistsError(output)
    sources, frozen, plan = checked_plans(catalog_path, splits_path, previous)
    requested = {}
    for item in tracking:
        video_id, separator, directory = item.partition("=")
        if not separator or not directory or video_id in requested:
            raise ValueError("Use --tracking-run VIDEO_ID=DIRETORIO uma vez por gravação")
        if frozen["videos"].get(video_id) != "train":
            raise ValueError(f"A seleção por rastreamento exige partição train: {video_id}")
        requested[video_id] = Path(directory)

    reports = []
    for item in plan["recordings"]:
        video_id = item["videoId"]
        directory = requested.get(video_id)
        if directory is None:
            continue
        source = sources[video_id]
        times = source["timestampsSec"]
        recording = Recording(dict(videoId=video_id, videoSha256=source["videoSha256"],
            imageWidth=source["width"], imageHeight=source["height"], displayRotationDeg=source["displayRotationDeg"]),
            [annotation_frame(times, index) for index in range(len(times))])
        samples, provenance = load_tracking_samples(recording, directory)
        anatomy, anatomy_digest = read_anatomy(directory, samples)
        chosen = select_frames(times, samples, anatomy, recording.dimensions, item["frames"], count, min_gap)
        item["frames"].extend(annotation_frame(times, row["frameIndex"]) for row in chosen)
        item["frames"].sort(key=lambda row: row["frameIndex"])
        reports.append(dict(**provenance, anatomySha256=anatomy_digest, requested=count, selected=len(chosen),
                            counts=dict(Counter(row["category"] for row in chosen)), decisions=chosen))
    if not any(item["selected"] for item in reports):
        raise ValueError("Nenhum quadro adicional elegível nas gravações informadas")
    plan["selectionVersion"] = ROUND_VERSION
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="oft-annotation-", dir=output.parent) as temporary:
        destination = Path(temporary)/"round"
        destination.mkdir()
        plan_path = destination/"annotation-plan.json"
        write_json(plan_path, plan)
        write_json(destination/"selection-audit.json", dict(schemaVersion=1, policy=ROUND_VERSION, minGapSec=min_gap,
                   catalogSha256=sha256(catalog_path), splitsSha256=sha256(splits_path), originalPlanSha256=frozen["annotationPlanSha256"],
                   previousPlanSha256=sha256(previous) if previous else None, annotationPlanSha256=sha256(plan_path), recordings=reports))
        destination.rename(output)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for option in ("catalog", "splits", "output", "previous"):
        cli.add_argument(f"--{option}", type=Path, required=option != "previous")
    cli.add_argument("--tracking-run", metavar="VIDEO_ID=DIRECTORY", action="append", required=True)
    cli.add_argument("--extra-frames", type=int, default=10)
    cli.add_argument("--min-gap", type=float, default=.75)
    args = cli.parse_args()
    if not 1 <= args.extra_frames or not math.isfinite(args.min_gap) or args.min_gap <= 0:
        cli.error("Informe um número positivo de quadros e um intervalo mínimo maior que zero")
    run(args.catalog, args.splits, args.tracking_run, args.output, args.extra_frames, args.min_gap, args.previous)


if __name__ == "__main__":
    main()

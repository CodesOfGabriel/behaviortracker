"""Inventory Open Field recordings and freeze reviewed, leakage-safe partitions."""

import argparse
from bisect import bisect_left
import csv
import hashlib
import json
import math
from pathlib import Path
import random
import subprocess


CATALOG_VERSION = "oft-video-catalog-1"
SELECTION_VERSION = "oft-temporal-strata-1"
VIDEO_SUFFIXES = {".mp4", ".mov", ".mkv", ".avi", ".m4v", ".webm"}
PARTITIONS = ("train", "validation", "test")
REVIEW_FIELDS = ("video_id", "filename", "sha256", "animal_id", "session_id", "condition", "origin_group", "prior_use", "evidence")


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(4 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def write_json(path, payload):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(payload, stream, ensure_ascii=False, indent=2, allow_nan=False)
        stream.write("\n")


def read_csv(path):
    with Path(path).open(newline="", encoding="utf-8-sig") as stream:
        return list(csv.DictReader(stream))


def inspect_video(path, ffprobe):
    before = path.stat()
    info = json.loads(subprocess.check_output([
        ffprobe, "-v", "error", "-threads", "2", "-select_streams", "v:0", "-show_frames", "-show_streams", "-show_format",
        "-show_entries", "stream=width,height,codec_name,avg_frame_rate:stream_side_data=rotation:frame=best_effort_timestamp_time:"
        "format_tags=creation_time,com.apple.quicktime.make,com.apple.quicktime.model,com.apple.quicktime.software",
        "-of", "json", str(path),
    ], text=True, encoding="utf-8"))
    digest = sha256(path)
    after = path.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise ValueError(f"O vídeo mudou durante a leitura: {path.name}")
    stream = info["streams"][0]
    times = [float(frame["best_effort_timestamp_time"]) for frame in info.get("frames", [])]
    if not times or any(not math.isfinite(t) for t in times) or any(a >= b for a, b in zip(times, times[1:])):
        raise ValueError(f"PTS ausentes ou não crescentes: {path.name}")
    origin = times[0]
    rotation = int(next((side["rotation"] for side in stream.get("side_data_list", []) if "rotation" in side), 0)) % 360
    if rotation not in (0, 90, 180, 270):
        raise ValueError(f"Rotação fora dos múltiplos de 90°: {path.name}")
    width, height = int(stream["width"]), int(stream["height"])
    if rotation in (90, 270):
        width, height = height, width
    return dict(videoId=f"oft-{digest[:16]}", filename=path.name, videoSha256=digest, sizeBytes=after.st_size,
                protocol="open_field", width=width, height=height, displayRotationDeg=rotation,
                codec=stream.get("codec_name"), averageFrameRate=stream.get("avg_frame_rate"),
                cameraMetadata=info.get("format", {}).get("tags", {}), frameCount=len(times), firstSourcePtsSec=origin,
                timingSource="ffprobe_best_effort_pts", timestampsSec=[round(t-origin, 6) for t in times])


def annotation_frame(times, index):
    # Seek inside the presentation interval, while preserving the original PTS.
    duration = times[index+1]-times[index] if index+1 < len(times) else (times[index]-times[index-1] if index else 0.)
    return dict(frameIndex=index, timestampSec=times[index], seekSec=times[index]+duration/2)


def annotation_plan(recordings, count, seed, assignments=None):
    plan = []
    fields = ("videoId", "protocol", "filename", "videoSha256", "width", "height", "frameCount", "timingSource")
    for recording in recordings:
        times = recording["timestampsSec"]
        if len(times) < count:
            raise ValueError(f"Quadros insuficientes: {recording['filename']}")
        rng = random.Random(f"{seed}:{recording['videoSha256']}:{SELECTION_VERSION}")
        # Equal time strata give the full recording a chance of being sampled, even with VFR.
        ranges = [bisect_left(times, times[-1]*i/count) for i in range(count)] + [len(times)]
        if any(a == b for a, b in zip(ranges, ranges[1:])):
            raise ValueError(f"A amostragem solicitada contém intervalos sem quadro: {recording['filename']}")
        indices = [rng.randrange(start, end) for start, end in zip(ranges, ranges[1:])]
        reviewed = assignments.get(recording["videoId"]) if assignments else None
        frames = [annotation_frame(times, i) for i in indices]
        plan.append({**{key: recording[key] for key in fields}, **(reviewed or {"partition": "unassigned"}),
                     "frames": frames, "clips": []})
    return dict(schemaVersion=1, selectionVersion=SELECTION_VERSION, anatomySchema="wistar_anatomy_v1", seed=seed, recordings=plan)


def groups_for(videos):
    """Keep shared animals, sessions and recording variants in one transitive group."""
    groups = []
    keys = ("animal_id", "session_id", "sha256", "origin_group")
    for row in videos:
        identities = {(key, row[key]) for key in keys if row.get(key)}
        joined = [group for group in groups if identities & group[0]]
        members = [row]
        for shared_keys, shared_members in joined:
            identities |= shared_keys
            members.extend(shared_members)
        groups = [group for group in groups if group not in joined]
        groups.append((identities, members))
    return [sorted(members, key=lambda v: v["video_id"]) for _, members in groups]


def assign_splits(videos, seed, *, external_test=False):
    groups = sorted(groups_for(videos), key=lambda group: group[0]["video_id"])
    if len(groups) < (2 if external_test else 3):
        if external_test:
            raise ValueError("Treino e validação exigem pelo menos dois grupos confirmados.")
        raise ValueError("São necessários pelo menos três grupos independentes de animal e sessão.")
    test_count = max(1, round(len(groups)*.2))
    validation_count = max(1, round(len(groups)*.2))
    random.Random(seed).shuffle(groups)
    if external_test:
        return {row["video_id"]: "validation" if i < validation_count else "train"
                for i,group in enumerate(groups) for row in group}
    eligible = [group for group in groups if all(row["prior_use"] == "independent" for row in group)]
    if len(eligible) < test_count:
        raise ValueError(f"O teste precisa de {test_count} grupos com procedência independente confirmada. Disponíveis: {len(eligible)}.")
    test = eligible[:test_count]
    development = [group for group in groups if group not in test]
    partitions = {"train": development[validation_count:], "validation": development[:validation_count], "test": test}
    return {row["video_id"]: split for split, selected in partitions.items() for group in selected for row in group}


def reviewed_rows(catalog, review_csv, *, require_condition=True):
    rows = read_csv(review_csv)
    verified = {row["videoId"]: row for row in catalog["recordings"]}
    by_id = {row.get("video_id"): row for row in rows}
    if set(by_id) != set(verified) or len(by_id) != len(rows):
        raise ValueError("A revisão precisa conter exatamente uma linha por vídeo do catálogo.")
    required = ("animal_id", "session_id", "evidence") + (("condition",) if require_condition else ())
    result = []
    for video_id, original in sorted(verified.items()):
        row = {key: (by_id[video_id].get(key) or "").strip() for key in REVIEW_FIELDS}
        if row["sha256"] != original["videoSha256"] or row["filename"] != original["filename"]:
            raise ValueError(f"Nome ou SHA-256 alterado na revisão: {video_id}")
        missing = [key for key in required if not row[key]]
        if missing:
            raise ValueError(f"Campos de confirmação estão pendentes em {video_id}: {', '.join(missing)}")
        if row["prior_use"] not in {"development", "independent", "unknown"}:
            raise ValueError(f"Informe o histórico de uso como development, independent ou unknown: {video_id}")
        if original.get("knownDevelopmentUse") and row["prior_use"] != "development":
            raise ValueError(f"O catálogo contém evidência de desenvolvimento para {video_id}.")
        result.append(row)
    return result


def write_catalog(output, recordings, count, seed):
    ids = [row["videoId"] for row in recordings]
    if not ids or len(set(ids)) != len(ids):
        raise ValueError("A pasta deve conter gravações com identidades distintas.")
    plan = annotation_plan(recordings, count, seed)
    output.mkdir(parents=True, exist_ok=False)
    write_json(output/"catalog.json", dict(schemaVersion=CATALOG_VERSION, recordings=recordings))
    write_json(output/"annotation-plan.json", plan)
    with (output/"review.csv").open("x", newline="", encoding="utf-8-sig") as stream:
        writer = csv.DictWriter(stream, fieldnames=REVIEW_FIELDS)
        writer.writeheader()
        for row in recordings:
            evidence = row.get("knownDevelopmentUse", [])
            writer.writerow(dict(video_id=row["videoId"], filename=row["filename"], sha256=row["videoSha256"],
                                 prior_use="development" if evidence else "unknown", evidence=" | ".join(evidence)))


def load_frozen_splits(path, videos):
    frozen = json.loads(Path(path).read_text(encoding="utf-8"))
    expected = {row["video_id"]: row for row in frozen["recordings"]}
    assignments = frozen["videos"]
    expected_partitions = {"train","validation"} if frozen.get("evaluationMode") == "external_test_pending" else set(PARTITIONS)
    if frozen.get("schemaVersion") != 1 or set(assignments) != set(expected) or set(assignments.values()) != expected_partitions:
        raise ValueError("Partições congeladas inválidas")
    if any(len({assignments[row["video_id"]] for row in group}) != 1 for group in groups_for(expected.values())):
        raise ValueError("Vazamento de animal, sessão ou gravação nas partições congeladas")
    if any(row["prior_use"] != "independent" and assignments[vid] == "test" for vid, row in expected.items()):
        raise ValueError("Teste contém gravação sem independência confirmada")
    for row in videos:
        stored = expected.get(row["video_id"])
        if not stored or any(row[key] != stored[key] for key in ("sha256", "animal_id", "session_id")):
            raise ValueError(f"Identidade diferente da partição congelada: {row['video_id']}")
    if set(expected) != {row["video_id"] for row in videos}:
        raise ValueError("O conjunto de vídeos difere da partição congelada")
    return frozen


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    inspect = commands.add_parser("inspect")
    inspect.add_argument("folder", type=Path)
    inspect.add_argument("output", type=Path)
    inspect.add_argument("--ffprobe", default="ffprobe")
    inspect.add_argument("--development-evidence", type=Path, help="JSON que associa SHA-256 a listas de evidências de uso")
    freeze = commands.add_parser("freeze")
    freeze.add_argument("catalog", type=Path)
    freeze.add_argument("review_csv", type=Path)
    freeze.add_argument("output", type=Path)
    for command in (inspect, freeze):
        command.add_argument("--frames", type=int, default=50)
        command.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    if args.frames < 1:
        parser.error("--frames deve ser positivo")
    if args.command == "inspect":
        evidence = json.loads(args.development_evidence.read_text(encoding="utf-8")) if args.development_evidence else {}
        recordings = []
        for path in sorted(args.folder.iterdir(), key=lambda item: item.name.casefold()):
            if path.is_file() and path.suffix.lower() in VIDEO_SUFFIXES:
                recording = inspect_video(path, args.ffprobe)
                recording["knownDevelopmentUse"] = evidence.get(recording["videoSha256"], [])
                recordings.append(recording)
                print(f"{path.name}: {recording['frameCount']} quadros", flush=True)
        write_catalog(args.output, recordings, args.frames, args.seed)
    else:
        catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
        if catalog.get("schemaVersion") != CATALOG_VERSION:
            raise ValueError("Versão de catálogo incompatível")
        rows = reviewed_rows(catalog, args.review_csv)
        assignments = assign_splits(rows, args.seed)
        reviewed = {row["video_id"]: {"partition": assignments[row["video_id"]], "animalId": row["animal_id"]} for row in rows}
        plan = annotation_plan(catalog["recordings"], args.frames, args.seed, reviewed)
        args.output.mkdir(parents=True, exist_ok=False)
        write_json(args.output/"annotation-plan.json", plan)
        write_json(args.output/"splits.json", dict(schemaVersion=1, seed=args.seed, recordings=rows, videos=assignments,
                   policy="connected_animal_session_sha256_recording_origin", catalogSha256=sha256(args.catalog),
                   reviewSha256=sha256(args.review_csv), annotationPlanSha256=sha256(args.output/"annotation-plan.json")))


if __name__ == "__main__":
    main()

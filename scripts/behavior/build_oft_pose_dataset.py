"""Export human-reviewed Open Field pose labels and their original video frames."""

import argparse
import csv
import hashlib
import json
import math
from pathlib import Path
import re
import struct
import subprocess
from tempfile import TemporaryDirectory

from oft_dataset_registry import CATALOG_VERSION, load_frozen_splits, sha256, write_json


LANDMARKS = ("nose", "head_midpoint", "neck", "mid_back", "tail_base")
ANATOMY_SCHEMA = "wistar_anatomy_v1"
REFERENCE_COLLECTION = "oft-pose-reference-collection"
VISIBILITY = {"visible": "visible", "occluded": "occluded", "uncertain": "uncertain", "not_visible": "not_in_frame"}
PTS_TOLERANCE_SECONDS = .001
CSV_FIELDS = ("frame_index", "timestamp_sec", "video_sha256", "animal_id", "keypoint", "x_px", "y_px",
              "visibility", "annotator_id", "reviewer_id", "annotation_id", "revision", "status", "annotation_source", "approved")


def approved_labels(document, source, identity, allowed_frames=None):
    recording = document.get("recording", {})
    fields = ("videoId", "videoSha256", "width", "height", "protocol")
    if document.get("schemaVersion") != 1 or document.get("anatomySchema") != ANATOMY_SCHEMA or any(
        recording.get(field) != source[field] for field in fields
    ):
        raise ValueError(f"Referência de pose incompatível com o original: {source['videoId']}")
    labels = {}
    clock = source["timestampsSec"]
    for row in document["annotations"]:
        point = row.get("keypoint")
        if row.get("status") != "approved" or point not in LANDMARKS:
            continue
        frame = row.get("frameIndex")
        timestamp = row.get("timestampSec")
        annotator, reviewer = [(row.get(key) or "").strip() for key in ("annotatorId", "reviewerId")]
        state = row.get("visibility")
        if (row.get("videoSha256") != source["videoSha256"] or row.get("animalId") != identity["animal_id"]
                or not row.get("id") or type(row.get("revision")) is not int or row["revision"] < 1
                or not annotator or not reviewer or annotator.casefold() == reviewer.casefold()
                or type(frame) is not int or not 0 <= frame < len(clock)
                or type(timestamp) not in (int, float) or not math.isfinite(timestamp)
                or abs(timestamp-clock[frame]) > PTS_TOLERANCE_SECONDS or state not in VISIBILITY):
            raise ValueError(f"Identidade, revisão, visibilidade ou PTS inválidos em {source['videoId']} / {frame} / {point}")
        if allowed_frames is not None and frame not in allowed_frames:
            continue
        x, y = row.get("xPx"), row.get("yPx")
        if state == "visible":
            if type(x) not in (int, float) or type(y) not in (int, float) or not (0 <= x < source["width"] and 0 <= y < source["height"]):
                raise ValueError(f"Coordenadas fora do original: {source['videoId']} / {frame} / {point}")
        elif x is not None or y is not None:
            raise ValueError(f"Ponto sem observação contém coordenadas: {source['videoId']} / {frame} / {point}")
        selected = labels.setdefault(frame, {})
        if point in selected:
            raise ValueError(f"Referências aprovadas duplicadas exigem adjudicação: {source['videoId']} / {frame} / {point}")
        selected[point] = row
    return labels


def extract_frames(video, source, indices, work, ffmpeg):
    # Use decoded frame numbers and also verify the timestamps actually delivered to the PNG encoder.
    graph = work/"selection.filter"
    expression = '+'.join(f'eq(n,{index})' for index in indices)
    graph.write_text(f"settb=AVTB,select='{expression}',showinfo", encoding="ascii")
    log = work/"ffmpeg.log"
    with log.open("wb") as stream:
        command = [ffmpeg, "-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-copyts", "-i", str(video),
                   "-map", "0:v:0", "-an", "-/filter:v", str(graph), "-fps_mode", "passthrough", "-threads", "2",
                   "-frames:v", str(len(indices)), "-start_number", "0", str(work/"sample-%08d.png")]
        result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=stream)
    output = log.read_text(encoding="utf-8", errors="replace")
    if result.returncode and "Unrecognized option '/filter:v'" in output:
        command[command.index("-/filter:v")] = "-filter_script:v"
        with log.open("wb") as stream:
            result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=stream)
        output = log.read_text(encoding="utf-8", errors="replace")
    if result.returncode:
        raise ValueError(f"FFmpeg não conseguiu extrair os quadros de {source['videoId']}: {output[-1500:].strip()}")
    observed = [int(value) for value in re.findall(r"showinfo[^\n]+?\bn:\s*\d+\s+pts:\s*(-?\d+)", output)]
    expected = [round((source["firstSourcePtsSec"]+source["timestampsSec"][index])*1e6) for index in indices]
    frames = sorted(work.glob("sample-*.png"))
    if len(frames) != len(expected) or len(observed) != len(expected) or any(abs(a-b)>2 for a, b in zip(observed, expected)):
        raise ValueError(f"O relógio dos PNGs diverge do original: {source['videoId']}")
    graph.unlink()
    log.unlink()
    for index, frame in zip(indices, frames):
        with frame.open("rb") as stream:
            header = stream.read(24)
        if header[:8] != b"\x89PNG\r\n\x1a\n" or len(header) != 24 or struct.unpack(">II", header[16:24]) != (source["width"], source["height"]):
            raise ValueError(f"Dimensões de exibição incorretas: {source['videoId']} / {index}")
        frame.rename(work/f"{index:08d}.png")


def read_references(path, partition):
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    document = json.loads(raw)
    if document.get("kind") != REFERENCE_COLLECTION:
        yield document, digest, False
        return
    if (document.get("schemaVersion") != 1 or document.get("anatomySchema") != ANATOMY_SCHEMA
            or document.get("partition") != partition):
        raise ValueError("Coleção de referências incompatível com a partição solicitada")
    references = document.get("references")
    if not isinstance(references, list) or not references:
        raise ValueError("A coleção não contém referências humanas")
    for reference in references:
        if (not isinstance(reference, dict) or not isinstance(reference.get("recording"), dict)
                or not isinstance(reference.get("annotations"), list)
                or any(not isinstance(row, dict) or row.get("status") != "approved" for row in reference["annotations"])):
            raise ValueError("A coleção contém referência inválida ou anotação sem aprovação")
        yield {**reference, "schemaVersion": 1, "anatomySchema": ANATOMY_SCHEMA}, digest, True


def build(catalog_path, splits_path, video_folder, references, partition, output, ffmpeg):
    catalog_sha = sha256(catalog_path)
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    splits_sha = sha256(splits_path)
    frozen = json.loads(splits_path.read_text(encoding="utf-8"))
    sources = {row["videoId"]: row for row in catalog["recordings"]}
    identities = {row["video_id"]: row for row in frozen["recordings"]}
    if (catalog.get("schemaVersion") != CATALOG_VERSION or frozen.get("catalogSha256") != catalog_sha
            or set(sources) != set(identities) or any(sources[k]["videoSha256"] != row["sha256"] for k, row in identities.items())):
        raise ValueError("O catálogo de vídeos difere da versão congelada")
    load_frozen_splits(splits_path, identities.values())
    allowed = {"test"} if partition == "test" else {"train", "validation"}
    plan_path = splits_path.with_name("annotation-plan.json")
    if sha256(plan_path) != frozen.get("annotationPlanSha256"):
        raise ValueError("A amostra difere do plano congelado")
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    selections = {r["videoId"]: {frame["frameIndex"] for frame in r["frames"]}
                  for r in plan["recordings"] if r["partition"] in allowed and r["partition"] != "train"}

    inputs = {}
    documents = (entry for path in references for entry in read_references(path, partition))
    for document, reference_sha, collection in documents:
        recording = document.get("recording", {})
        video_id = recording.get("videoId")
        split = frozen["videos"].get(video_id)
        if split not in allowed or video_id in inputs:
            raise ValueError(f"Referência duplicada ou fora da partição solicitada: {video_id}")
        if collection and (recording.get("partition") != split or recording.get("animalId") != identities[video_id]["animal_id"]):
            raise ValueError(f"Gravação da coleção difere da identidade ou da partição congelada: {video_id}")
        allowed_frames = selections[video_id] if split != "train" else None
        labels = approved_labels(document, sources[video_id], identities[video_id], allowed_frames)
        if not labels:
            raise ValueError(f"Não há referências humanas aprovadas elegíveis em {video_id}")
        if partition == "test" and (set(labels) != allowed_frames or any(set(points) != set(LANDMARKS) for points in labels.values())):
            raise ValueError(f"Faltam estados aprovados dos cinco pontos nos quadros congelados de {video_id}")
        inputs[video_id] = (reference_sha, labels)
    if not inputs:
        raise ValueError("Forneça pelo menos uma exportação de referência humana")
    if partition == "test" and set(inputs) != set(selections):
        raise ValueError("Faltam referências de gravações na avaliação de teste congelada")

    if output.exists():
        raise FileExistsError(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="oft-pose-", dir=output.parent) as staging:
        work = Path(staging)/"dataset"
        work.mkdir()
        videos, samples = [], []
        for video_id, (reference_sha, labels) in sorted(inputs.items()):
            source = sources[video_id]
            identity = identities[video_id]
            filename = source["filename"]
            if video_id != f"oft-{source['videoSha256'][:16]}" or Path(filename).name != filename or any(c in filename for c in ":/\\"):
                raise ValueError("Nome ou identificador de vídeo inseguro")
            video = video_folder/filename
            original = video.stat()
            if sha256(video) != source["videoSha256"]:
                raise ValueError(f"SHA-256 do original diverge do catálogo: {filename}")
            split = frozen["videos"][video_id]
            dest = work/split/video_id
            dest.mkdir(parents=True)
            extract_frames(video, source, sorted(labels), dest, ffmpeg)
            current = video.stat()
            if (original.st_size, original.st_mtime_ns) != (current.st_size, current.st_mtime_ns):
                raise ValueError(f"O original mudou durante a extração: {filename}")
            videos.append(dict(videoId=video_id, split=split, videoSha256=source["videoSha256"],
                               referenceSha256=reference_sha, animalId=identity["animal_id"], sessionId=identity["session_id"],
                               imageWidth=source["width"], imageHeight=source["height"],
                               displayRotationDeg=source["displayRotationDeg"], annotatedFrames=len(labels)))
            with (dest/"human-reference.csv").open("x", encoding="utf-8", newline="") as stream:
                writer = csv.DictWriter(stream, fieldnames=CSV_FIELDS)
                writer.writeheader()
                for frame, points in sorted(labels.items()):
                    image = dest/f"{frame:08d}.png"
                    timestamp = source["timestampsSec"][frame]
                    landmarks = {point: {"state": "unlabeled", "xPx": None, "yPx": None} for point in LANDMARKS}
                    for point, row in points.items():
                        x, y = row.get("xPx"), row.get("yPx")
                        landmarks[point] = dict(state=VISIBILITY[row["visibility"]], xPx=x, yPx=y)
                        writer.writerow(dict(frame_index=frame, timestamp_sec=timestamp, video_sha256=source["videoSha256"],
                            animal_id=row["animalId"], keypoint=point, x_px=x, y_px=y, visibility=row["visibility"],
                            annotator_id=row["annotatorId"], reviewer_id=row["reviewerId"], annotation_id=row["id"],
                            revision=row["revision"], status="approved", annotation_source="human", approved="true"))
                    samples.append(dict(videoId=video_id, split=split, frameIndex=frame, timestampSec=timestamp,
                                        image=image.relative_to(work).as_posix(), imageSha256=sha256(image), landmarks=landmarks))
        if sha256(catalog_path) != catalog_sha or sha256(splits_path) != splits_sha:
            raise ValueError("O catálogo ou a partição mudou durante a exportação")
        write_json(work/"pose-dataset.json", dict(schemaVersion=1, anatomySchema=ANATOMY_SCHEMA, landmarks=list(LANDMARKS),
                   coordinateSpace="original_display_pixels", partition=partition, catalogSha256=catalog_sha,
                   splitsSha256=splits_sha, recordings=videos, samples=samples))
        work.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("catalog", "splits", "video-folder", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--reference", type=Path, action="append", required=True,
                        help="JSON de referência individual ou coleção aprovada para a partição")
    parser.add_argument("--partition", choices=("development", "test"), default="development")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    args = parser.parse_args()
    build(args.catalog, args.splits, args.video_folder, args.reference, args.partition, args.output, args.ffmpeg)


if __name__ == "__main__":
    main()

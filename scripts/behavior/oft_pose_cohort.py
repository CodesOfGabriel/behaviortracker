"""Verify multi-recording inputs and reuse the native OFT pose training and inference."""

from collections import Counter
from dataclasses import dataclass
import json
import math
from pathlib import Path
import re

from build_oft_pose_dataset import ANATOMY_SCHEMA, VISIBILITY
from compare_oft_anatomy import POINTS, PTS_TOLERANCE_SECONDS
from oft_dataset_registry import CATALOG_VERSION, load_frozen_splits, sha256, write_json
from wistar_lab import body_is_usable


@dataclass
class Recording:
    info: dict
    frames: list

    @property
    def dimensions(self):
        return self.info["imageWidth"], self.info["imageHeight"]

    @property
    def video_id(self):
        return self.info["videoId"]


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_cohort(path, catalog_path, splits_path, partition):
    manifest = read_json(path)
    expected_partition = "test" if partition == "test" else "development"
    if (manifest.get("schemaVersion") != 1 or manifest.get("anatomySchema") != ANATOMY_SCHEMA
            or manifest.get("landmarks") != list(POINTS)
            or manifest.get("coordinateSpace") != "original_display_pixels"
            or manifest.get("partition") != expected_partition):
        raise ValueError(f"Dataset incompatível com a partição {partition}")
    catalog_hash, splits_hash = sha256(catalog_path), sha256(splits_path)
    catalog, frozen = read_json(catalog_path), read_json(splits_path)
    if (manifest["splitsSha256"] != splits_hash or manifest["catalogSha256"] != catalog_hash
            or frozen["catalogSha256"] != catalog_hash or catalog["schemaVersion"] != CATALOG_VERSION):
        raise ValueError("Catálogo ou partições diferem do dataset exportado")
    frozen_rows = frozen["recordings"]
    load_frozen_splits(splits_path, frozen_rows)
    sources = {row["videoId"]: row for row in catalog["recordings"]}
    identities = {row["video_id"]: row for row in frozen_rows}
    if (len(sources) != len(catalog["recordings"]) or len(identities) != len(frozen_rows)
            or set(sources) != set(identities)
            or any(row["videoSha256"] != identities[key]["sha256"] for key, row in sources.items())):
        raise ValueError("Gravações do catálogo e partições não coincidem")

    recordings = {}
    allowed = {"test"} if partition == "test" else {"train", "validation"}
    for row in manifest["recordings"]:
        video_id = row["videoId"]
        identity, source = identities.get(video_id), sources.get(video_id)
        if (video_id in recordings or not identity or not source
                or video_id != f"oft-{source['videoSha256'][:16]}"
                or row["split"] not in allowed or row["split"] != frozen["videos"][video_id]
                or row["videoSha256"] != source["videoSha256"]
                or (row["animalId"], row["sessionId"]) != (identity["animal_id"], identity["session_id"])
                or (row["imageWidth"], row["imageHeight"]) != (source["width"], source["height"])
                or row.get("displayRotationDeg", source["displayRotationDeg"]) != source["displayRotationDeg"]):
            raise ValueError(f"Gravação não coincide com a identidade congelada: {video_id}")
        recordings[video_id] = Recording({**row, "displayRotationDeg": source["displayRotationDeg"]}, [])

    seen = set()
    for row in manifest["samples"]:
        video_id, index = row["videoId"], row["frameIndex"]
        recording = recordings.get(video_id)
        if not recording or type(index) is not int or row["split"] != recording.info["split"]:
            raise ValueError(f"Quadro fora da partição declarada: {video_id}, {index}")
        times = sources[video_id]["timestampsSec"]
        if (not 0 <= index < len(times) or (video_id, index) in seen
                or not math.isfinite(row["timestampSec"]) or abs(row["timestampSec"] - times[index]) > 1e-6
                or row["image"] != f"{row['split']}/{video_id}/{index:08d}.png"
                or not re.fullmatch(r"[a-f0-9]{64}", row["imageSha256"])):
            raise ValueError(f"Quadro duplicado ou diferente do catálogo: {video_id}, {index}")
        seen.add((video_id, index))
        recording.frames.append(row)

    selected = [record for record in recordings.values() if record.info["split"] == partition]
    if not selected or any(not rec.frames or len(rec.frames) != rec.info["annotatedFrames"] for rec in selected):
        raise ValueError(f"Dataset sem quadros válidos para {partition}")
    expected = {key for key, split in frozen["videos"].items() if split == partition}
    if partition != "train" and {rec.video_id for rec in selected} != expected:
        raise ValueError(f"Faltam gravações da partição congelada {partition}")
    if partition in {"validation", "test"}:
        plan_path = splits_path.with_name("annotation-plan.json")
        if sha256(plan_path) != frozen["annotationPlanSha256"]:
            raise ValueError("Plano amostral difere da versão congelada")
        plan = {row["videoId"]: {frame["frameIndex"] for frame in row["frames"]}
                for row in read_json(plan_path)["recordings"] if row["partition"] == partition}
        actual = {rec.video_id: {frame["frameIndex"] for frame in rec.frames} for rec in selected}
        if any(video_id not in plan or not indices <= plan[video_id] for video_id, indices in actual.items()):
            raise ValueError("A avaliação contém quadros fora do plano congelado")
        if partition == "test" and (actual != plan or any(
            point["state"] == "unlabeled" for rec in selected for frame in rec.frames for point in frame["landmarks"].values()
        )):
            raise ValueError("Os quadros ou rótulos do teste não cobrem o plano congelado")
    for rec in selected:
        rec.frames.sort(key=lambda frame: frame["frameIndex"])
    return selected, splits_hash


def original_crop(sample, dimensions):
    """Return the observed box in displayed source pixels, or leave the frame unobserved."""
    if sample["source"] == "manual" or not body_is_usable(sample):
        return None
    box = sample["bbox"]
    x, y, w, h = (box[key] for key in ("x", "y", "width", "height"))
    if not all(math.isfinite(value) for value in (x, y, w, h)) or w <= 0 or h <= 0:
        raise ValueError("Caixa observada inválida")
    a, b, c, d, e, f = sample.get("arenaToVideo") or (1, 0, 0, 0, 1, 0)
    if not all(math.isfinite(value) for value in (a, b, c, d, e, f)) or a*e-b*d <= 0:
        raise ValueError("Transformação do piso inválida")
    corners = [(a*px+b*py+c, d*px+e*py+f) for px in (x, x+w) for py in (y, y+h)]
    xs, ys = zip(*corners)
    left, right = max(0, min(xs)), min(dimensions[0], max(xs))
    top, bottom = max(0, min(ys)), min(dimensions[1], max(ys))
    return [left, top, right-left, bottom-top] if right > left and bottom > top else None


def load_tracking_samples(rec, directory):
    request_path, status_path = directory/"request.json", directory/"status.json"
    samples_path = directory/"samples.jsonl"
    request, status = read_json(request_path), read_json(status_path)
    config = request["config"]
    preparation = config.get("videoPreparation") or {}
    video = Path(request["video"])
    if status.get("state") != "succeeded" or config.get("protocol") != "open_field":
        raise ValueError(f"A execução de {rec.video_id} precisa ser de Campo Aberto e estar concluída")
    if config.get("guidance"):
        raise ValueError(f"A execução de {rec.video_id} inclui intervenções manuais de rastreamento")
    if (preparation.get("status") == "optimized" or not video.is_file()
            or sha256(video) != rec.info["videoSha256"]):
        raise ValueError(f"A execução de {rec.video_id} precisa usar os bytes do vídeo original")
    autorotate = config.get("autorotate") is True or bool(preparation and preparation["status"] != "optimized")
    if ((config["width"], config["height"]) != rec.dimensions
            or (rec.info["displayRotationDeg"] and not autorotate)):
        raise ValueError(f"Resolução ou rotação do rastreamento diverge para {rec.video_id}")

    target = {frame["frameIndex"]: frame for frame in rec.frames}
    samples = {}
    samples_hash = sha256(samples_path)
    with samples_path.open(encoding="utf-8") as stream:
        for line in stream:
            sample = json.loads(line)
            index = sample["frameIndex"]
            if index not in target or sample.get("keypoint") != "box_center":
                continue
            timestamp = sample["timestampSec"]
            if (index in samples or not math.isfinite(timestamp)
                    or abs(timestamp - target[index]["timestampSec"]) > PTS_TOLERANCE_SECONDS):
                raise ValueError(f"Quadro duplicado ou PTS divergente: {rec.video_id}, {index}")
            samples[index] = sample
    if sha256(samples_path) != samples_hash:
        raise ValueError(f"A execução mudou durante a leitura: {rec.video_id}")
    return samples, dict(videoId=rec.video_id, videoSha256=rec.info["videoSha256"],
                         trackingSamplesSha256=samples_hash, trackingRequestSha256=sha256(request_path),
                         trackingStatusSha256=sha256(status_path), trackerStrategy=config.get("strategy"))


def load_tracking(rec, directory):
    samples, provenance = load_tracking_samples(rec, directory)
    crops = {index: original_crop(sample, rec.dimensions) for index, sample in samples.items()}
    available = [{**frame, "cropBox": crops[frame["frameIndex"]]} for frame in rec.frames
                 if crops.get(frame["frameIndex"]) is not None]
    missing = dict(noTrackingRow=len(rec.frames)-len(crops), noAcceptedObservedBox=len(crops)-len(available))
    return available, dict(**provenance, frames=len(rec.frames), framesWithCrop=len(available), missingCrops=missing)


def confirmed_labels(dataset_path, recording, read_approved):
    reference = dataset_path.parent/recording.info["split"]/recording.video_id/"human-reference.csv"
    labels = read_approved(reference, recording.info["videoSha256"],
                           {frame["frameIndex"]: frame["timestampSec"] for frame in recording.frames},
                           recording.dimensions)
    for frame in recording.frames:
        if set(frame["landmarks"]) != set(POINTS):
            raise ValueError(f"Landmarks não canônicos em {recording.video_id}")
        for point, annotation in frame["landmarks"].items():
            approved = labels.get((frame["frameIndex"], point))
            state = VISIBILITY[approved[0]] if approved else "unlabeled"
            coords = (annotation["xPx"], annotation["yPx"])
            if (annotation["state"] != state or coords != ((approved[1] if approved else None) or (None, None))
                    or (approved and (approved[2]["animal_id"] != recording.info["animalId"]
                                     or approved[2]["reviewer_id"].strip().casefold() ==
                                        approved[2]["annotator_id"].strip().casefold()))):
                raise ValueError(f"Rótulo difere da referência aprovada em {recording.video_id}")
    if not labels:
        raise ValueError(f"Referência aprovada ausente em {recording.video_id}")
    return labels, sha256(reference)


def tracking_directories(arguments, recordings):
    runs = {}
    for value in arguments:
        video_id, sep, directory = value.partition("=")
        if not sep or not directory or video_id in runs:
            raise ValueError("Informe --tracking-run uma vez por vídeo no formato VIDEO_ID=DIRETORIO")
        runs[video_id] = Path(directory)
    if set(runs) != {rec.video_id for rec in recordings}:
        raise ValueError("Forneça exatamente uma execução local por gravação da partição escolhida")
    return runs


def run(args, config, model, columns, checkpoint, provenance, trainer):
    partition = "train" if args.command == "fit" else args.partition
    recordings, splits_hash = load_cohort(args.dataset, args.catalog, args.splits, partition)
    if checkpoint and checkpoint.get("splitsSha256") != splits_hash:
        raise ValueError("O checkpoint não comprova treino com estas partições congeladas")
    if checkpoint and set(checkpoint["trainingVideoIds"]) & {rec.video_id for rec in recordings}:
        raise ValueError("A avaliação inclui gravação vista durante o treinamento")

    runs = tracking_directories(args.tracking_run, recordings)
    datasets, details = [], []
    crop = trainer.NativeCrop(config)
    for rec in recordings:
        frames, coverage = load_tracking(rec, runs[rec.video_id])
        metadata = dict(videoSha256=rec.info["videoSha256"], dimensions=rec.dimensions, partition=partition)
        labels = {}
        if args.command == "fit":
            labels, reference_hash = confirmed_labels(args.dataset, rec, trainer.read_approved)
            coverage.update(referenceCsvSha256=reference_hash, approvedLandmarks=len(labels),
                            visibleLandmarksOnCroppedFrames=sum(
                                labels.get((row["frameIndex"], point), (None,))[0] == "visible"
                                for row in frames for point in POINTS))
        datasets.append(trainer.Dataset(args.dataset, metadata, crop, frames, labels))
        details.append(coverage)

    provenance.update(datasetSha256=sha256(args.dataset), splitsSha256=splits_hash, partition=partition,
                      recordings=details, annotatedFrames=sum(len(rec.frames) for rec in recordings))
    data = trainer.torch.utils.data
    if args.command == "fit":
        joint = data.ConcatDataset(datasets)
        if not len(joint):
            raise ValueError("Nenhum quadro de treino contém caixa observada")
        provenance["trainingVideoIds"] = [rec.video_id for rec, dataset in zip(recordings, datasets) if len(dataset)]
        loader = data.DataLoader(joint, batch_size=args.batch_size, shuffle=True)
        return trainer.fit(args, model, columns, loader, provenance)

    reports = []
    for rec, dataset, coverage in zip(recordings, datasets, details):
        output = args.output/rec.video_id
        loader = data.DataLoader(dataset, batch_size=args.batch_size)
        report = trainer.infer(args, model, columns, loader, dataset, dataset.manifest,
                               all_frames=rec.frames, output=output)
        report.update(model=args.model, videoId=rec.video_id, frameCount=len(rec.frames),
                      configSha256=provenance["configSha256"], manifestSha256=provenance["datasetSha256"],
                      partition=partition, splitsSha256=splits_hash, trackingSamplesSha256=coverage["trackingSamplesSha256"])
        write_json(output/"report.json", report)
        reports.append(report)
    return dict(predictions=reports, checkpointTrainingVideoIds=checkpoint.get("trainingVideoIds") if checkpoint else None)

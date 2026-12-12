"""Prepare a development-only OFT bundle and train the raw DLC ResNet-50 learning curve."""

import argparse
from collections import defaultdict, deque
from contextlib import nullcontext
import hashlib
from importlib.metadata import version
import json
import math
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZIP_STORED, ZipFile

from build_oft_pose_dataset import ANATOMY_SCHEMA, VISIBILITY, extract_frames
from consolidate_oft_review import POINTS, VERSION, read_json
from oft_dataset_registry import load_frozen_splits, sha256, write_json
from oft_pose_cohort import Recording, load_tracking, tracking_directories

INITIAL = {
    "id": "timm/resnet50.a1_in1k",
    "revision": "93271f4677dbf7b4d7f7e7d9d7811bd66c327e56",
    "sha256": "773525d5821de224f8f30c33377b7a795d7863e08522698200d3217d3f2a41bb",
    "declaredLicense": "Apache-2.0",
    "trainingSource": "ImageNet-1k, timm A1 image classification recipe",
}
INITIAL["url"] = f"https://huggingface.co/{INITIAL['id']}/resolve/{INITIAL['revision']}/model.safetensors"
SIZES = (100,200,400)
DEV = {"train","validation"}


def crop_cache(directory, expected_intake):
    policy_path = directory/"policy.json"
    index_path = directory/"index.json"
    policy,index = read_json(policy_path),read_json(index_path)
    if (policy.get("kind") != "oft-native-wistar-detector-crops"
            or policy.get("coordinateSpace") != "original_display_pixels"
            or policy.get("intakeSha256") != expected_intake or index.get("intakeSha256") != expected_intake
            or index["policySha256"] != sha256(policy_path)):
        raise ValueError("The detector crop cache belongs to a different intake")
    recordings = {row["videoId"]:row["sha256"] for row in index["recordings"]}
    if len(recordings) != len(index["recordings"]):
        raise ValueError("Duplicate recording in crop cache")
    return policy, index["policySha256"], recordings


def cached_crops(directory, rec, policy_hash, hashes, excluded=()):
    path = directory/(rec.video_id+".json")
    if sha256(path) != hashes.get(rec.video_id):
        raise ValueError(f"The crop cache is missing its verified recording: {rec.video_id}")
    result = read_json(path)
    if (result.get("videoId") != rec.video_id or result.get("videoSha256") != rec.info["videoSha256"]
            or result.get("policySha256") != policy_hash or tuple(result["dimensions"]) != rec.dimensions):
        raise ValueError(f"Crop identity or dimensions differ: {rec.video_id}")
    targets = {frame["frameIndex"]:frame["timestampSec"] for frame in rec.frames}
    omitted = dict(excluded)
    targets.update(omitted)
    crops = {}
    seen = set()
    for frame in result["frames"]:
        index = frame["frameIndex"]
        timestamp = frame["timestampSec"]
        if index in seen or index not in targets or not math.isfinite(timestamp) or abs(timestamp-targets[index]) > 1e-6:
            raise ValueError(f"Crop timestamp differs from the frozen frame: {rec.video_id} / {index}")
        seen.add(index)
        if frame["cropBox"] is not None:
            x,y,w,h = frame["cropBox"]
            if not (0 <= x < x+w <= rec.dimensions[0] and 0 <= y < y+h <= rec.dimensions[1]
                    and math.isfinite(frame["score"]) and 0 <= frame["score"] <= 1):
                raise ValueError(f"Invalid detector crop: {rec.video_id} / {index}")
            if index not in omitted:
                crops[index] = frame["cropBox"]
    if seen != targets.keys():
        raise ValueError(f"The crop cache omits planned frames: {rec.video_id}")
    return crops, dict(videoId=rec.video_id, videoSha256=rec.info["videoSha256"],
                       detectorCropRecordingSha256=hashes[rec.video_id], framesWithCrop=len(crops))


def pack(args):
    release = read_json(args.study/"release.json")
    if release.get("dataset") != VERSION or not (release.get("adjudicationSha256") or release.get("labelPolicySha256")):
        raise ValueError("Use the custodian's final study release")
    for relative, digest in release["files"].items():
        if sha256(args.study/relative) != digest:
            raise ValueError(f"Frozen study artifact changed: {relative}")
    catalog = {row["videoId"]: row for row in read_json(args.study/"catalog.json")["recordings"]}
    splits_file = args.study/"splits.json"
    frozen = load_frozen_splits(splits_file, read_json(splits_file)["recordings"])
    plan = read_json(args.study/"annotation-plan.json")
    primary = read_json(args.study/"final_review.json")["annotations"]
    source_bundle = getattr(args,"source_bundle",None)
    source_images = {}
    if source_bundle:
        reusable = check_bundle(source_bundle)
        if reusable["studyReleaseSha256"]!=sha256(args.study/"release.json") or reusable["splitsSha256"]!=sha256(splits_file):
            raise ValueError("Reusable native images must come from the same frozen release and split")
        source_images = {(row["videoId"],row["frameIndex"]):row for row in reusable["samples"] if row["image"]}
    excluded = defaultdict(dict)
    label_policy = None
    if release.get("labelPolicySha256"):
        path = args.study/"label-policy.json"
        if sha256(path) != release["labelPolicySha256"]:
            raise ValueError("The exploratory label policy differs from the release")
        label_policy = read_json(path)
        for item in label_policy["excludedFrames"]:
            video_id, index = item["frame"].rsplit(":",1)
            frame = int(index)
            excluded[video_id][frame] = catalog[video_id]["timestampsSec"][frame]
    selected = {row["videoId"] for row in plan["recordings"] if row["partition"] in DEV}
    if selected != {key for key, value in frozen["videos"].items() if value in DEV}:
        raise ValueError("Development plan differs from the frozen assignments")
    identities = {row["video_id"]: row for row in frozen["recordings"] if row["video_id"] in selected}
    recordings = {}
    for row in plan["recordings"]:
        if row["videoId"] not in selected:
            continue
        original = catalog[row["videoId"]]
        identity = identities[row["videoId"]]
        if (row["videoSha256"] != identity["sha256"] or row["animalId"] != identity["animal_id"]
                or row["partition"] != frozen["videos"][row["videoId"]]):
            raise ValueError("Development recording differs from its frozen identity")
        recordings[row["videoId"]] = Recording(dict(row, imageWidth=row["width"], imageHeight=row["height"],
            displayRotationDeg=original["displayRotationDeg"]), row["frames"])
    corpus_dir = getattr(args, "crop_corpus", None)
    if corpus_dir:
        crop_policy, policy_hash, available_crops = crop_cache(corpus_dir,release["intakeSha256"])
        crop_source = dict(policy=crop_policy, policySha256=policy_hash)
    else:
        runs = tracking_directories(args.tracking_run, recordings.values())
        crop_source = dict(policy="observed OpenCV body boxes, projected to original displayed pixels")
    if args.output.exists():
        raise FileExistsError(args.output)
    archive_output = getattr(args, "zip", False)
    if archive_output and args.output.suffix.lower() != ".zip":
        raise ValueError("Use a .zip output filename for the Colab upload archive")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent,prefix="oft-dev-") as tmp:
        out = Path(tmp)/"bundle"
        out.mkdir()
        packed_zip = Path(tmp)/"development.zip"
        writer = ZipFile(packed_zip,"x",compression=ZIP_STORED) if archive_output else nullcontext()
        with writer as archive:
            samples, details = [], []
            for rec in recordings.values():
                identity = identities[rec.video_id]
                original = catalog[rec.video_id]
                if corpus_dir:
                    boxes,provenance = cached_crops(corpus_dir,rec,policy_hash,available_crops,
                                                   excluded[rec.video_id].items())
                else:
                    frames, provenance = load_tracking(rec, runs[rec.video_id])
                    boxes = {row["frameIndex"]: row["cropBox"] for row in frames}
                if "acquisitionBatch" in original:
                    provenance["acquisitionBatch"] = original["acquisitionBatch"]
                source = args.videos / original["filename"]
                if sha256(source) != identity["sha256"]:
                    raise ValueError(f"Native video changed: {source.name}")
                directory = out / rec.info["partition"] / rec.video_id
                directory.mkdir(parents=True)
                if boxes and not source_bundle:
                    extract_frames(source, original, sorted(boxes), directory, str(args.ffmpeg))
                for frame in rec.frames:
                    index = frame["frameIndex"]
                    labels = primary[f"{rec.video_id}:{index}"]["points"]
                    landmarks = {name: dict(state=VISIBILITY[labels[name]["visibility"]], xPx=labels[name]["xPx"],
                                            yPx=labels[name]["yPx"]) for name in POINTS}
                    image = directory/f"{index:08d}.png" if index in boxes else None
                    relative = image.relative_to(out).as_posix() if image else None
                    if source_bundle and image:
                        cached = source_images[rec.video_id,index]
                        native = source_bundle/cached["image"]
                        if sha256(native)!=cached["imageSha256"] or cached["image"]!=relative:
                            raise ValueError(f"Reusable native image differs from its manifest: {relative}")
                        if archive is None:
                            image.hardlink_to(native)
                        else:
                            archive.write(native,relative)
                        image_sha = cached["imageSha256"]
                    else:
                        image_sha = sha256(image) if image else None
                    samples.append(dict(**frame, videoId=rec.video_id, animalId=identity["animal_id"],
                        sessionId=identity["session_id"], split=rec.info["partition"], image=relative,
                        imageSha256=image_sha, dimensions=rec.dimensions, cropBox=boxes.get(index),
                        landmarks=landmarks))
                    if archive is not None and image and not source_bundle:
                        archive.write(image,relative)
                        image.unlink()
                details.append(dict(**provenance, animalId=identity["animal_id"], sessionId=identity["session_id"],
                                    split=rec.info["partition"]))
                print(f"Packed development recording {rec.video_id}", flush=True)
            shutil.copyfile(args.config, out/"crop-config.yaml")
            bundle_policy = {key:label_policy[key] for key in ("kind","trainingTarget","validationReference","maskCounts",
                             "inputFrames","includedFrames","partialFramesRetained")} if label_policy else None
            write_json(out/"bundle.json", dict(kind="oft-development-resnet50", dataset=VERSION,
                datasetRevision=release.get("datasetRevision"), evaluationMode=frozen.get("evaluationMode"),
                coordinateSpace="original_display_pixels",
                anatomySchema=ANATOMY_SCHEMA, landmarks=list(POINTS), studyReleaseSha256=sha256(args.study/"release.json"),
                splitsSha256=sha256(splits_file), cropConfigSha256=sha256(out/"crop-config.yaml"),
                labelPolicySha256=release.get("labelPolicySha256"), labelPolicy=bundle_policy,
                cropSource=crop_source, recordings=details, samples=samples))
            if archive is not None:
                for name in ("bundle.json","crop-config.yaml"):
                    archive.write(out/name,name)
        if archive_output:
            with ZipFile(packed_zip) as archive:
                expected = {"bundle.json","crop-config.yaml"} | {sample["image"] for sample in samples if sample["image"]}
                if len(archive.namelist()) != len(expected) or set(archive.namelist()) != expected or archive.testzip():
                    raise ValueError("Development upload archive failed integrity verification")
            packed_zip.rename(args.output)
        else:
            out.rename(args.output)


def nested_order(rows, seed):
    groups = defaultdict(list)
    for index,row in enumerate(rows):
        groups[row["animalId"]].append(index)
    rng = random.Random(seed)
    keys = sorted(groups)
    rng.shuffle(keys)
    for group in groups.values():
        rng.shuffle(group)
    pending = deque(deque(groups[key]) for key in keys)
    while pending:
        group = pending.popleft()
        yield group.popleft()
        if group:
            pending.append(group)


def learning_sizes(available):
    return sorted({size for size in (*SIZES,available) if 0 < size <= available})


def model_config(crop_document):
    from copy import deepcopy
    config = deepcopy(crop_document)
    model = config["model"]
    model["backbone"] = dict(type="ResNet", model_name="resnet50.a1_in1k", output_stride=16,
                             pretrained=False, freeze_bn_stats=True, freeze_bn_weights=False)
    model["backbone_output_channels"] = 2048
    head = model["heads"]["bodypart"]
    head["heatmap_config"].update(channels=[2048,len(POINTS)], kernel_size=[3], strides=[2])
    head["target_generator"]["num_heatmaps"] = len(POINTS)
    config["metadata"]["bodyparts"] = list(POINTS)
    config["net_type"] = "resnet_50"
    return config


def check_bundle(directory):
    manifest = read_json(directory/"bundle.json")
    if (manifest.get("kind") != "oft-development-resnet50" or manifest.get("dataset") != VERSION
            or manifest.get("anatomySchema") != ANATOMY_SCHEMA or manifest.get("landmarks") != list(POINTS)
            or sha256(directory/"crop-config.yaml") != manifest["cropConfigSha256"]):
        raise ValueError("Invalid development bundle")
    partitions = {}
    samples = set()
    expected_files = {"bundle.json", "crop-config.yaml"}
    for row in manifest["samples"]:
        split, video, index = (row[k] for k in ("split","videoId","frameIndex"))
        key = video,index
        if (split not in DEV or not re.fullmatch(r"oft-[0-9a-f]{16}", video)
                or type(index) is not int or index < 0 or key in samples or not row["animalId"] or not row["sessionId"]
                or (row["image"] is not None and row["image"] != f"{split}/{video}/{index:08d}.png")):
            raise ValueError("Invalid or non-development sample")
        if set(row["landmarks"]) != set(POINTS):
            raise ValueError("The five canonical landmarks are required")
        if bool(row["image"]) != bool(row["cropBox"]):
            raise ValueError("Observed crop and native image must be present together")
        if row["image"]:
            expected_files.add(row["image"])
        samples.add(key)
        for field in ("animalId","sessionId","videoId"):
            group = field,row[field]
            if partitions.setdefault(group,split) != split:
                raise ValueError("A group appears in both training and validation")
    if set(partitions.values()) != DEV:
        raise ValueError("Training and validation must both be present")
    actual_files = {item.relative_to(directory).as_posix() for item in directory.rglob("*") if item.is_file()}
    if expected_files != actual_files:
        raise ValueError("The bundle contains missing or unexpected files")
    return manifest


def dataset_for(directory, manifest, crop, split):
    import numpy as np
    from oft_anatomy_lab import Dataset

    rows = [row for row in manifest["samples"] if row["split"] == split and row["cropBox"]]
    # The reused Dataset indexes labels locally. Keep original frame IDs in the bundle.
    indexed = [dict(row, frameIndex=i) for i,row in enumerate(rows)]
    labels = {(i,name): ("visible", np.asarray((point["xPx"],point["yPx"]),float))
              for i,row in enumerate(rows) for name,point in row["landmarks"].items() if point["state"]=="visible"}
    return rows, Dataset(directory/"bundle.json", {}, crop, indexed, labels), labels


def available_learning_sizes(directory):
    import yaml
    from oft_anatomy_lab import NativeCrop

    manifest = check_bundle(directory)
    config = model_config(yaml.safe_load((directory/"crop-config.yaml").read_bytes()))
    _, train, _ = dataset_for(directory, manifest, NativeCrop(config), "train")
    return learning_sizes(sum(bool(train[index][2].any()) for index in range(len(train))))


def training(args):
    if sha256(args.initial) != INITIAL["sha256"]:
        raise ValueError("Initialization differs from the pinned public timm checkpoint")
    if args.output.exists() and (not getattr(args,"resume",False) or (args.output/"report.json").exists()):
        raise FileExistsError(args.output)
    if min(args.epochs, args.batch_size, args.threads) < 1 or not 0 <= args.threshold <= 1 or args.learning_rate <= 0:
        raise ValueError("Invalid training controls")
    os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")
    import cv2 as cv
    import numpy as np
    import torch
    import yaml
    from safetensors.torch import load_file
    from deeplabcut.pose_estimation_pytorch.models import PoseModel
    from oft_anatomy_lab import NativeCrop, compute_loss
    cv.setNumThreads(1)
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)

    manifest = check_bundle(args.bundle)
    is_cuda = args.device=="cuda"
    if is_cuda and not torch.cuda.is_available():
        raise RuntimeError("Select a GPU runtime in Colab")
    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    torch.use_deterministic_algorithms(True)
    torch.backends.cudnn.benchmark = False
    config = model_config(yaml.safe_load((args.bundle/"crop-config.yaml").read_bytes()))
    model = PoseModel.build(config["model"])
    initial = load_file(str(args.initial))
    del initial["fc.weight"], initial["fc.bias"]
    model.backbone.model.load_state_dict(initial, strict=True)
    model.to(args.device)
    optimiser = torch.optim.AdamW(model.parameters(), lr=args.learning_rate)
    crop = NativeCrop(config)
    all_validation = [row for row in manifest["samples"] if row["split"] == "validation"]
    train_rows, train, _ = dataset_for(args.bundle, manifest, crop, "train")
    validation_rows, validation, validation_labels = dataset_for(args.bundle, manifest, crop, "validation")
    # Check eligibility without retaining tensors for the entire training partition.
    eligible = [index for index in range(len(train)) if train[index][2].any()]
    order = [eligible[i] for i in nested_order([train_rows[index] for index in eligible], args.subset_seed)]
    if args.size not in learning_sizes(len(order)):
        raise ValueError(f"Available learning-curve sizes: {learning_sizes(len(order))}")
    # Keep only the selected tensors and reuse the deterministic crops across epochs.
    training_samples = [train[index] for index in order[:args.size]]
    validation = [validation[index] for index in range(len(validation))]
    generator = torch.Generator().manual_seed(args.seed)
    training_loader = torch.utils.data.DataLoader(training_samples,shuffle=True,batch_size=args.batch_size,generator=generator)
    validation_loader = torch.utils.data.DataLoader(validation,batch_size=args.batch_size)
    counts = defaultdict(int)
    for row in all_validation:
        counts[row["animalId"]] += sum(point["state"] == "visible" for point in row["landmarks"].values())
    if not counts or not all(counts.values()):
        raise ValueError("Validation animals require visible landmarks")
    output = args.output
    config_bytes = yaml.safe_dump(config,sort_keys=False).encode()
    provenance = dict(model="dlc_resnet50", initialization=INITIAL, initializationSha256=INITIAL["sha256"],
        bundleSha256=sha256(args.bundle/"bundle.json"), configSha256=hashlib.sha256(config_bytes).hexdigest(),
        trainerSha256=sha256(Path(__file__)), lossCodeSha256=sha256(Path(compute_loss.__code__.co_filename)),
        splitsSha256=manifest["splitsSha256"], runtime={name:version(name) for name in ("torch","torchvision","timm","deeplabcut")},
        device=torch.cuda.get_device_name() if is_cuda else "CPU", cuda=torch.version.cuda, seed=args.seed,
        subsetSeed=args.subset_seed, size=args.size, availableTrainingFrames=len(order), availableSizes=learning_sizes(len(order)),
        threshold=args.threshold, epochs=args.epochs, learningRate=args.learning_rate, batchSize=args.batch_size, threads=args.threads,
        trainingVideoIds=sorted({train_rows[index]["videoId"] for index in order[:args.size]}),
        samples=[[train_rows[index]["videoId"], train_rows[index]["frameIndex"]] for index in order[:args.size]],
        validationFrames=len(all_validation), validationCroppedFrames=len(validation_rows))
    resume_path = output/"resume.pt"
    history = []
    if output.exists():
        if read_json(output/"run_config.json")!=provenance or (output/"pose-config.yaml").read_bytes()!=config_bytes:
            raise ValueError("Training settings differ from the interrupted run")
        if resume_path.exists():
            resume = torch.load(resume_path,map_location="cpu",weights_only=True)
            model.load_state_dict(resume["model"],strict=True)
            optimiser.load_state_dict(resume["optimizer"])
            generator.set_state(resume["generator"])
            torch.set_rng_state(resume["torchRng"])
            if is_cuda:
                torch.cuda.set_rng_state_all(resume["cudaRng"])
            history = resume["history"]
            del resume
            print(f"Resuming after epoch {len(history)}",flush=True)
    else:
        output.mkdir(parents=True, exist_ok=False)
        (output/"pose-config.yaml").write_bytes(config_bytes)
        with (output/"pip-freeze.txt").open("w", encoding="utf-8") as stream:
            subprocess.run([sys.executable,"-m","pip","freeze"],stdout=stream,text=True,check=True)
        write_json(output/"run_config.json",provenance)
    best = max((row["validation_macro_pck10"] for row in history),default=-1)
    for epoch in range(len(history)+1,args.epochs+1):
        model.train()
        losses = []
        for images,points,visible,anchors,axes,_,_ in training_loader:
            loss = compute_loss("hrnet",model,tuple(range(len(POINTS))),
                                *(item.to(args.device) for item in (images,points,visible,anchors,axes)))
            if loss is None:
                raise ValueError("The training sample contains no usable landmark")
            optimiser.zero_grad()
            loss.backward()
            optimiser.step()
            losses.append(float(loss.detach()))
        model.eval()
        hits, accepted = defaultdict(int), defaultdict(int)
        with torch.inference_mode():
            for batch,(images,_,_,_,_,offsets,scales) in enumerate(validation_loader):
                values = model.get_predictions(model(images.to(args.device)))["bodypart"]["poses"]
                values = values.reshape(len(images),len(POINTS),3).cpu().numpy()
                for offset,values_row in enumerate(values):
                    index = batch*args.batch_size+offset
                    row = validation_rows[index]
                    xy = values_row[:,:2]*scales[offset].numpy()+offsets[offset].numpy()
                    width,height = row["dimensions"]
                    for landmark,(x,y),(_,_,score) in zip(POINTS,xy,values_row,strict=True):
                        truth = validation_labels.get((index,landmark))
                        if truth is not None and score>=args.threshold and 0<=x<width and 0<=y<height:
                            accepted[row["animalId"]] += 1
                            hits[row["animalId"]] += np.linalg.norm((x,y)-truth[1]) <= 10
        macro_pck10 = float(np.mean([hits[animal]/count for animal,count in counts.items()]))
        values = dict(epoch=epoch, loss=float(np.mean(losses)), validation_macro_pck10=macro_pck10,
            validation_coverage={animal:accepted[animal]/count for animal,count in counts.items()})
        history.append(values)
        print(values, flush=True)
        if macro_pck10>best:
            best = macro_pck10
            checkpoint = output/"best.tmp"
            torch.save(dict(model=model.state_dict(),provenance={**provenance,"epoch":epoch}),checkpoint)
            checkpoint.replace(output/"best.pt")
        if epoch < args.epochs:
            pending = output/"resume.tmp"
            torch.save(dict(model=model.state_dict(),optimizer=optimiser.state_dict(),generator=generator.get_state(),
                torchRng=torch.get_rng_state(),cudaRng=torch.cuda.get_rng_state_all() if is_cuda else None,
                history=history),pending)
            pending.replace(resume_path)
        progress = output/"progress.tmp"
        progress.unlink(missing_ok=True)
        write_json(progress,history)
        progress.replace(output/"progress.json")
    complete = output/"report.tmp"
    complete.unlink(missing_ok=True)
    write_json(complete, dict(**provenance, history=history, bestValidationMacroPck10=best,
        selectedEpoch=max(history,key=lambda row:row["validation_macro_pck10"])["epoch"],
        checkpointSha256=sha256(output/"best.pt")))
    complete.replace(output/"report.json")
    resume_path.unlink(missing_ok=True)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command",required=True)
    bundler = commands.add_parser("pack")
    for name in ("study","videos","ffmpeg","config","output"):
        bundler.add_argument(f"--{name}",type=Path,required=True)
    crop_input = bundler.add_mutually_exclusive_group(required=True)
    crop_input.add_argument("--tracking-run", action="append")
    crop_input.add_argument("--crop-corpus", type=Path)
    bundler.add_argument("--source-bundle", type=Path,
                         help="Reuse hash-verified native PNGs from an extracted bundle of the same frozen release")
    bundler.add_argument("--zip", action="store_true",
                         help="Create a verified Colab upload archive without keeping a second copy of its images")
    fit = commands.add_parser("train")
    for name in ("bundle","initial","output"):
        fit.add_argument(f"--{name}",type=Path,required=True)
    for name, default in (("seed",3011),("subset-seed",42),("epochs",30),("batch-size",4),("threads",4)):
        fit.add_argument(f"--{name}",type=int,default=default)
    fit.add_argument("--size",type=int,required=True)
    fit.add_argument("--threshold",type=float,default=.60)
    fit.add_argument("--learning-rate",type=float,default=2e-4)
    fit.add_argument("--device",choices=("cpu","cuda"),default="cuda")
    fit.add_argument("--resume",action="store_true",help="Resume a matching incomplete run from its last completed epoch")
    args = cli.parse_args()
    (pack if args.command=="pack" else training)(args)


if __name__ == "__main__":
    main()

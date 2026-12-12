"""Compare the existing Wistar detector with calibrated arena masking on the frozen OFT frames."""

import argparse
from collections import defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter

import cv2 as cv
import numpy as np
import torch

from consolidate_oft_review import read_json, verify
from oft_dataset_registry import sha256, write_json
from oft_resnet50_learning_curve import check_bundle
from run_oft_development_benchmark import PYTHON_SOURCE, detector_selection, load_detector
from arena_motion import ArenaRegistration


def original_image(bundle, sample):
    path = bundle/sample["image"]
    if sha256(path) != sample["imageSha256"]:
        raise ValueError(f"Image differs from the frozen bundle: {path.name}")
    frame = cv.imread(str(path),cv.IMREAD_COLOR)
    if frame is None or frame.shape[1::-1] != tuple(sample["dimensions"]):
        raise ValueError(f"Image has unexpected dimensions: {path.name}")
    return frame


def project_arena(reference, matrix):
    projected = {}
    for field in ("cornersPx","rimCornersPx"):
        corners = np.asarray([(p["x"],p["y"]) for p in reference[field]], dtype=float)
        if matrix is not None:
            transform = np.asarray(matrix).reshape(2,3)
            corners = corners @ transform[:,:2].T + transform[:,2]
        projected[field] = [dict(x=float(x),y=float(y)) for x,y in corners]
    return projected


def recording_crops(args, recording, agenda, samples, reference, policy_sha, detector):
    width,height = recording["width"],recording["height"]
    ref_sample = samples[reference["calibrationFrame"]]
    if (ref_sample["imageSha256"] != reference["calibrationImageSha256"]
            or ref_sample["timestampSec"] != reference["referenceFrameSec"]
            or recording["videoSha256"] != reference["videoSha256"]
            or (reference["videoWidth"],reference["videoHeight"]) != (width,height)):
        raise ValueError(f"Arena reference does not match the frozen recording: {recording['filename']}")
    view_size = tuple(max(1,round(size*min(1.,640/width))) for size in (width,height))
    reference_view = cv.resize(original_image(args.bundle,ref_sample),view_size,interpolation=cv.INTER_AREA)
    registration = ArenaRegistration(reference_view,reference["cornersPx"],(width,height))
    frames = []
    started = perf_counter()
    for frame in agenda:
        index, timestamp = frame["frameIndex"],frame["timestampSec"]
        sample = samples.get(index)
        entry = dict(frameIndex=index,timestampSec=timestamp,cropBox=None,score=None,
                     arenaMotionPx=None,arenaStepMotionPx=None)
        if sample is None or not sample["image"]:
            entry["status"] = "no_development_image"
        else:
            image = original_image(args.bundle,sample)
            view = cv.resize(image,view_size,interpolation=cv.INTER_AREA)
            matrix,motion = registration.describe(registration.estimate(view,relocalize=True))
            entry["arenaMotionPx"] = motion
            entry["arenaStepMotionPx"] = registration.step_motion_px
            if motion is None:
                entry["status"] = "arena_registration_unavailable"
            else:
                arena = project_arena(reference,matrix)
                with torch.inference_mode():
                    selected = detector_selection(detector,image,arena,precision=False,enforce_center=True,projected_arena=True)
                if selected is None:
                    entry["status"] = "arena_outside_image"
                else:
                    box = selected["bboxRaw"]
                    entry["status"] = "detected_in_arena" if box else "no_in_arena_detection"
                    entry["score"] = selected["score"]
                    if box:
                        entry["cropBox"] = [box[key] for key in ("x","y","width","height")]
        frames.append(entry)
        if len(frames)%10 == 0:
            print(f"{recording['filename']} {len(frames)}/{len(agenda)}",flush=True)
    return dict(policySha256=policy_sha,videoId=recording["videoId"],videoSha256=recording["videoSha256"],
                dimensions=[width,height],frames=frames,usable_crops=sum(row["cropBox"] is not None for row in frames),
                seconds=perf_counter()-started)


def prepare(args):
    verify(args.dataset)
    if args.threads < 1:
        raise ValueError("Set a positive CPU thread count")
    shard, shards = getattr(args,"shard",0),getattr(args,"shards",1)
    seal = getattr(args,"seal",False)
    if not 0 <= shard < shards or (seal and (shard or shards != 1)):
        raise ValueError("Use a zero-based shard index smaller than the shard count, or seal the whole cache")
    manifest = check_bundle(args.bundle)
    catalog = read_json(args.dataset/"metadata/catalog.json")
    references = {row["videoId"]:row for row in read_json(args.calibration)["recordings"]}
    agenda = {row["videoId"]:row["frames"] for row in read_json(args.dataset/"metadata/annotation-plan.json")["recordings"]}
    groups = defaultdict(dict)
    for row in manifest["samples"]:
        groups[row["videoId"]][row["frameIndex"]] = row
    if set(references) != set(groups) or set(agenda) != set(groups):
        raise ValueError("The 20 calibration references and the frozen development recordings must match")
    args.output.mkdir(parents=True,exist_ok=True)
    header,index = (args.output/name for name in ("policy.json","index.json"))
    if index.exists():
        raise FileExistsError(index)
    cv.setNumThreads(1)
    torch.set_num_threads(args.threads)
    engine = load_detector(args.models)
    app, _, weights = engine
    intake_sha = sha256(args.dataset/"dataset_manifest.json")
    policy = dict(kind="oft-native-wistar-detector-crops",intakeSha256=intake_sha,
                  coordinateSpace="original_display_pixels",detectorSha256=weights,threshold=app["DETECTOR_THRESHOLD"],
                  sourceBundleSha256=sha256(args.bundle/"bundle.json"),calibrationSha256=sha256(args.calibration),
                  processing="Existing arena mask and strict in-arena center. ArenaRegistration projects the floor and rim to native pixels. Independent detector selection per frame.",
                  partiallyOutsideArena="Run detection within the intersection of the tracked enclosure and the image.",
                  motionStep="Maximum displacement of tracked floor corners since the previous successfully registered adjacent sample.",
                  precisionMode=False,threads=args.threads,torch=str(torch.__version__),openCV=cv.__version__,
                  toolSha256=sha256(Path(__file__)),arenaCodeSha256=sha256(PYTHON_SOURCE/"arena.py"),
                  arenaMotionCodeSha256=sha256(PYTHON_SOURCE/"arena_motion.py"),
                  detectorSelectionCodeSha256=sha256(PYTHON_SOURCE/"hybrid/detector_wistar.py"),
                  detectorPipelineCodeSha256=sha256(PYTHON_SOURCE/"hybrid_pipeline.py"),
                  detectorWrapperSha256=sha256(Path(__file__).with_name("run_oft_development_benchmark.py")))
    if not header.exists():
        with TemporaryDirectory(dir=args.output,prefix="oft-arena-policy-") as temporary:
            ready = Path(temporary)/header.name
            write_json(ready,policy)
            try:
                header.hardlink_to(ready)
            except FileExistsError:
                pass
    if read_json(header) != policy:
        raise ValueError("The existing cache uses a different calibrated crop policy")
    priority = {name:i for i,name in enumerate(args.priority or [])}
    ordered = sorted(catalog["recordings"],key=lambda row:priority.get(row["filename"],len(priority)))
    policy_sha = sha256(header)
    results = []
    for recording in ordered[shard::shards]:
        video = recording["videoId"]
        target = args.output/(video+".json")
        if target.exists():
            result = read_json(target)
            if result["policySha256"]!=policy_sha or result["videoSha256"]!=recording["videoSha256"]:
                raise ValueError(f"Saved recording differs from the current crop policy: {video}")
        elif seal:
            raise FileNotFoundError(target)
        else:
            print(f"Calibrated detector: {recording['filename']}",flush=True)
            result = recording_crops(args,recording,agenda[video],groups[video],references[video],policy_sha,engine)
            with TemporaryDirectory(dir=args.output,prefix="oft-arena-") as work:
                stage = Path(work)/target.name
                write_json(stage,result)
                stage.rename(target)
        expected = [(frame["frameIndex"],frame["timestampSec"]) for frame in agenda[video]]
        actual = [(frame["frameIndex"],frame["timestampSec"]) for frame in result["frames"]]
        if (result["videoId"] != video or result["dimensions"] != [recording["width"],recording["height"]]
                or actual != expected or result["usable_crops"] != sum(frame["cropBox"] is not None for frame in result["frames"])):
            raise ValueError(f"Saved crop records differ from the frozen frame inventory: {video}")
        results.append(dict(videoId=video,sha256=sha256(target),frames=len(result["frames"]),usable_crops=result["usable_crops"]))
        print(f"Saved {recording['filename']}: {result['usable_crops']} in-arena detections",flush=True)
    if shards == 1:
        with TemporaryDirectory(dir=args.output,prefix="oft-arena-index-") as temporary:
            ready = Path(temporary)/index.name
            write_json(ready,dict(policySha256=policy_sha,intakeSha256=intake_sha,recordings=results))
            ready.rename(index)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset","bundle","calibration","models","output"):
        parser.add_argument(f"--{name}",type=Path,required=True)
    parser.add_argument("--threads",type=int,default=4)
    parser.add_argument("--priority",action="append",metavar="FILENAME")
    parser.add_argument("--shards",type=int,default=1,help="Process one of N disjoint recording groups")
    parser.add_argument("--shard",type=int,default=0,help="Zero-based recording group to process")
    parser.add_argument("--seal",action="store_true",help="Verify all completed groups and publish the cache index")
    prepare(parser.parse_args())

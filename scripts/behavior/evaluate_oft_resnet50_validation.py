"""Evaluate raw anatomical predictions on a frozen OFT validation bundle, one CPU process per model."""

import argparse
from collections import defaultdict
from importlib.metadata import version
import math
from pathlib import Path
from time import perf_counter, process_time

import cv2 as cv
import numpy as np
import torch

from consolidate_oft_review import POINTS, read_json, write_csv
from oft_dataset_registry import read_csv, sha256, write_json
from oft_onnx_runtime_probe import peak_resident_bytes
from oft_resnet50_learning_curve import check_bundle
from run_oft_development_benchmark import accuracy, load_hrnet, matched_orientation, orientation, p95, run_hrnet, run_wistar
import wistar_lab

METHOD_NAMES = {"resnet50":"DeepLabCut ResNet-50", "hrnet":"Wistar HRNet", "wistar":"Wistar Lab V1"}
ACCEPTANCE_POLICY = "Predeclared score threshold and finite coordinates within the original image"


def load_learned_checkpoint(run, actual_bundle_sha):
    import yaml
    from deeplabcut.pose_estimation_pytorch.models import PoseModel
    from oft_anatomy_lab import NativeCrop

    provenance = read_json(run/"report.json")
    config_file = run/"pose-config.yaml"
    checkpoint = run/"best.pt"
    if (provenance["bundleSha256"] != actual_bundle_sha or sha256(config_file) != provenance["configSha256"]
            or sha256(checkpoint) != provenance["checkpointSha256"]):
        raise ValueError("The checkpoint, its config or its validation bundle differs from the training record")
    config = yaml.safe_load(config_file.read_bytes())
    if tuple(config["metadata"]["bodyparts"]) != POINTS:
        raise ValueError("Unexpected ResNet-50 anatomical definition")
    model = PoseModel.build(config["model"]).eval()
    weights = torch.load(checkpoint, map_location="cpu", weights_only=True)
    model.load_state_dict(weights["model"], strict=True)
    return model, NativeCrop(config), provenance


def learned(run, actual_bundle_sha):
    model, crop, provenance = load_learned_checkpoint(run, actual_bundle_sha)
    def predict(image, box, dimensions):
        sample, offset, scale = crop(image,box)
        values = model.get_predictions(model(sample.unsqueeze(0)))["bodypart"]["poses"]
        values = values.reshape(len(POINTS),3).cpu().numpy()
        result = {}
        for name,(u,v,score) in zip(POINTS, values, strict=True):
            x,y = np.array((u,v))*scale+offset
            if all(map(math.isfinite,(x,y,score))):
                result[name] = (float(x),float(y),float(score))
        return result

    return predict,dict(checkpointSha256=provenance["checkpointSha256"],configSha256=provenance["configSha256"],
                        threshold=provenance["threshold"],preprocessing="DeepLabCut native RGB top-down crop")


def inference(args, bundle_sha):
    if args.method=="resnet50":
        return learned(args.model,bundle_sha)
    if args.method=="hrnet":
        engine = load_hrnet(args.model,"cpu",1,args.threads)
        return (lambda image,box,dims: run_hrnet(engine,image,box,dims,raw=True)), dict(engine=engine[3],threshold=.60,
            preprocessing="Published DeepLabCut HRNet native RGB top-down crop")
    model = wistar_lab.Runtime(args.model,threads=args.threads)

    def predict(image,box,dims):
        return {name:values[:3] for name,values in
                run_wistar(model,image,dict(zip(("x","y","width","height"),box)),dims).items()}

    return predict,dict(
        checkpointSha256=model.digest,onnxruntime=model.ort.__version__,threshold=wistar_lab.GATE,
        preprocessing="Wistar Lab native RGB square search window from the same body box")


def direction(rows, front, rear):
    landmarks = defaultdict(dict)
    for row in rows:
        if row["landmark"] in {front,rear}:
            landmarks[row["video_id"],row["frame_index"]][row["landmark"]] = row
    angles = []
    observable = 0
    for pair in landmarks.values():
        a,b = pair[front],pair[rear]
        if a["visibility"] != "visible" or b["visibility"] != "visible":
            continue
        tx,ty = a["reference_x"]-b["reference_x"],a["reference_y"]-b["reference_y"]
        if tx==ty==0:
            continue
        observable += 1
        if a["accepted"] and b["accepted"]:
            px,py = a["x"]-b["x"],a["y"]-b["y"]
            if px or py:
                delta = math.degrees(math.atan2(py,px)-math.atan2(ty,tx))
                angles.append(abs((delta+180)%360-180))
    return dict(vector=f"{rear} to {front}", observable=observable, predicted=len(angles),
                median_deg=float(np.median(angles)) if angles else None,p95_deg=p95(angles),
                within30deg_all=sum(x<=30 for x in angles)/observable if observable else None)


def evaluate(args):
    if args.output.exists() or args.threads < 1:
        raise ValueError("Use a new output directory and a positive thread count")
    bundle = check_bundle(args.bundle)
    bundle_sha = sha256(args.bundle/"bundle.json")
    cv.setNumThreads(1)
    torch.set_num_threads(args.threads)
    peak_before = peak_resident_bytes()
    wall = perf_counter()
    predict,model = inference(args,bundle_sha)
    load_time = perf_counter()-wall
    localization, times = [], []
    with torch.inference_mode():
        for sample in bundle["samples"]:
            if sample["split"]!="validation":
                continue
            identity = dict(video_id=sample["videoId"],animal_id=sample["animalId"],session_id=sample["sessionId"],
                            frame_index=sample["frameIndex"],timestamp_sec=sample["timestampSec"],method=args.method)
            reference = sample["landmarks"]
            hs,ts = [reference[name] for name in ("head_midpoint","tail_base")]
            scale = math.dist((hs["xPx"],hs["yPx"]),(ts["xPx"],ts["yPx"])) if (
                hs["state"] == ts["state"] == "visible") else None
            found = {}
            if sample["image"]:
                image_file = args.bundle/sample["image"]
                if sha256(image_file)!=sample["imageSha256"]:
                    raise ValueError(f"The validation image changed: {sample['image']}")
                image = cv.imread(str(image_file),cv.IMREAD_COLOR)
                if image is None or image.shape[1::-1]!=tuple(sample["dimensions"]):
                    raise ValueError(f"Wrong original image dimensions: {sample['image']}")
                wall,cpu = perf_counter(),process_time()
                found = predict(image,sample["cropBox"],sample["dimensions"])
                times.append(dict(**identity,wall_seconds=perf_counter()-wall,cpu_seconds=process_time()-cpu))
            for point in POINTS:
                truth = reference[point]
                visibility = "not_visible" if truth["state"]=="not_in_frame" else truth["state"]
                x,y,score = found.get(point,(None,None,None))
                width,height = sample["dimensions"]
                accepted = score is not None and model["threshold"] <= score <= 1 and 0 <= x < width and 0 <= y < height
                error = math.dist((x,y),(truth["xPx"],truth["yPx"])) if accepted and visibility=="visible" else None
                localization.append(dict(**identity,landmark=point,visibility=visibility,
                    supported_landmark=args.method!="wistar" or point in wistar_lab.POINTS,
                    x=x,y=y,score=score,accepted=bool(accepted),reference_x=truth["xPx"],reference_y=truth["yPx"],
                    normalization_px=scale,error_px=error))
    peak = peak_resident_bytes()
    per_point,by_scope = defaultdict(list),defaultdict(list)
    for row in localization:
        for scope in ("pooled","animal/"+row["animal_id"],"video/"+row["video_id"]):
            per_point[scope,row["landmark"]].append(row)
            by_scope[scope].append(row)
    output = args.output
    output.mkdir(parents=True,exist_ok=False)
    write_csv(output/"raw_validation_predictions.csv",tuple(localization[0]),localization)
    write_csv(output/"cpu_timing.csv",tuple(times[0]) if times else ("method","cpu_seconds","wall_seconds"),times)
    write_json(output/"report.json",dict(kind="oft-raw-validation", partition="validation",method=args.method,
        modelName=METHOD_NAMES[args.method],bundleSha256=bundle_sha,model=model,threads=args.threads,
        acceptancePolicy=ACCEPTANCE_POLICY,
        cropSource=bundle.get("cropSource"),runtime=dict(torch=torch.__version__,opencv=cv.__version__,dlc=version("deeplabcut")),
        localization=[dict(group=scope,landmark=point,supported=rows[0]["supported_landmark"],**accuracy(rows),
                           visibilityEmission={state:dict(frames=sum(r["visibility"]==state for r in rows),
                               emitted=sum(r["visibility"]==state and r["accepted"] for r in rows))
                               for state in ("visible","occluded","not_visible","uncertain")})
                      for (scope,point),rows in per_point.items()],
        direction=[dict(group=scope,headTail=orientation(rows),head=direction(rows,"nose","neck"),
                        body=direction(rows,"neck","tail_base")) for scope,rows in by_scope.items()],
        performance=dict(framesPredicted=len(times),loadingSeconds=load_time,peakResidentBytes=peak,
            peakResidentBeforeModelBytes=peak_before,inferenceWallSeconds=sum(t["wall_seconds"] for t in times),
            inferenceCpuSeconds=sum(t["cpu_seconds"] for t in times),
            timingScope="One CPU process. Model preprocessing and inference, excluding image decoding and hash I/O.")))


def compare(args):
    reports, data = [], {}
    for run in args.run:
        report = read_json(run/"report.json")
        method = report["method"]
        if method in data or report.get("kind")!="oft-raw-validation" or report.get("partition")!="validation":
            raise ValueError("Use distinct raw validation reports")
        reports.append(report)
        rows = read_csv(run/"raw_validation_predictions.csv")
        parsed = []
        for row in rows:
            row["frame_index"] = int(row["frame_index"])
            row["accepted"] = row["accepted"]=="True"
            row["supported_landmark"] = row["supported_landmark"]=="True"
            for key in ("score","normalization_px","reference_x","reference_y","error_px","x","y"):
                row[key] = float(row[key]) if row[key] else None
            parsed.append(row)
        data[method] = parsed
    if len(reports)<2 or len({(r["bundleSha256"],r["threads"],r.get("acceptancePolicy")) for r in reports})!=1:
        raise ValueError("Comparable runs require the same validation bundle and CPU thread count")
    def identities(rows):
        return {(row["video_id"],row["frame_index"],row["landmark"]) for row in rows}
    if any(identities(rows)!=identities(reports_rows) for rows in data.values() for reports_rows in data.values()):
        raise ValueError("Validation frames or landmarks differ among methods")
    contrasts = []
    for first in data:
        for second in data:
            if first>=second:
                continue
            for point in POINTS:
                pool = [{(r["video_id"],r["frame_index"]):r for r in data[method] if r["landmark"]==point
                         and r["supported_landmark"] and r["visibility"]=="visible"} for method in (first,second)]
                common = sorted(pool[0].keys() & pool[1].keys())
                if not common:
                    continue
                paired = [key for key in common if all(p[key]["accepted"] for p in pool)]
                contrasts.append(dict(first=first, second=second, landmark=point, visible=len(common), paired=len(paired),
                    all_observable=[accuracy([p[k] for k in common]) for p in pool],
                    matched_predictions=[accuracy([p[k] for k in paired]) for p in pool]))
    orientation_aliases={"resnet50":"A","hrnet":"B","wistar":"D"}
    orientation_rows = [dict(row,method=orientation_aliases[key]) for key,rows in data.items() for row in rows]
    direction_comparison = matched_orientation(orientation_rows,{orientation_aliases[key] for key in data})
    names = {value:key for key,value in orientation_aliases.items()}
    for entry in direction_comparison:
        for key in ("first","second"):
            entry[key] = names[entry[key]]
    write_json(args.output,dict(partition="validation",bundleSha256=reports[0]["bundleSha256"],
        candidates=reports,localizationContrasts=contrasts,orientationContrasts=direction_comparison))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command",required=True)
    evaluate_cli = sub.add_parser("evaluate")
    evaluate_cli.add_argument("--method",choices=tuple(METHOD_NAMES),required=True)
    evaluate_cli.add_argument("--threads",type=int,default=4)
    for name in ("bundle","model","output"):
        evaluate_cli.add_argument(f"--{name}",type=Path,required=True)
    compare_cli = sub.add_parser("compare")
    compare_cli.add_argument("--run",type=Path,action="append",required=True)
    compare_cli.add_argument("--output",type=Path,required=True)
    args = cli.parse_args()
    (evaluate if args.command=="evaluate" else compare)(args)


if __name__ == "__main__":
    main()

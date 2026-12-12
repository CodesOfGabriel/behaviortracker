"""Verify a complete OFT learning curve and its matched raw validation comparison."""

import argparse
import math
from pathlib import Path

from consolidate_oft_review import read_json
from oft_dataset_registry import sha256, write_json
from oft_resnet50_learning_curve import INITIAL, check_bundle, learning_sizes


MATCH_FIELDS = ("availableTrainingFrames","availableSizes","bundleSha256","configSha256","splitsSha256",
                "initializationSha256","trainerSha256","lossCodeSha256","runtime","device","cuda","seed","subsetSeed",
                "threshold","epochs","learningRate","batchSize","threads","validationFrames","validationCroppedFrames")


def verify_run(path, bundle_sha, bundle, train, validation):
    record = path/"report.json"
    run = read_json(record)
    size = run["size"]
    samples = [tuple(row) for row in run["samples"]]
    history = run["history"]
    cropped = sum(row["cropBox"] is not None for row in validation)
    if (run["model"] != "dlc_resnet50" or run["bundleSha256"] != bundle_sha
            or run["splitsSha256"] != bundle["splitsSha256"] or run["initializationSha256"] != INITIAL["sha256"]
            or run["validationFrames"] != len(validation) or run["validationCroppedFrames"] != cropped
            or run["configSha256"] != sha256(path/"pose-config.yaml")
            or run["checkpointSha256"] != sha256(path/"best.pt")
            or len(samples) != size or len(set(samples)) != size or not set(samples) <= train):
        raise ValueError(f"Frozen data, recordings or checkpoint differ in {path.name}")
    animals = {row["animalId"] for row in validation}
    if (run["epochs"] < 1 or [row["epoch"] for row in history] != list(range(1,run["epochs"]+1))
            or any(not math.isfinite(row["loss"]) or not 0 <= row["validation_macro_pck10"] <= 1
                   or set(row["validation_coverage"]) != animals
                   or not all(0 <= value <= 1 for value in row["validation_coverage"].values()) for row in history)):
        raise ValueError(f"Incomplete learning curve or changed validation animals in {path.name}")
    best = max(history,key=lambda row:row["validation_macro_pck10"])
    if (best["epoch"] != run["selectedEpoch"] or best["validation_macro_pck10"] != run["bestValidationMacroPck10"]):
        raise ValueError(f"The selected checkpoint disagrees with the validation curve in {path.name}")
    return run,sha256(record)


def summarize(bundle_path, paths, comparison_path):
    bundle = check_bundle(bundle_path)
    bundle_sha = sha256(bundle_path/"bundle.json")
    train = {(row["videoId"],row["frameIndex"]) for row in bundle["samples"] if row["split"]=="train" and row["cropBox"]}
    validation = [row for row in bundle["samples"] if row["split"]=="validation"]
    runs = sorted((verify_run(path,bundle_sha,bundle,train,validation) for path in paths),key=lambda item:item[0]["size"])
    first = runs[0][0]
    sizes = learning_sizes(first["availableTrainingFrames"])
    if (first["availableSizes"] != sizes or first["availableTrainingFrames"] > len(train)
            or [run["size"] for run,_ in runs] != sizes):
        raise ValueError("The declared nested training sizes do not form a complete learning curve")
    largest = runs[-1][0]["samples"]
    if any(run["samples"] != largest[:run["size"]] or any(run[key]!=first[key] for key in MATCH_FIELDS) for run,_ in runs):
        raise ValueError("The runs use different settings or are not prefixes of the same training set")
    selected = max((run for run,_ in runs),key=lambda run:run["bestValidationMacroPck10"])
    comparison = read_json(comparison_path)
    candidates = {row["method"]:row for row in comparison["candidates"]}
    if (comparison["partition"] != "validation" or comparison["bundleSha256"] != bundle_sha
            or len(comparison["candidates"]) != 3 or set(candidates) != {"resnet50","hrnet","wistar"}
            or len({(row["threads"],row["acceptancePolicy"]) for row in candidates.values()}) != 1
            or any(row["bundleSha256"] != bundle_sha or row["kind"] != "oft-raw-validation" or row["partition"] != "validation"
                   or row["performance"]["framesPredicted"] != first["validationCroppedFrames"] for row in candidates.values())
            or candidates["resnet50"]["model"]["checkpointSha256"] != selected["checkpointSha256"]):
        raise ValueError("The comparison must use the selected checkpoint and all three models on the same validation frames")
    cohorts = {split:dict(frames=sum(row["split"]==split for row in bundle["samples"]),
                          animals=len({row["animalId"] for row in bundle["samples"] if row["split"]==split}))
               for split in ("train","validation")}
    return dict(kind="oft-development-learning-curve",evaluationMode=bundle.get("evaluationMode"),bundleSha256=bundle_sha,
                splitsSha256=bundle["splitsSha256"],cohorts=cohorts,settings={key:first[key] for key in MATCH_FIELDS},
                runs=[dict(size=run["size"],history=run["history"],selectedEpoch=run["selectedEpoch"],
                           bestValidationMacroPck10=run["bestValidationMacroPck10"],reportSha256=digest,
                           checkpointSha256=run["checkpointSha256"]) for run,digest in runs],
                selection=dict(size=selected["size"],checkpointSha256=selected["checkpointSha256"],
                               metric="Animal-macro validation PCK at 10 original pixels; ties favor the smaller run"),
                comparisonSha256=sha256(comparison_path),rawValidationComparison=comparison)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--bundle",type=Path,required=True)
    cli.add_argument("--run",type=Path,action="append",required=True)
    cli.add_argument("--comparison",type=Path,required=True)
    cli.add_argument("--output",type=Path,required=True)
    args = cli.parse_args()
    write_json(args.output,summarize(args.bundle,args.run,args.comparison))

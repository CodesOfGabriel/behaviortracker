"""Combine verified OFT diagnostic arms and compare matched prediction coverage."""

import argparse
from collections import defaultdict
from pathlib import Path

from consolidate_oft_review import read_json, verify
from oft_dataset_registry import read_csv, reviewed_rows, sha256, write_json
from run_oft_development_benchmark import accuracy, comparisons, matched_orientation, orientation


def summarize(dataset, directories, output, confirmed_identities=None):
    verify(dataset)
    dataset_hash = sha256(dataset/"dataset_manifest.json")
    animals = {}
    if confirmed_identities:
        catalog = read_json(dataset/"metadata/catalog.json")
        animals = {row["video_id"]: row["animal_id"]
                   for row in reviewed_rows(catalog, confirmed_identities, require_condition=False)}
    predictions, timed, sources, methods = [], [], [], {}
    tracking = {}
    for folder in directories:
        path = folder/"report.json"
        report = read_json(path)
        if report["intakeManifestSha256"] != dataset_hash or methods.keys() & report["methods"].keys():
            raise ValueError("Diagnostic reports use different data or repeat a method")
        for row in report["runs"]:
            identity = tuple(row[key] for key in ("videoSha256","trackingSamplesSha256","trackingRequestSha256"))
            if tracking.setdefault(row["videoId"], identity) != identity:
                raise ValueError("Diagnostic reports do not share the same tracking runs")
        methods.update(report["methods"])
        sources.append(dict(path=str(path), sha256=sha256(path), tables={
            file.name:sha256(file) for file in (folder/"geometry_predictions.csv",folder/"raw_neural_predictions.csv",
                                               folder/"cpu_timing.csv") if file.exists()}))
        timed.extend(report["performance"])
        for file in (folder/"geometry_predictions.csv",folder/"raw_neural_predictions.csv"):
            if not file.exists():
                continue
            for row in read_csv(file):
                if row["method"] not in report["methods"]:
                    raise ValueError("Prediction row does not match its diagnostic report")
                for key in ("score", "x", "y", "reference_x", "reference_y", "normalization_px", "error_px"):
                    row[key] = float(row[key]) if row[key] else None
                for key in ("accepted","supported_landmark"):
                    row[key] = row[key] == "True"
                row["frame_index"] = int(row["frame_index"])
                predictions.append(row)
    spatial, angles, failures = defaultdict(list), defaultdict(list), defaultdict(list)
    for row in predictions:
        method, landmark = row["method"], row["landmark"]
        groups = ["pooled", f"video/{row['filename']}"]
        if row["video_id"] in animals:
            groups.append(f"animal/{animals[row['video_id']]}")
        for group in groups:
            spatial[method,group,landmark].append(row)
            angles[method,group].append(row)
        if row["accepted"] and row["error_px"] is not None:
            failures[method,landmark].append(row)
    write_json(output, dict(studyStatus="development_single_observer", methods=methods, inputReports=sources,
        intakeManifestSha256=dataset_hash, animalIdentitiesConfirmed=bool(animals),
        experimentCroppedEvaluation=("Human-verified boxes supplied" if {"C","E"} & methods.keys()
                                     else "C and E await human-verified boxes"),
        localization=[dict(method=method,group=group,landmark=name,supported=rows[0]["supported_landmark"],
                           **accuracy(rows)) for (method,group,name),rows in spatial.items()],
        orientations=[dict(method=method,group=group,**orientation(rows)) for (method,group),rows in angles.items()],
        matchedComparisons=comparisons(predictions), matchedOrientation=matched_orientation(predictions, methods), cpuTime=timed,
        largestErrors=[dict(method=method,landmark=point,rows=sorted(rows,key=lambda row:row["error_px"],reverse=True)[:3])
                       for (method,point),rows in failures.items()]))


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--dataset",type=Path,required=True)
    cli.add_argument("--run",type=Path,action="append",required=True)
    cli.add_argument("--output",type=Path,required=True)
    cli.add_argument("--confirmed-identities",type=Path)
    args = cli.parse_args()
    summarize(args.dataset,args.run,args.output,args.confirmed_identities)


if __name__ == "__main__":
    main()

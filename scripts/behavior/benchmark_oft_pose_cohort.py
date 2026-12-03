"""Compare held-out Open Field pose runs by recording, animal and landmark."""

import argparse
from collections import defaultdict
from dataclasses import dataclass
from itertools import combinations
import math
from pathlib import Path
from statistics import mean
from tempfile import TemporaryDirectory

from compare_oft_anatomy import PTS_TOLERANCE_SECONDS
from evaluate_oft_pose import evaluate, load_run, paired_spatial, read_approved, write_csv
from freeze_oft_pose_test import verify as verify_test_plan
from oft_dataset_registry import sha256, write_json
from oft_pose_cohort import confirmed_labels, load_cohort, read_json


# Includes aggregation and candidate eligibility for the frozen comparison.
def benchmark_policy():
    path = Path(__file__).resolve()
    return dict(benchmarkSha256=sha256(path), evaluatorSha256=sha256(path.with_name("evaluate_oft_pose.py")),
                spatialPolicySha256=sha256(path.parents[2]/"src-tauri/python/hybrid/pose_refinement.py"))


@dataclass(frozen=True)
class Candidate:
    name: str
    root: Path
    threshold: float


def ratio(numerator, denominator):
    return numerator/denominator if denominator else None


def group_rows(rows, keys):
    grouped = defaultdict(list)
    for row in rows:
        grouped[tuple(row[key] for key in keys)].append(row)
    return [(dict(zip(keys, values)), group) for values, group in sorted(grouped.items())]


def animal_points(rows):
    counts = ("frames", "emitted", "human_visible", "scored", "pck10_hits", "pck_body10_hits",
              "human_occluded", "emitted_occluded", "human_not_visible", "emitted_not_visible", "human_uncertain")
    report = []
    for info, group in group_rows(rows, ("candidate", "animal_id", "landmark")):
        total = {key: sum(row[key] for row in group) for key in counts}
        n, visible = total["scored"], total["human_visible"]
        error_sum = sum(row["mae_px"]*row["scored"] for row in group if row["scored"])
        squared = sum(row["rmse_px"]**2*row["scored"] for row in group if row["scored"])
        report.append(dict(**info, **total, recordings=len(group), visible_coverage=ratio(n, visible),
            mae_px=ratio(error_sum, n), rmse_px=math.sqrt(squared/n) if n else None,
            pck10=ratio(total["pck10_hits"], visible), pck_body10=ratio(total["pck_body10_hits"], visible),
            occluded_emission=ratio(total["emitted_occluded"], total["human_occluded"]),
            outside_emission=ratio(total["emitted_not_visible"], total["human_not_visible"])))
    return report


def aggregate_orientation(rows):
    report = []
    for info, group in group_rows(rows, ("candidate", "animal_id")):
        visible = sum(row["both_human_visible"] for row in group)
        comparable = sum(row["comparable"] for row in group)
        swaps = sum(row["swaps"] or 0 for row in group)
        report.append(dict(**info, both_human_visible=visible, comparable=comparable, swaps=swaps if comparable else None,
                           orientation_coverage=ratio(comparable, visible), swap_fraction=ratio(swaps, comparable)))
    return report


def paired_animals(rows):
    report = []
    for info, group in group_rows(rows, ("first", "second", "animal_id", "landmark")):
        rows_with_pairs = [row for row in group if row["paired"]]
        n = sum(row["paired"] for row in rows_with_pairs)
        visible = sum(row["human_visible"] for row in group)
        report.append(dict(**info, human_visible=visible, paired=n, paired_coverage=ratio(n, visible),
            first_mae_px=ratio(sum(row["first_error_px"] for row in rows_with_pairs), n),
            second_mae_px=ratio(sum(row["second_error_px"] for row in rows_with_pairs), n),
            second_minus_first_mae_px=ratio(sum(row["change_px"] for row in rows_with_pairs), n)))
    return report


def macro(rows, grouping, metrics):
    report = []
    for info, group in group_rows(rows, grouping):
        estimates = {}
        for metric in metrics:
            values = [row[metric] for row in group if row[metric] is not None]
            estimates[metric] = dict(mean=mean(values) if values else None, animals=len(values))
        report.append(dict(**info, animals_total=len(group), metrics=estimates))
    return report


def checked_candidate_run(candidate, recording, partition, dataset_sha, splits_sha):
    directory = candidate.root/recording.video_id
    report, targets, crops, rows, source = load_run(directory)
    expected = {frame["frameIndex"]: frame["timestampSec"] for frame in recording.frames}
    if (report.get("videoId") != recording.video_id or report.get("videoSha256") != recording.info["videoSha256"]
            or report.get("manifestSha256") != dataset_sha or report.get("splitsSha256") != splits_sha
            or report.get("partition") != partition or tuple(report["dimensions"]) != recording.dimensions
            or not report.get("trackingSamplesSha256") or set(targets) != set(expected)
            or any(abs(targets[index]-expected[index]) > PTS_TOLERANCE_SECONDS for index in expected)):
        raise ValueError(f"Predições fora do dataset congelado: {candidate.name} / {recording.video_id}")
    return report, targets, crops, rows, source


def benchmark(dataset_path, catalog_path, splits_path, partition, candidates, output, test_plan=None):
    if output.exists():
        raise FileExistsError(output)
    if not candidates or len({item.name for item in candidates}) != len(candidates) or any(
        not item.name.strip() or not 0 <= item.threshold <= 1 for item in candidates
    ):
        raise ValueError("Informe candidatos com nomes distintos e limiares entre zero e um")
    if partition not in {"validation", "test"}:
        raise ValueError("O benchmark exige validação ou teste congelado")
    if (partition == "test") != (test_plan is not None):
        raise ValueError("Use --test-plan com a seleção congelada apenas na partição test")
    policy = benchmark_policy()
    recordings, splits_sha = load_cohort(dataset_path, catalog_path, splits_path, partition)
    dataset_sha = sha256(dataset_path)
    frozen = read_json(splits_path)["videos"]
    train = {video for video, split in frozen.items() if split == "train"}
    evaluation_ids = {rec.video_id for rec in recordings}
    sources, runtimes, declared = [], [], {}
    for candidate in candidates:
        path = candidate.root/"report.json"
        root = read_json(path)
        recorded = root.get("predictions", root.get("recordings", []))
        if len(recorded) != len(evaluation_ids) or {item["videoId"] for item in recorded} != evaluation_ids:
            raise ValueError(f"Execução sem o conjunto congelado completo: {candidate.name}")
        training = set(root.get("checkpointTrainingVideoIds") or [])
        if (root.get("checkpointSha256") and not training) or not training <= train:
            raise ValueError(f"Checkpoint sem comprovação de treino restrito à partição train: {candidate.name}")
        declared[candidate.name] = {item["videoId"]: item for item in recorded}
        first_recording = recorded[0]
        common_fields = ("model", "modelSha256", "configSha256", "preprocessing", "onnxruntime", "device", "threads", "batchSize")
        if any(any(item.get(key) != first_recording.get(key) for key in common_fields) for item in recorded[1:]):
            raise ValueError(f"Pesos ou runtime diferentes entre gravações do mesmo candidato: {candidate.name}")
        if root.get("paritySha256") and any(item.get("confidenceThreshold") != candidate.threshold for item in recorded):
            raise ValueError(f"O limiar do benchmark difere do limiar verificado na paridade ONNX: {candidate.name}")
        sources.append(dict(candidate=candidate.name, threshold=candidate.threshold, reportSha256=sha256(path),
                            model=root.get("architecture", first_recording.get("model")),
                            checkpointSha256=root.get("checkpointSha256"), modelSha256=first_recording.get("modelSha256"),
                            initializationSha256=root.get("initializationSha256"), configSha256=root.get("configSha256"),
                            preprocessing=first_recording.get("preprocessing"),
                            runtimeVersion=root.get("torch", first_recording.get("onnxruntime")),
                            preprocessingRuntime=root.get("preprocessingRuntime",
                                {key: root[key] for key in ("deeplabcut", "opencv", "numpy") if key in root}),
                            modelBytes=root.get("modelBytes"), runtimePeakResidentBytes=root.get("runtimePeakResidentBytes"),
                            device=root.get("device", first_recording.get("device")),
                            threads=root.get("threads", first_recording.get("threads")),
                            batchSize=root.get("batchSize", first_recording.get("batchSize")), trainingVideoIds=sorted(training)))

    preregistration = verify_test_plan(test_plan, splits_sha, policy, sources) if test_plan else {}
    video_points, video_orientation, paired, files = [], [], [], []
    for rec in recordings:
        labels, reference_hash = confirmed_labels(dataset_path, rec, read_approved)
        ident = dict(video_id=rec.video_id, animal_id=rec.info["animalId"], session_id=rec.info["sessionId"])
        shared = None
        raw = {}
        for candidate in candidates:
            report, targets, crops, rows, candidate_path = checked_candidate_run(candidate, rec, partition, dataset_sha, splits_sha)
            if report != declared[candidate.name][rec.video_id]:
                raise ValueError(f"Relatório por gravação difere da execução declarada: {candidate.name} / {rec.video_id}")
            origin = targets, crops, report["trackingSamplesSha256"]
            if shared is None:
                shared = origin
            elif shared != origin:
                raise ValueError(f"Quadros ou recortes diferentes entre os candidatos: {rec.video_id}")
            raw[candidate.name] = rows
            point_rows, orientation, _ = evaluate(rows, crops, rec.dimensions, labels, [candidate.threshold], 1., math.inf)
            video_points.extend(dict(**ident, candidate=candidate.name, **row) for row in point_rows)
            video_orientation.append(dict(**ident, candidate=candidate.name, **orientation[0]))
            files.append(dict(videoId=rec.video_id, candidate=candidate.name, referenceSha256=reference_hash,
                              candidatesSha256=sha256(candidate_path), cropsSha256=sha256(candidate_path.parent/"crops.csv"),
                              reportSha256=sha256(candidate_path.parent/"report.json"), trackingSamplesSha256=origin[2]))
            observations = sum(box is not None for box in crops.values())
            elapsed = report.get("forwardSeconds")
            if elapsed is not None and math.isfinite(elapsed) and elapsed >= 0:
                runtimes.append(dict(**ident, candidate=candidate.name, cropped_frames=observations, forward_seconds=elapsed,
                                     forward_ms_per_cropped_frame=ratio(1000*elapsed, observations)))

        for first, second in combinations(candidates, 2):
            pairs = paired_spatial(raw[first.name], raw[second.name], shared[1], labels, rec.dimensions,
                                   first.threshold, second.threshold)
            for point_row in point_rows:
                landmark = point_row["landmark"]
                scores = [item for item in pairs if item["landmark"] == landmark]
                paired.append(dict(**ident, first=first.name, second=second.name, landmark=landmark, paired=len(scores),
                                   human_visible=point_row["human_visible"],
                                   **{key: sum(item[key] for item in scores)
                                      for key in ("first_error_px", "second_error_px", "change_px")}))
    animals = animal_points(video_points)
    orientations = aggregate_orientation(video_orientation)
    pairs = paired_animals(paired)
    results = dict(schemaVersion=1, partition=partition, datasetSha256=dataset_sha, splitsSha256=splits_sha,
                   recordings=len(recordings), animals=len({rec.info["animalId"] for rec in recordings}),
                   candidates=sources, inputs=files, benchmarkPolicy=policy, **preregistration,
                   macroByLandmark=macro(animals, ("candidate", "landmark"),
                       ("visible_coverage", "mae_px", "rmse_px", "pck10", "pck_body10", "occluded_emission", "outside_emission")),
                   macroOrientation=macro(orientations, ("candidate",), ("orientation_coverage", "swap_fraction")),
                   macroPaired=macro(pairs, ("first", "second", "landmark"),
                       ("paired_coverage", "first_mae_px", "second_mae_px", "second_minus_first_mae_px")))
    tables = {"points-by-recording.csv": video_points, "points-by-animal.csv": animals,
              "orientation-by-animal.csv": orientations, "paired-by-animal.csv": pairs, "forward-timing.csv": runtimes}
    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="oft-pose-benchmark-", dir=output.parent) as temporary:
        destination = Path(temporary)/"benchmark"
        destination.mkdir()
        for name, rows in tables.items():
            if rows:
                write_csv(destination/name, rows, list(rows[0]))
        write_json(destination/"report.json", results)
        destination.rename(output)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset", "catalog", "splits", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--partition", choices=("validation", "test"), required=True)
    parser.add_argument("--test-plan", type=Path)
    parser.add_argument("--candidate", nargs=3, action="append", required=True, metavar=("NAME", "RUN_DIR", "THRESHOLD"))
    args = parser.parse_args()
    candidates = [Candidate(name, Path(root), float(threshold)) for name, root, threshold in args.candidate]
    benchmark(args.dataset, args.catalog, args.splits, args.partition, candidates, args.output, args.test_plan)


if __name__ == "__main__":
    main()

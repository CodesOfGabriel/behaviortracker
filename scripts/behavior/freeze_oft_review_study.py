"""Freeze an OFT development release after identity confirmation and blind QC."""

import argparse
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from consolidate_oft_review import POINTS, audited_rows, read_json, verify, write_csv
from oft_dataset_registry import PARTITIONS, annotation_frame, assign_splits, reviewed_rows, sha256, write_json


def exploratory_labels(args, plan, gaps):
    from oft_adjudication import inputs

    hashes, first, _, _, _, flags, archived_gaps = inputs(args.dataset)
    if sha256(args.qc_agreement) != hashes["agreement"] or gaps != archived_gaps:
        raise ValueError("The blind QC or missing-point records differ from the archived intake")
    annotations = first["annotations"]
    planned = {f'{row["videoId"]}:{frame["frameIndex"]}' for row in plan["recordings"] for frame in row["frames"]}
    excluded = planned - annotations.keys()
    masked = []
    missing_count = 0
    for gap in gaps:
        key = f'{gap["video_id"]}:{gap["frame_index"]}'
        if key not in excluded:
            for name in gap["missing_landmarks"]:
                masked.append(dict(frame=key, landmark=name, reason="missing_primary"))
                missing_count += 1
    for flag in flags["queue"]:
        key = f'{flag["videoId"]}:{flag["frameIndex"]}'
        name, reason = flag["landmark"], flag["kind"]
        if reason == "visibility_disagreement" or (reason == "localization_over_20px" and name == "mid_back"):
            masked.append(dict(frame=key, landmark=name, reason=reason))
    targets = {(item["frame"], item["landmark"]) for item in masked}
    if len(targets) != len(masked) or any(key not in annotations or name not in POINTS for key,name in targets):
        raise ValueError("The exploratory mask has duplicate or unrecognized landmarks")
    for key, name in targets:
        annotations[key]["points"][name] = dict(visibility="uncertain", xPx=None, yPx=None)
    if any(set(entry["points"]) != set(POINTS) for entry in annotations.values()):
        raise ValueError("An included frame is missing a canonical landmark state")
    policy = dict(kind="exploratory_automatic_masking", sourceHashes=hashes,
        derivedRevision="OFT-Dataset-v1.0.1-exploratory", inputFrames=len(planned), includedFrames=len(annotations),
        excludedFrames=[dict(frame=key, reason="no_original_annotations") for key in sorted(excluded)],
        partialFramesRetained=len(gaps)-len(excluded), missingPrimaryLandmarksMasked=missing_count,
        maskCounts=dict(Counter(item["reason"] for item in masked)), maskedLandmarks=masked,
        trainingTarget="Visible original landmarks inside the native model input. Uncertain, occluded and out-of-frame states carry no positional target.",
        validationReference="Original visible landmarks outside the automatic mask. Uncertain states are not localization references.",
        validationScope="Development by separate animals and recording sessions. Shared acquisition batch and historical model influence remain possible.")
    return first, policy, excluded


def freeze(args):
    intake = verify(args.dataset)
    metadata = args.dataset/"metadata"
    catalog_path = metadata/"catalog.json"
    catalog = read_json(catalog_path)
    lineage = {row["video_id"]: row for row in read_json(metadata/"lineage_audit.json")["recordings"]}
    for row in catalog["recordings"]:
        known = lineage[row["videoId"]]
        if known["prior_use"] == "development":
            row["knownDevelopmentUse"] = [known["evidence"]]
    reviewed = reviewed_rows(catalog, args.review_confirmation, require_condition=False)
    exploratory_split = getattr(args, "provisional_split", None)
    external_test = getattr(args, "external_test", False) or bool(exploratory_split)
    assignments = assign_splits(reviewed, args.split_seed, external_test=external_test)
    evaluation_mode = "external_test_pending" if external_test else "internal_test_reserved"
    qc = read_json(args.qc_agreement)
    if (qc.get("firstSha256") != intake["reviewSha256"]
            or qc.get("observerStatus") not in {"distinct_annotator_ids", "distinct_observer_confirmed"}
            or qc.get("secondObserverCompleteLandmarkFrames") != qc.get("sampleFrames")
            or qc.get("sampleFrames", 0) < 100 or not qc.get("secondSha256")):
        raise ValueError("The sampled blind second-observer review must be complete")
    if sha256(args.html) != intake["originalHtmlSha256"] or sha256(args.original_plan) != intake["originalPlanSha256"]:
        raise ValueError("The original sample plan or review HTML has changed")
    if args.custodian_output.exists():
        raise FileExistsError(args.custodian_output)
    if exploratory_split:
        draft = read_json(exploratory_split)
        if draft["test"] != evaluation_mode or draft["seed"] != args.split_seed or draft["videos"] != assignments:
            raise ValueError("The confirmed recording identities do not reproduce the approved provisional split")
        plan, _, _, _, gaps = audited_rows(args.original_plan, catalog_path, args.dataset/"annotations/original_review.json",
                                          args.html, args.videos)
        derived, label_policy, excluded = exploratory_labels(args, plan, gaps)
        for row in catalog["recordings"]:
            if row.get("cameraMetadata", {}).get("creation_time", "").startswith("2026-11-23T"):
                row["acquisitionBatch"] = "2026-11-23"
        label_policy["approvedProvisionalSplitSha256"] = sha256(exploratory_split)
    else:
        decision = read_json(args.adjudication)
        if (not decision.get("reviewedBy","").strip() or not decision.get("definitionReview","").strip()
                or decision.get("qcReportSha256") != sha256(args.qc_agreement)
                or decision.get("finalReviewSha256") != sha256(args.final_review)):
            raise ValueError("Record the laboratory decision on anatomical definitions and the final annotations")
        plan, _, _, _, gaps = audited_rows(args.original_plan, catalog_path, args.final_review, args.html, args.videos)
        if gaps:
            raise ValueError(f"The final annotations still contain missing states in {len(gaps)} frames")
        excluded = set()
    by_id = {row["video_id"]: row for row in reviewed}
    clocks = {row["videoId"]: row["timestampsSec"] for row in catalog["recordings"]}
    for row in plan["recordings"]:
        video_id = row["videoId"]
        row.update(animalId=by_id[video_id]["animal_id"], partition=assignments[video_id], clips=[],
                   frames=[annotation_frame(clocks[video_id], item["frameIndex"]) for item in row["frames"]
                           if f'{video_id}:{item["frameIndex"]}' not in excluded])
    args.custodian_output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.custodian_output.parent, prefix="oft-freeze-") as temp:
        out = Path(temp)/"study"
        out.mkdir()
        (out/"splits").mkdir()
        write_json(out/"catalog.json", catalog)
        write_json(out/"annotation-plan.json", plan)
        write_json(out/"splits.json", dict(schemaVersion=1, seed=args.split_seed, recordings=reviewed, videos=assignments,
            policy="connected_animal_session_sha256_recording_origin", evaluationMode=evaluation_mode,
            catalogSha256=sha256(out/"catalog.json"),
            reviewSha256=sha256(args.review_confirmation), annotationPlanSha256=sha256(out/"annotation-plan.json")))
        for partition in PARTITIONS:
            records = [row for row in plan["recordings"] if row["partition"] == partition]
            write_json(out/"splits"/f"{partition}.json", dict(partition=partition, videos=[r["videoId"] for r in records],
                       frames=sum(len(r["frames"]) for r in records),
                       status="external_test_pending" if partition=="test" and external_test else "frozen"))
        for name in ("animal_id","session_id"):
            records = {}
            for row in reviewed:
                records.setdefault(row[name], set()).add(row["evidence"])
            write_csv(out/f"{name.split('_')[0]}s.csv", (name,"evidence"),
                      [{name:key, "evidence":" | ".join(sorted(value))} for key,value in sorted(records.items())])
        if exploratory_split:
            write_json(out/"final_review.json", derived)
            write_json(out/"label-policy.json", label_policy)
            label_provenance = dict(datasetRevision=label_policy["derivedRevision"], labelPolicySha256=sha256(out/"label-policy.json"))
        else:
            (out/"final_review.json").write_bytes(args.final_review.read_bytes())
            label_provenance = dict(datasetRevision=decision.get("datasetRevision"),
                                    adjudicationSha256=sha256(args.adjudication), reviewer=decision["reviewedBy"])
        write_json(out/"release.json", dict(dataset=intake["dataset"], **label_provenance,
            evaluationMode=evaluation_mode, intakeSha256=sha256(args.dataset/"dataset_manifest.json"),
            qcAgreementSha256=sha256(args.qc_agreement), originalReviewSha256=intake["reviewSha256"],
            allocation=dict(Counter(assignments.values())),
            files={p.relative_to(out).as_posix(): sha256(p) for p in sorted(out.rglob("*")) if p.is_file()}))
        out.rename(args.custodian_output)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    for name in ("dataset","review-confirmation","qc-agreement","original-plan",
                 "html","videos","custodian-output"):
        cli.add_argument(f"--{name}", type=Path, required=True)
    cli.add_argument("--adjudication", type=Path)
    cli.add_argument("--final-review", type=Path)
    cli.add_argument("--provisional-split", type=Path,
                     help="Use the approved development split with an automatic missing/disputed landmark mask.")
    cli.add_argument("--split-seed", type=int, default=42)
    cli.add_argument("--external-test", action="store_true",
                     help="Freeze train/validation now. Reserve independent testing for a later external cohort.")
    args = cli.parse_args()
    if args.provisional_split:
        if args.adjudication or args.final_review:
            cli.error("Choose exploratory automatic masking or laboratory adjudication")
    elif not args.adjudication or not args.final_review:
        cli.error("Supply both --adjudication and --final-review or use --provisional-split")
    freeze(args)


if __name__ == "__main__":
    main()

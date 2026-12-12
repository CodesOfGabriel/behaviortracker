"""Fit and compare the FST motion forest and frozen-ResNet-50/TCN on the same reviewed cohort."""

import argparse
from collections import Counter, defaultdict
from itertools import combinations
from pathlib import Path
from statistics import mean
from tempfile import TemporaryDirectory
from time import perf_counter, process_time

import numpy as np

from extract_fst_motion import peak_rss
from fst_classifier_data import agreed_class, frames_for_decision, open_case, procedure_overlap
from fst_model_candidates import motion_summaries, predict_visual_tcn, train_motion_forest, train_visual_tcn
from fst_review_data import (BEHAVIORS, PARTITIONS, agreement, bland_altman, load_recordings, read_json,
                             score_behavior, sha256)
from opencv_engine import write_json

MODES = ("motion_forest", "frozen_resnet50_tcn")
THRESHOLDS = (0., .40, .50, .60, .70, .80, .90)


def training_examples(cases, context, stride):
    motion, visual, labels = [], [], []
    for case in cases:
        procedures = case["recording"].get("procedures", {})
        for subject, first, end, m, v, spans in frames_for_decision(case, context, stride):
            if (m is None or any(state != "IN_TANK" for _, _, state in spans)
                    or procedure_overlap(procedures.get(subject, ()), first, end)):
                continue
            label = agreed_class(case["recording"]["reviews"], subject, first, end)
            if label is not None:
                motion.append(m)
                visual.append(np.concatenate((v, m), axis=1))
                labels.append(label)
    if set(labels) != set(range(len(BEHAVIORS))):
        raise ValueError("Validated training and selection windows must each include immobility, swimming and climbing")
    return np.stack(motion), np.stack(visual), np.asarray(labels), dict(Counter(BEHAVIORS[i] for i in labels))


def predict_case(case, mode, model, context, stride):
    started, cpu = perf_counter(), process_time()
    decisions = list(frames_for_decision(case, context, stride))
    samples = [decision for decision in decisions if decision[3] is not None]
    if not samples:
        probabilities = np.empty((0, len(BEHAVIORS)))
    elif mode == MODES[0]:
        x = motion_summaries(np.stack([item[3] for item in samples]))
        probabilities = model.predict_proba(x)
    else:
        x = np.stack([np.concatenate((item[4], item[3]), axis=1) for item in samples])
        learner, center, scale = model
        probabilities = predict_visual_tcn(learner, center, scale, x)
    if probabilities.shape != (len(samples), len(BEHAVIORS)) or not np.isfinite(probabilities).all():
        raise ValueError("Unexpected prediction probabilities")
    values = iter(probabilities.tolist())
    return ([(subject, spans, next(values) if m is not None else None) for subject, _, _, m, _, spans in decisions],
            dict(wallSec=perf_counter()-started, cpuSec=process_time()-cpu, classifiedWindows=len(samples)))


def procedure_segments(first, end, procedures):
    cursor = first
    for start, stop, state in procedures:
        if start >= end:
            break
        if stop <= cursor:
            continue
        if start > cursor:
            yield cursor, start, None
        yield max(cursor, start), min(stop, end), state
        cursor = min(stop, end)
    if cursor < end:
        yield cursor, end, None


def render_intervals(prediction, clock, threshold, procedures=None):
    intervals = defaultdict(list)
    procedures = procedures or {}
    for subject, spans, scores in prediction:
        winner = max(range(len(BEHAVIORS)), key=scores.__getitem__) if scores is not None else None
        label = BEHAVIORS[winner] if winner is not None and scores[winner] >= threshold else "uncertain"
        for first, end, state in spans:
            if state != "IN_TANK":
                label = "uncertain"
            for start, stop, procedure in procedure_segments(first, end, procedures.get(subject, ())):
                if procedure is not None:
                    label = "uncertain"
                current = procedure or ("absent" if state == "NOT_IN_TANK" else label)
                intervals[subject].append(dict(startFrame=start, endFrame=stop, startSec=clock[start], endSec=clock[stop],
                                               state=current, rawPresence=state, procedure=procedure))
    return dict(intervals)


def evaluate(cases, raw, threshold, annotate_predictions=False):
    macro, recordings = [], []
    by_animal = defaultdict(lambda: defaultdict(list))
    for case, (predictions, timing) in zip(cases, raw, strict=True):
        recording = case["recording"]
        intervals = render_intervals(predictions, case["sourceClock"], threshold, recording.get("procedures"))
        row = dict(sourceSha256=recording["sourceSha256"], modelTiming=timing, subjects={})
        for subject, animal in recording["subjects"].items():
            scores = []
            for reviewer, reference, _ in recording["reviews"]:
                metrics = score_behavior({subject: reference[subject]}, {subject: intervals[subject]})
                if metrics["macroF1"] is not None:
                    macro.append(metrics["macroF1"])
                for behavior, measures in metrics["byBehavior"].items():
                    by_animal[animal.casefold()][behavior].append((measures["referenceSec"], measures["predictedSec"]))
                scores.append(dict(reviewer=reviewer, metrics=metrics))
            row["subjects"][subject] = scores
        if annotate_predictions:
            row["intervals"] = intervals
            row["rawPredictions"] = [{"subject": subject, "spans": span, "probabilities": probabilities}
                                     for subject, span, probabilities in predictions]
        recordings.append(row)
    durations = {behavior: bland_altman([(mean(r for r, _ in values[behavior]), mean(p for _, p in values[behavior]))
                                          for values in by_animal.values()]) for behavior in BEHAVIORS}
    return dict(meanSubjectReviewerMacroF1=mean(macro) if macro else None, durationAgreementByAnimal=durations, recordings=recordings)


def corpus_audit(args):
    import os

    authorized = Path(os.environ["USERPROFILE"])/"Desktop"/"behavior_footages" if os.name == "nt" else Path.home()/"Desktop"/"behavior_footages"
    inventory = read_json(args.source_history)
    prior = {row["sha256"] for row in inventory["recordings"] if row["previousUse"]}
    corpus = load_recordings(args.catalog, authorized, prior)
    cohorts = {split: [open_case(sample) for sample in corpus if sample["split"] == split] for split in PARTITIONS}
    cases = [case for group in cohorts.values() for case in group]
    pipeline_signature = {(case["hz"], case["visualReport"]["backboneSha256"], case["motionReport"]["featureCodeSha256"],
                           case["motionReport"].get("poseSha256"), case["motionReport"].get("anatomyPolicy")) for case in cases}
    if len(pipeline_signature) != 1:
        raise ValueError("The same extractor, sampling, frozen backbone and optional pose policy are required across partitions")
    splits = {}
    for split, group in cohorts.items():
        splits[split] = [dict(sourceSha256=case["recording"]["sourceSha256"], recordingId=case["recording"]["recordingId"],
                              animalsBySubject=case["recording"]["subjects"],
                              previousUse=case["recording"]["previousUse"], reviewManifestSha256=case["recording"]["manifestSha256"],
                              reviewsSha256=case["recording"]["reviewSha256"], motionReportSha256=case["motionReportSha256"],
                              procedureLogSha256=case["recording"].get("procedureSha256"),
                              visualReportSha256=case["visualReportSha256"]) for case in group]
    config = dict(stage="experimental", sampleHz=cases[0]["hz"], contextSamples=args.context_samples,
                  decisionStrideSamples=args.stride_samples, seed=args.seed, epochs=args.epochs,
                  backboneSha256=cases[0]["visualReport"]["backboneSha256"], partitions=splits,
                  catalogSha256=sha256(args.catalog), sourceHistorySha256=sha256(args.source_history),
                  codeSha256={name: sha256(Path(__file__).with_name(name)) for name in (
                      "benchmark_fst_classifiers.py", "fst_classifier_data.py", "fst_model_candidates.py", "fst_review_data.py")})
    return cohorts, config


def collect_examples(args, cohorts, report):
    train = training_examples(cohorts["train"], args.context_samples, args.stride_samples)
    selection = training_examples(cohorts["validation"], args.context_samples, args.stride_samples)
    report["windows"] = dict(train=train[3], validation=selection[3])
    return train, selection


def fit_and_score(args, cohorts, report, archive):
    import joblib
    import sklearn
    import torch

    train, selection = collect_examples(args, cohorts, report)
    forest = train_motion_forest((train[0], train[2]), args.seed)
    learner, center, scale, history = train_visual_tcn((train[1], train[2]), (selection[1], selection[2]), args.seed, args.epochs)
    del train, selection
    models = {MODES[0]: forest, MODES[1]: (learner, center, scale)}
    report["trainingHistory"] = history
    report["toolVersions"] = {"numpy": np.__version__, "scikitLearn": sklearn.__version__, "torch": str(torch.__version__)}
    forest_path, tcn_path = archive/"motion-forest.joblib", archive/"visual-tcn.pt"
    joblib.dump(forest, forest_path)
    torch.save(dict(state=learner.state_dict(), center=torch.from_numpy(center), scale=torch.from_numpy(scale)), tcn_path)
    report["modelSha256"] = {MODES[0]: sha256(forest_path), MODES[1]: sha256(tcn_path)}

    report["candidates"] = {}
    for mode, model in models.items():
        validation = [predict_case(case, mode, model, args.context_samples, args.stride_samples) for case in cohorts["validation"]]
        summaries = {threshold: evaluate(cohorts["validation"], validation, threshold)["meanSubjectReviewerMacroF1"]
                     for threshold in THRESHOLDS}
        chosen = max(THRESHOLDS, key=lambda threshold: summaries[threshold] if summaries[threshold] is not None else -1.)
        test = [predict_case(case, mode, model, args.context_samples, args.stride_samples) for case in cohorts["test"]]
        evaluated = evaluate(cohorts["test"], test, chosen, annotate_predictions=True)
        raw_path = archive/f"{mode}-test-predictions.json"
        write_json(raw_path, [dict(sourceSha256=row["sourceSha256"], intervals=row.pop("intervals"), rawPredictions=row.pop("rawPredictions"))
                              for row in evaluated["recordings"]])
        report["candidates"][mode] = dict(validationThresholdMacroF1=summaries, chosenThreshold=chosen,
                                         heldOut=evaluated, testPredictionsSha256=sha256(raw_path))
    report["testHumanAgreement"] = [dict(sourceSha256=case["recording"]["sourceSha256"],
                                        reviewers=[first[0], second[0]], metrics=agreement(first, second))
                                    for case in cohorts["test"] for first, second in combinations(case["recording"]["reviews"], 2)]
    report["pythonPeakRssBytes"] = peak_rss()
    write_json(archive/"report.json", report)


def run(args):
    if args.output.exists() or min(args.context_samples-1, args.stride_samples, args.epochs) <= 0:
        raise ValueError("Provide a new output directory and positive window configuration")
    cohorts, report = corpus_audit(args)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".fst-classifiers-", dir=args.output.parent) as staging:
        archive = Path(staging)/"result"
        archive.mkdir()
        if args.audit_only:
            collect_examples(args, cohorts, report)
            write_json(archive/"corpus-audit.json", report)
        else:
            fit_and_score(args, cohorts, report, archive)
        archive.rename(args.output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("catalog", "source-history", "output"):
        parser.add_argument("--"+name, required=True, type=Path)
    parser.add_argument("--context-samples", type=int, default=12)
    parser.add_argument("--stride-samples", type=int, default=5)
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--seed", type=int, default=7303)
    parser.add_argument("--audit-only", action="store_true")
    run(parser.parse_args())

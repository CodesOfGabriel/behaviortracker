"""Read blind FST annotations and validate authorized, recording-level training splits."""

from collections import Counter
from hashlib import file_digest
import json
from math import dist, isfinite
from pathlib import Path
from statistics import mean, median, stdev

BEHAVIORS = ("immobility", "swimming", "climbing")
EXCLUDED = ("uncertain", "handling", "transition", "absent")
STATES = BEHAVIORS + EXCLUDED
LANDMARKS = ("head_midpoint", "neck", "mid_back")
PARTITIONS = ("train", "validation", "test")
PROCEDURES = {"handling", "transition"}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def read_review(path, manifest):
    review = read_json(path)
    if (review.get("schema") != "fst-blind-review-1" or review.get("sourceSha256") != manifest["sourceSha256"]
            or not isinstance(review.get("reviewer"), str) or not review["reviewer"].strip()):
        raise ValueError(f"Invalid blind review or source identity in {path.name}")
    subjects = manifest["subjects"]
    clock = [*manifest["frameTimestampsSec"], manifest["endSec"]]
    intervals = {subject: [] for subject in subjects}
    anatomy = {}
    for row in review["intervals"]:
        subject, state = row["subjectId"], row["state"]
        first, end = row["startFrame"], row["endFrame"]
        if (subject not in subjects or state not in STATES or type(first) is not int or type(end) is not int
                or not 0 <= first < end < len(clock) or clock[first] != row["startSec"] or clock[end] != row["endSec"]):
            raise ValueError(f"Invalid interval or source timestamp in {path.name}")
        intervals[subject].append(row)
    for rows in intervals.values():
        rows.sort(key=lambda row: row["startFrame"])
        if any(a["endFrame"] > b["startFrame"] for a, b in zip(rows, rows[1:])):
            raise ValueError(f"Overlapping behavioral intervals in {path.name}")
    for row in review["anatomy"]:
        subject, frame, name = row["subjectId"], row["frameIndex"], row["landmark"]
        identity = subject, frame, name
        x, y = row["x"], row["y"]
        visibility = row["visibility"]
        if (subject not in subjects or type(frame) is not int or not 0 <= frame < len(clock)-1 or name not in LANDMARKS
                or identity in anatomy or row["timestampSec"] != clock[frame]
                or visibility not in {"visible", "occluded", "unscorable"}
                or (visibility == "visible" and (type(x) not in {int, float} or type(y) not in {int, float}
                                                   or not 0 <= x < manifest["width"] or not 0 <= y < manifest["height"]))
                or (visibility != "visible" and (x is not None or y is not None))):
            raise ValueError(f"Invalid anatomy annotation in {path.name}")
        anatomy[identity] = row
    return review["reviewer"].strip(), intervals, anatomy


def read_procedures(path, manifest):
    log = read_json(path)
    if log.get("schema") != "fst-procedure-log-1" or log.get("sourceSha256") != manifest["sourceSha256"]:
        raise ValueError("Procedure log must identify the original recording")
    by_subject = {subject: [] for subject in manifest["subjects"]}
    frame_count = len(manifest["frameTimestampsSec"])
    for row in log["intervals"]:
        subject, state = row["subjectId"], row["state"]
        first, end = row["startFrame"], row["endFrame"]
        if (subject not in by_subject or state not in PROCEDURES or type(first) is not int or type(end) is not int
                or not 0 <= first < end <= frame_count):
            raise ValueError("Invalid procedure interval or subject")
        by_subject[subject].append((first, end, state))
    for rows in by_subject.values():
        rows.sort()
        if any(a[1] > b[0] for a, b in zip(rows, rows[1:])):
            raise ValueError("Procedure intervals overlap for a subject")
    return by_subject


def load_recordings(catalog_path, footage_root, known_development=()):
    catalog_path, root = catalog_path.resolve(strict=True), footage_root.resolve(strict=True)
    table = read_json(catalog_path)
    if table.get("schema") != "fst-behavior-corpus-1" or not table.get("recordings"):
        raise ValueError("A nonempty FST corpus catalog is required")
    videos, recording_ids, partitions, recordings = set(), set(), {}, []
    for item in table["recordings"]:
        media = Path(item["video"])
        if media.is_absolute():
            raise ValueError("Corpus recordings must be relative to the authorized footage root")
        media = (root/media).resolve(strict=True)
        if not media.is_file() or not media.is_relative_to(root):
            raise ValueError("Found a recording outside the authorized footage root")
        sha = sha256(media)
        if item["sha256"] != sha or sha in videos:
            raise ValueError("Source digest changed or byte-identical recordings were listed repeatedly")
        videos.add(sha)
        recording_id = item.get("recordingId")
        if (not isinstance(recording_id, str) or not recording_id.strip() or recording_id.strip() != recording_id
                or recording_id.casefold() in recording_ids):
            raise ValueError("Each original recording needs one unique stable ID, shared by all copies and transcodes")
        recording_ids.add(recording_id.casefold())
        split, subjects, use = item["split"], item["animalIdsBySubject"], item["previousUse"]
        if (split not in PARTITIONS or not subjects or not isinstance(use, list) or any(not isinstance(value, str) or not value.strip() for value in use)
                or any(not isinstance(value, str) or not value.strip() or value.strip() != value for value in subjects.values())
                or len({value.casefold() for value in subjects.values()}) != len(subjects)):
            raise ValueError("Recordings require a partition, stable distinct animal IDs and previous-use history")
        if split == "test" and (use or sha in known_development):
            raise ValueError("A recording previously used for training or model selection cannot be the final test")
        for animal in subjects.values():
            if partitions.setdefault(animal.casefold(), split) != split:
                raise ValueError(f"Animal {animal} appears across partitions")
        manifest_path = catalog_path.parent/item["reviewManifest"]
        manifest = read_json(manifest_path)
        clock = manifest["frameTimestampsSec"]
        if (manifest.get("schema") != "fst-review-recording-1" or manifest["sourceSha256"] != sha
                or manifest["sourceName"] != media.name or manifest["sourceBytes"] != media.stat().st_size
                or len(clock) < 2 or clock[0] != 0 or any(not isfinite(t) for t in clock)
                or any(a >= b for a, b in zip(clock, clock[1:])) or not isfinite(manifest["endSec"])
                or manifest["endSec"] <= clock[-1] or set(manifest["subjects"]) != set(subjects)):
            raise ValueError("The review manifest must identify the original recording and every subject")
        review_paths = [catalog_path.parent/name for name in item["reviews"]]
        reviews = [read_review(path, manifest) for path in review_paths]
        if len(reviews) < (2 if split == "test" else 1) or len({entry[0].casefold() for entry in reviews}) != len(reviews):
            raise ValueError("Reviews require distinct observers, with at least two observers for final test data")
        if any(not rows for _, intervals, _ in reviews for rows in intervals.values()):
            raise ValueError("Every observer must provide intervals for each included subject")
        if split == "test" and any(rows[0]["startFrame"] != 0 or rows[-1]["endFrame"] != len(clock)
                                   or any(a["endFrame"] != b["startFrame"] for a, b in zip(rows, rows[1:]))
                                   for _, intervals, _ in reviews for rows in intervals.values()):
            raise ValueError("Each holdout observer must cover the whole recording, including excluded intervals")
        procedure_path = catalog_path.parent/item["procedureLog"] if "procedureLog" in item else None
        procedures = read_procedures(procedure_path, manifest) if procedure_path else {}
        recordings.append(dict(video=media, recordingId=recording_id, sourceSha256=sha, subjects=subjects, split=split, previousUse=use,
                               manifest=manifest, reviews=reviews, manifestSha256=sha256(manifest_path),
                               reviewSha256=[sha256(path) for path in review_paths],
                               procedureSha256=sha256(procedure_path) if procedure_path else None, procedures=procedures,
                               motionPath=catalog_path.parent/item["motionDirectory"], visualPath=catalog_path.parent/item["visualDirectory"]))
    if {sample["split"] for sample in recordings} != set(PARTITIONS):
        raise ValueError("Training, validation and final test require separate animals and recordings")
    return recordings


def overlap_matrix(reference, comparison):
    matrix = Counter()
    for subject, first in reference.items():
        second = comparison.get(subject, [])
        i = j = 0
        while i < len(first) and j < len(second):
            a, b = first[i], second[j]
            duration = min(a["endSec"], b["endSec"]) - max(a["startSec"], b["startSec"])
            if duration > 0:
                matrix[a["state"], b["state"]] += duration
            if a["endFrame"] <= b["endFrame"]:
                i += 1
            else:
                j += 1
    return matrix


def score_behavior(reference, prediction):
    """Measure physiological classes in reviewed time, with missed coverage counted as a miss."""
    matrix = overlap_matrix(reference, prediction)
    totals = {state: sum(row["endSec"] - row["startSec"] for rows in reference.values() for row in rows if row["state"] == state)
              for state in STATES}
    definitions = {}
    for state in BEHAVIORS:
        matched = matrix[state, state]
        predicted = sum(matrix[other, state] for other in STATES)
        annotated = totals[state]
        definitions[state] = dict(truePositiveSec=matched, predictedSec=predicted, referenceSec=annotated,
                                  precision=matched/predicted if predicted else None,
                                  recall=matched/annotated if annotated else None,
                                  f1=2*matched/(predicted+annotated) if predicted+annotated else None,
                                  durationErrorSec=predicted-annotated)
    f1 = [definition["f1"] for definition in definitions.values() if definition["f1"] is not None]
    return dict(byBehavior=definitions, macroF1=mean(f1) if f1 else None,
                referenceSec=totals, observedSec=sum(matrix.values()),
                scoredSec=sum(matrix[a, b] for a in BEHAVIORS for b in BEHAVIORS),
                abstainedSec=sum(totals[a] - sum(matrix[a, b] for b in BEHAVIORS) for a in BEHAVIORS),
                classificationsOnExcludedSec={state: sum(matrix[state, b] for b in BEHAVIORS) for state in EXCLUDED})


def bland_altman(samples):
    """Each pair represents a distinct animal/recording unit, in seconds."""
    differences = [predicted-reference for reference, predicted in samples]
    bias = mean(differences) if differences else None
    width = 1.96*stdev(differences) if len(differences) >= 2 else None
    return dict(count=len(differences), biasSec=bias, limitsSec=[bias-width, bias+width] if width is not None else None)


def agreement(reference, comparison):
    """Weight behavior agreement by elapsed time and report anatomy on jointly visible points."""
    matrix = overlap_matrix(reference[1], comparison[1])
    both = sum(matrix.values())
    marginal_first = {state: sum(matrix[state, s] for s in STATES) for state in STATES}
    marginal_second = {state: sum(matrix[s, state] for s in STATES) for state in STATES}
    observed = sum(matrix[state, state] for state in STATES)/both if both else None
    chance = sum(marginal_first[state] * marginal_second[state] for state in STATES)/both**2 if both else None
    shared = reference[2].keys() & comparison[2].keys()
    errors = []
    for identity in shared:
        a, b = reference[2][identity], comparison[2][identity]
        if a["visibility"] == b["visibility"] == "visible":
            errors.append(dist((a["x"], a["y"]), (b["x"], b["y"])))
    return dict(overlapSec=both, observedAgreement=observed, cohenKappa=(observed-chance)/(1-chance) if chance is not None and chance < 1 else None,
                behaviorConfusionSec={a: {b: matrix[a, b] for b in STATES} for a in STATES},
                pairedAnatomy=len(shared), sharedVisibleAnatomy=len(errors), medianAnatomyDistancePx=median(errors) if errors else None,
                visibilityMatches=sum(reference[2][key]["visibility"] == comparison[2][key]["visibility"] for key in shared))

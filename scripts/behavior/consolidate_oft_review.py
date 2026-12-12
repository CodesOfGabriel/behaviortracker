"""Consolidate an offline OFT review without assigning unverified identities."""

import argparse
import csv
import json
from collections import Counter
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from oft_dataset_registry import REVIEW_FIELDS, read_csv, sha256, write_json

POINTS = ("nose", "head_midpoint", "neck", "mid_back", "tail_base")
VISIBILITY = {"visible", "occluded", "not_visible", "uncertain"}
VERSION = "OFT-Dataset-v1.0.0"
DEVELOPMENT = {"CT 7.mov", "CT 8.mov", "CT 9.mov"}
DATA_MARKER = b'<script id="dataset" type="application/json">'
IMAGE = re.compile(rb'<script id="image-(\d+)" type="application/octet-stream">([A-Za-z0-9+/=]+)</script>\s*$')
FRAME_FIELDS = ("video_id", "video_sha256", "frame_index", "timestamp_sec", "keypoint")


def read_json(path):
    return json.loads(path.read_bytes())


def write_csv(path, fields, rows):
    with path.open("x", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fields)
        writer.writeheader()
        writer.writerows(rows)


def review_html(path, selected=()):
    """Read the original embedded clock and optionally retrieve chosen images."""
    data = None
    before, after, images = bytearray(), bytearray(), {}
    wanted = set(selected)
    with path.open("rb") as stream:
        for line in stream:
            if line.startswith(DATA_MARKER):
                data = json.loads(line[len(DATA_MARKER):].split(b"</script>", 1)[0])
            elif data is None:
                before.extend(line)
            elif line.startswith(b'<script id="image-'):
                index = int(line.split(b'"', 2)[1][6:])
                if index in wanted:
                    match = IMAGE.fullmatch(line)
                    if not match or index in images:
                        raise ValueError(f"Malformed or duplicate review image {index}")
                    images[index] = match[2]
            else:
                after.extend(line)
    if data is None or set(images) != wanted:
        raise ValueError("Original review metadata or selected images are missing")
    return data, bytes(before), bytes(after), images


def coordinates(point, width, height):
    state, x, y = (point[k] for k in ("visibility", "xPx", "yPx"))
    if state not in VISIBILITY:
        raise ValueError("Unknown visibility")
    if state == "visible":
        if type(x) not in (int, float) or type(y) not in (int, float) or not (0 <= x < width and 0 <= y < height):
            raise ValueError("Visible point outside the original image")
    elif x is not None or y is not None:
        raise ValueError("A non-visible point has coordinates")
    return state, x, y


def audited_rows(plan_path, catalog_path, review_path, html, videos):
    plan, catalog, review = map(read_json, (plan_path, catalog_path, review_path))
    identity = sha256(plan_path)
    if (review["schemaVersion"] != 1 or review["datasetId"] != identity
            or review["anatomySchema"] != plan["anatomySchema"] or not review["annotatorId"].strip()):
        raise ValueError("Review export does not match the sampling plan")
    embedded, _, _, _ = review_html(html)
    fields = ("videoId", "filename", "videoSha256", "width", "height", "frames")
    if (embedded["datasetId"] != identity or embedded["anatomySchema"] != plan["anatomySchema"]
            or embedded["recordings"] != [{key: row[key] for key in fields} for row in plan["recordings"]]):
        raise ValueError("Embedded review frames differ from the sampling plan")
    catalog_by_id = {row["videoId"]: row for row in catalog["recordings"]}
    if len(catalog_by_id) != len(catalog["recordings"]) or set(catalog_by_id) != {r["videoId"] for r in plan["recordings"]}:
        raise ValueError("Catalog recordings differ from the sampling plan")
    used, pose, visibility, gaps = set(), [], [], []
    for recording in plan["recordings"]:
        item = catalog_by_id[recording["videoId"]]
        source = videos / item["filename"]
        if (any(recording[key] != item[key] for key in fields[1:-1])
                or source.stat().st_size != item["sizeBytes"] or sha256(source) != item["videoSha256"]):
            raise ValueError(f"Original video identity mismatch: {source.name}")
        for frame in recording["frames"]:
            index, pts = frame["frameIndex"], frame["timestampSec"]
            key = f'{recording["videoId"]}:{index}'
            if key in used or pts != item["timestampsSec"][index]:
                raise ValueError(f"Duplicate frame or timestamp mismatch: {key}")
            used.add(key)
            entry = review["annotations"].get(key)
            if entry is not None and (any(entry[k] != recording[k] for k in fields[:3])
                                      or (entry["frameIndex"], entry["timestampSec"]) != (index, pts)):
                raise ValueError(f"Annotation identity mismatch: {key}")
            points = entry["points"] if entry else {}
            if not set(points) <= set(POINTS) or entry is not None and not points:
                raise ValueError(f"Unexpected points: {key}")
            for name in POINTS:
                row = dict(zip(FRAME_FIELDS, (item["videoId"], item["videoSha256"], index, pts, name)))
                point = points.get(name)
                if point is not None:
                    state, x, y = coordinates(point, item["width"], item["height"])
                    if state == "visible":
                        pose.append(dict(**row, x_px=x, y_px=y))
                else:
                    state = "missing"
                visibility.append(dict(**row, visibility=state))
            missing = [point for point in POINTS if point not in points]
            if missing:
                gaps.append(dict(video_id=item["videoId"], filename=item["filename"], frame_index=index,
                                 timestamp_sec=pts, missing_landmarks=missing))
        print(f"Verified source and annotations for {source.name}", flush=True)
    if not set(review["annotations"]) <= used:
        raise ValueError("Review contains unplanned frames")
    return plan, catalog, pose, visibility, gaps


def lineage(catalog, previous, training_manifests, development_evidence):
    sources = [dict(path=str(path.resolve()), sha256=sha256(path)) for path in training_manifests]
    counts = Counter()
    for path in training_manifests:
        for row in read_csv(path):
            role = row.get("partition") or row.get("role") or ""
            counts[row.get("video_sha256"), role] += 1
    evidence = read_json(development_evidence) if development_evidence else {}
    checked = []
    for video in catalog["recordings"]:
        digest = video["videoSha256"]
        uses = {role: count for (key, role), count in counts.items() if key == digest}
        reasons = list(video.get("knownDevelopmentUse") or []) + evidence.get(digest, [])
        if uses:
            reasons += [f"Reviewed training-source manifest {role}: {count} frames" for role, count in sorted(uses.items())]
        if video["filename"] in DEVELOPMENT:
            reasons += ["CT 7–9 development recordings designated before this study"]
        checked.append(dict(video_id=video["videoId"], filename=video["filename"], sha256=digest,
                            prior_use="development" if reasons else "unknown", evidence=" | ".join(dict.fromkeys(reasons)),
                            previous_local_analyses=video.get("completedLocalJobsFound", 0),
                            matched_manifest_roles=uses))
    return dict(trainingManifestFiles=sources, previousAuditSha256=sha256(previous),
                additionalEvidenceSha256=sha256(development_evidence) if development_evidence else None,
                distributedHRNetLineage="unresolved", distributedNeuralDetectorLineage="unresolved", recordings=checked)


def consolidate(args):
    plan, catalog, pose, visibility, gaps = audited_rows(args.plan, args.catalog, args.review, args.html, args.videos)
    prior = lineage(catalog, args.previous_audit, args.training_manifest, args.development_evidence)
    reviewed = {row["video_id"]: row for row in prior["recordings"]}
    output = args.output
    if (output/"dataset_manifest.json").exists():
        raise FileExistsError("This intake edition already exists")
    output.mkdir(exist_ok=True, parents=True)
    summary = Counter(row["visibility"] for row in visibility)
    blank = sum(len(row["missing_landmarks"]) == len(POINTS) for row in gaps)
    total = len(visibility)//len(POINTS)
    with TemporaryDirectory(prefix="oft-intake-", dir=output.parent) as work:
        stage = Path(work)
        for folder in ("raw", "annotations", "metadata", "splits"):
            (stage/folder).mkdir()
        (stage/"annotations/original_review.json").write_bytes(args.review.read_bytes())
        write_csv(stage/"annotations/pose.csv", (*FRAME_FIELDS, "x_px", "y_px"), pose)
        write_csv(stage/"annotations/visibility.csv", (*FRAME_FIELDS, "visibility"), visibility)
        write_json(stage/"annotations/gaps.json", gaps)
        write_json(stage/"metadata/lineage_audit.json", prior)
        write_json(stage/"metadata/annotation-plan.json", plan)
        (stage/"metadata/catalog.json").write_bytes(args.catalog.read_bytes())
        video_rows = [dict(video_id=row["videoId"], filename=row["filename"], video_sha256=row["videoSha256"],
                           source_path=str((args.videos/row["filename"]).resolve()), width=row["width"],
                           height=row["height"], display_rotation_deg=row["displayRotationDeg"],
                           size_bytes=row["sizeBytes"], timing_source=row["timingSource"], animal_id="", session_id="")
                      for row in catalog["recordings"]]
        write_csv(stage/"metadata/videos.csv", tuple(video_rows[0]), video_rows)
        write_csv(stage/"metadata/animals.csv", ("animal_id", "evidence"), [])
        write_csv(stage/"metadata/sessions.csv", ("session_id", "evidence"), [])
        write_csv(stage/"metadata/review_confirmation.csv", REVIEW_FIELDS,
                  [{key: record.get(key, "") for key in REVIEW_FIELDS} for record in reviewed.values()])
        write_json(stage/"raw/video_references.json", {"duplicated": False, "recordings": video_rows})
        for partition in ("train", "validation", "test"):
            write_json(stage/f"splits/{partition}.json", {
                "partition": partition, "status": "pending_identity_lineage_and_annotation_qc", "video_ids": None,
            })
        immutable = sorted(p for p in stage.rglob("*") if p.is_file() and p.name != "review_confirmation.csv")
        manifest = dict(dataset=VERSION, edition="immutable_intake", analysisFreeze="pending", coordinateSpace="original_display_pixels",
                        frames=total, complete=total-len(gaps), partial=len(gaps)-blank, blank=blank,
                        landmarkVisibility=dict(summary), originalPlanSha256=sha256(args.plan),
                        reviewSha256=sha256(args.review), originalHtmlSha256=sha256(args.html),
                        developmentVideos=[item["video_id"] for item in reviewed.values() if item["prior_use"]=="development"],
                        validatedAnimalIds=0, validatedSessionIds=0, testAccess="no_test_partition_assigned",
                        files={p.relative_to(stage).as_posix(): sha256(p) for p in immutable})
        write_json(stage/"dataset_manifest.json", manifest)
        items = sorted(stage.iterdir(), key=lambda item: item.name == "dataset_manifest.json")
        if any((output/item.name).exists() for item in items):
            raise FileExistsError("The standard intake outputs already exist")
        for item in items:
            item.rename(output/item.name)
        for folder in ("benchmarks", "training-runs"):
            (output/folder).mkdir(exist_ok=True)
    print(json.dumps({key: manifest[key] for key in ("frames", "complete", "partial", "blank", "landmarkVisibility")}))


def verify(root):
    manifest = read_json(root/"dataset_manifest.json")
    if manifest.get("dataset") != VERSION or manifest.get("edition") != "immutable_intake" or not manifest.get("files"):
        raise ValueError("Expected the immutable OFT intake manifest")
    for rel, digest in manifest["files"].items():
        if sha256(root/rel) != digest:
            raise ValueError(f"Intake artifact changed: {rel}")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("plan", "catalog", "review", "html", "videos", "previous-audit", "output"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--training-manifest", type=Path, action="append", default=[])
    parser.add_argument("--development-evidence", type=Path)
    consolidate(parser.parse_args())


if __name__ == "__main__":
    main()

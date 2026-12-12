"""Package and apply the laboratory's focused Open Field annotation adjudication."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256 as digest
import json
import math
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory

from consolidate_oft_review import DATA_MARKER, POINTS, audited_rows, coordinates, read_json, review_html, verify
from oft_dataset_registry import sha256, write_json

REVISION = "OFT-Dataset-v1.0.1"
MID_BACK = ("Marque o ponto a meio percurso da linha média dorsal projetada da nuca à base da cauda, seguindo "
            "a curvatura do dorso. Use Incerto quando não for possível identificar a linha média com confiança.")


def inputs(root):
    intake = verify(root)
    bench = root/"benchmarks"
    custody, qc = bench/"qc-custodian", bench/"qc-agreement"
    paths = dict(intake=root/"dataset_manifest.json", first=root/"annotations/original_review.json",
                 second=custody/"OFT-revisao-cega.json", key=custody/"selection-key.json",
                 agreement=qc/"agreement.json", queue=qc/"definition-review.json", gaps=root/"annotations/gaps.json")
    hashes = {name: sha256(path) for name,path in paths.items()}
    first, second, key, agreement, flags, gaps = (read_json(paths[name]) for name in
                                                ("first","second","key","agreement","queue","gaps"))
    if (hashes["first"] != intake["reviewSha256"] or hashes["first"] != agreement["firstSha256"]
            or hashes["second"] != agreement["secondSha256"] or hashes["key"] != agreement["custodianKeySha256"]
            or hashes["agreement"] != flags["agreementSha256"] or second["datasetId"] != key["datasetId"]
            or agreement["observerStatus"] not in {"distinct_annotator_ids","distinct_observer_confirmed"}):
        raise ValueError("Observer records, case queue and intake are incompatible")
    return hashes, first, second, key, agreement, flags, gaps


def percentile(values, probability):
    if not values:
        return None
    index = (len(values)-1)*probability
    low, high = math.floor(index), math.ceil(index)
    return values[low] + (values[high]-values[low])*(index-low)


def reference_metrics(first, second, key):
    groups = defaultdict(list)
    for frame in key["frames"]:
        primary = first["annotations"][frame["originalKey"]]["points"]
        observer = second["annotations"][f'{frame["blindId"]}:0']["points"]
        head,tail = (primary.get(name, {}) for name in ("head_midpoint","tail_base"))
        span = math.dist((head["xPx"],head["yPx"]),(tail["xPx"],tail["yPx"])) if (
            head.get("visibility") == tail.get("visibility") == "visible") else None
        for name in POINTS:
            a,b = primary.get(name,{}),observer.get(name,{})
            states = a.get("visibility","missing"),b.get("visibility","missing")
            error = math.dist((a["xPx"],a["yPx"]),(b["xPx"],b["yPx"])) if states==("visible","visible") else None
            for group in ("pooled", frame["stratum"],frame["filename"]):
                groups[group,name].append((states,error,span))
    results = []
    for (group,name),rows in sorted(groups.items()):
        reference = [r for r in rows if r[0][0]=="visible"]
        errors = sorted(r[1] for r in reference if r[1] is not None)
        scaled_reference = [r for r in reference if r[2]]
        scaled = sorted(r[1]/r[2] for r in scaled_reference if r[1] is not None)
        compared_states = [state for state,_,_ in rows if "missing" not in state]
        agreement = sum(a==b for a,b in compared_states)
        result = dict(group=group, landmark=name, reference_visible=len(reference), both_visible=len(errors),
                      median_px=median(errors) if errors else None,p95_px=percentile(errors,.95),
                      normalized_median=median(scaled) if scaled else None, normalized_p95=percentile(scaled,.95),
                      reference_with_normalizer=len(scaled_reference), both_visible_with_normalizer=len(scaled),
                      visibility_matches=agreement, visibility_pairs=len(compared_states),
                      visibility_agreement=agreement/len(compared_states) if compared_states else None)
        for label,values,cut,denominator in (
            ("pck5",errors,5,len(reference)),("pck10",errors,10,len(reference)),("pck20",errors,20,len(reference)),
            ("pck_normalized_10pct",scaled,.10,len(scaled_reference)),
        ):
            hits = sum(value<=cut for value in values)
            result[label] = dict(hits=hits, all_reference_visible=hits/denominator if denominator else None,
                                 both_visible=hits/len(values) if values else None)
        results.append(result)
    return results


def make_cases(root, first, second, key, flags, gaps):
    planned = {}
    for recording in read_json(root/"metadata/annotation-plan.json")["recordings"]:
        for frame in recording["frames"]:
            planned[f'{recording["videoId"]}:{frame["frameIndex"]}'] = (len(planned),recording,frame)
    blind = {row["originalKey"]:row for row in key["frames"]}
    tasks = defaultdict(dict)
    for item in flags["queue"]:
        identity = f'{item["videoId"]}:{item["frameIndex"]}'
        tasks[identity][item["landmark"]] = item["kind"]
    for item in gaps:
        identity = f'{item["video_id"]}:{item["frame_index"]}'
        tasks[identity].update({name:"missing_primary" for name in item["missing_landmarks"]})
    result = []
    for identity,reasons in sorted(tasks.items(), key=lambda item: planned[item[0]][0]):
        index,recording,frame = planned[identity]
        a = first["annotations"].get(identity,{}).get("points",{})
        observer_key = blind.get(identity)
        b = second["annotations"].get(f'{observer_key["blindId"]}:0',{}).get("points",{}) if observer_key else {}
        points = {name:dict(reason=reasons[name],primary=a.get(name),second=b.get(name))
                  for name in POINTS if name in reasons}
        result.append(dict(key=identity,imageIndex=index,filename=recording["filename"],videoId=recording["videoId"],
                           videoSha256=recording["videoSha256"],width=recording["width"],height=recording["height"],
                           **frame,points=points))
    return result


def build(root, html, output):
    hashes,first,second,key,agreement,flags,gaps = inputs(root)
    if sha256(html) != read_json(root/"dataset_manifest.json")["originalHtmlSha256"]:
        raise ValueError("Review images differ from the verified intake")
    cases = make_cases(root,first,second,key,flags,gaps)
    payload = dict(revision=REVISION, inputs=hashes, labelDefinition=MID_BACK, cases=cases,
                   observerIds=dict(primary=first["annotatorId"],second=agreement["observerId"]))
    identity = digest(json.dumps(payload,sort_keys=True,ensure_ascii=False).encode()).hexdigest()
    payload["datasetId"] = identity
    _,_,_,images = review_html(html,[case["imageIndex"] for case in cases])
    template = Path(__file__).with_name("oft_adjudication.html").read_text(encoding="utf-8")
    before,after = template.split("<!-- DATA -->")
    script = Path(__file__).with_name("oft_adjudication_controls.js").read_text(encoding="utf-8")
    after = after.replace("/* CONTROLS */",script)
    output.mkdir(parents=True,exist_ok=False)
    with (output/"OFT-adjudicacao.html").open("xb") as stream:
        data = json.dumps(payload,ensure_ascii=False,separators=(",",":")).replace("<","\\u003c")
        stream.write(before.encode()+DATA_MARKER+data.encode()+b"</script>\n")
        for i,case in enumerate(cases):
            stream.write(f'<script id="image-{i}" type="application/octet-stream">'.encode())
            stream.write(images[case["imageIndex"]]+b"</script>\n")
        stream.write(after.encode())
    write_json(output/"queue.json",payload)
    write_json(output/"human-reference-metrics.json",dict(inputs=hashes,secondObserver=agreement["observerId"],
        coordinateSpace="original_display_pixels", normalizedBy="primary head midpoint to tail base length",
        methodology="PCK counts points visible to the primary observer. Secondary abstentions count as misses. "
                    "Results among landmarks visible to both are also provided.",
        metrics=reference_metrics(first,second,key)))
    print(f"Prepared {len(cases)} original frames and {sum(len(case['points']) for case in cases)} decisions.")


def finalize(root, html, queue_path, export_path, videos, output):
    hashes,first,second,key,_,flags,gaps = inputs(root)
    if sha256(html) != read_json(root/"dataset_manifest.json")["originalHtmlSha256"]:
        raise ValueError("The original review HTML changed after the intake was verified")
    queue,export = read_json(queue_path),read_json(export_path)
    identity = queue.pop("datasetId")
    cases = make_cases(root,first,second,key,flags,gaps)
    if (queue["inputs"] != hashes or queue["cases"] != cases or queue["labelDefinition"] != MID_BACK
            or digest(json.dumps(queue,sort_keys=True,ensure_ascii=False).encode()).hexdigest() != identity
            or export.get("schemaVersion") != 1 or export.get("datasetId") != identity
            or not export.get("reviewerId","").strip()):
        raise ValueError("The adjudication export does not match the current case queue or lacks a reviewer")
    decisions = export["decisions"]
    if set(decisions) != {case["key"] for case in cases}:
        raise ValueError("The adjudication must cover exactly the queued frames")
    counts = Counter()
    for case in cases:
        identity = case["key"]
        chosen = decisions[identity]
        if set(chosen) != set(case["points"]):
            raise ValueError(f"Adjudication is incomplete or contains extra landmarks: {identity}")
        label = first["annotations"].setdefault(identity,dict(
            **{name:case[name] for name in ("videoId","filename","videoSha256","frameIndex","timestampSec")}, points={}))
        for name,row in chosen.items():
            source = row["choice"]
            if source not in {"primary","second","manual"}:
                raise ValueError("Unknown adjudication decision")
            state,x,y = coordinates(row,case["width"],case["height"])
            value = dict(visibility=state,xPx=x,yPx=y)
            if source != "manual" and case["points"][name][source] != value:
                raise ValueError(f"Copied observer data changed: {identity}/{name}")
            label["points"][name] = value
            counts[source] += 1
    if output.exists():
        raise FileExistsError(output)
    output.parent.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory(dir=output.parent,prefix="oft-adjudication-") as work:
        stage = Path(work)/"revision"
        stage.mkdir()
        review = stage/"final_review.json"
        write_json(review,first)
        plan_path = root/"inventory/annotation-plan.json"
        _,_,_,states,missing = audited_rows(plan_path,root/"metadata/catalog.json",review,html,videos)
        if missing or len(states)!=verify(root)["frames"]*len(POINTS):
            raise ValueError("The revision still contains missing landmark states")
        (stage/"adjudication_export.json").write_bytes(export_path.read_bytes())
        write_json(stage/"adjudication.json",dict(datasetRevision=REVISION, reviewedBy=export["reviewerId"].strip(),
            definitionReview=MID_BACK, qcReportSha256=hashes["agreement"], finalReviewSha256=sha256(review),
            queuedFrames=len(cases), decisions=dict(counts), sourceHashes=hashes, queueSha256=sha256(queue_path)))
        write_json(stage/"revision_manifest.json",dict(datasetRevision=REVISION,parentIntakeSha256=hashes["intake"],
            completeFrames=len(states)//len(POINTS), visibility=dict(Counter(row["visibility"] for row in states)),
            files={p.name:sha256(p) for p in sorted(stage.iterdir()) if p.is_file()}))
        stage.rename(output)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cmds = cli.add_subparsers(dest="command",required=True)
    for command,names in (("build",("root","html","output")),
                          ("finalize",("root","html","queue-path","export-path","videos","output"))):
        parser = cmds.add_parser(command)
        for name in names:
            parser.add_argument(f"--{name}",type=Path,required=True)
    args = vars(cli.parse_args())
    command = args.pop("command")
    (build if command=="build" else finalize)(**args)


if __name__ == "__main__":
    main()

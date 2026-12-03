"""Evaluate saved OFT candidates over a threshold grid without running a model."""

import argparse
import csv
import json
import math
from pathlib import Path

import numpy as np

from compare_oft_anatomy import GEOMETRY_POINTS, POINTS, PTS_TOLERANCE_SECONDS, digest
from hybrid.pose_refinement import point_usable


HIGH_ERROR_FIELDS = ["frame_index","landmark","score","error_px","spatially_eligible",
                     "predicted_x","predicted_y","human_x","human_y"]


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def write_csv(path, rows, fields):
    with path.open("x", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(rows)


def read_approved(path, video_sha, targets, dimensions, annotator=None):
    labels, animals = {}, set()
    for row in read_csv(path):
        if row["status"] != "approved" or row["keypoint"] not in POINTS:
            continue
        frame = int(row["frame_index"])
        if frame not in targets or (annotator and row["annotator_id"] != annotator):
            continue
        key = (frame, row["keypoint"])
        timestamp = float(row["timestamp_sec"])
        if (row["annotation_source"] != "human" or not row["animal_id"] or not row["annotator_id"] or not row["reviewer_id"]
                or row["reviewer_id"] == row["annotator_id"] or row["video_sha256"].lower() != video_sha.lower()
                or not math.isfinite(timestamp) or abs(timestamp-targets[frame]) > PTS_TOLERANCE_SECONDS or key in labels):
            raise ValueError(f"Referência humana incompatível ou duplicada para {key}")
        state = row["visibility"]
        coords = None
        if state == "visible":
            coords = tuple(float(row[k]) for k in ("x_px","y_px"))
            if not all(0 <= coord < size for coord, size in zip(coords, dimensions)):
                raise ValueError(f"Coordenadas humanas inválidas para {key}")
        elif state not in {"occluded", "not_visible", "uncertain"} or row["x_px"] or row["y_px"]:
            raise ValueError(f"Visibilidade humana inválida para {key}")
        labels[key] = (state, coords, row)
        animals.add(row["animal_id"])
    if len(animals) > 1:
        raise ValueError("A avaliação OFT requer um animal por vídeo")
    return labels


def evaluate(candidates, crops, dimensions, labels, thresholds, high_score, large_error):
    frame_ids = list(crops)
    eligible, hard = {}, []
    for (frame, landmark), row in candidates.items():
        if not all(row.get(key) for key in ("x_px", "y_px", "score")):
            continue
        xyz = tuple(float(row[k]) for k in ("x_px","y_px","score"))
        if not all(math.isfinite(v) for v in xyz) or not (0<=xyz[2]<=1):
            continue
        box = dict(zip(("x","y","w","h"), crops[frame]), observed=True) if crops[frame] is not None else None
        spatially_eligible = bool(box and point_usable(xyz,box,*dimensions,threshold=0))
        if spatially_eligible:
            eligible[frame, landmark] = xyz
        truth = labels.get((frame, landmark), (None,None))
        if truth[0] == "visible" and xyz[2] >= high_score and (error := math.dist(xyz[:2], truth[1])) >= large_error:
            hard.append(dict(frame_index=frame, landmark=landmark, score=xyz[2], error_px=error,
                             spatially_eligible=spatially_eligible,
                             predicted_x=xyz[0], predicted_y=xyz[1], human_x=truth[1][0], human_y=truth[1][1]))
    curves, swaps = [], []
    endpoints = tuple(GEOMETRY_POINTS)
    for threshold in thresholds:
        accepted = {k: v for k, v in eligible.items() if v[2] >= threshold}
        for landmark in POINTS:
            visible = {key: item[1] for key, item in labels.items() if key[1]==landmark and item[0]=="visible"}
            distances = {key: math.dist(accepted[key][:2], truth) for key, truth in visible.items() if key in accepted}
            errors = list(distances.values())
            emitted = sum(key[1] == landmark for key in accepted)
            pck10_hits = sum(err <= 10 for err in errors)
            pck_body10_hits = sum(err <= .1*math.hypot(*crops[key[0]][2:]) for key, err in distances.items())
            hidden = {state: [key for key, item in labels.items() if key[1] == landmark and item[0] == state]
                      for state in ("occluded", "not_visible", "uncertain")}
            curves.append(dict(threshold=threshold, landmark=landmark, frames=len(frame_ids), emitted=emitted,
                               emission_fraction=emitted/len(frame_ids), human_visible=len(visible),
                               scored=len(errors), visible_coverage=len(errors)/len(visible) if visible else None,
                               mae_px=float(np.mean(errors)) if errors else None,
                               rmse_px=float(np.sqrt(np.mean(np.square(errors)))) if errors else None,
                               p95_px=float(np.percentile(errors,95)) if errors else None,
                               pck10=pck10_hits/len(visible) if visible else None,
                               pck10_hits=pck10_hits, pck_body10_hits=pck_body10_hits,
                               pck_body10=pck_body10_hits/len(visible) if visible else None,
                               human_occluded=len(hidden["occluded"]), emitted_occluded=sum(key in accepted for key in hidden["occluded"]),
                               human_not_visible=len(hidden["not_visible"]), emitted_not_visible=sum(key in accepted for key in hidden["not_visible"]),
                               human_uncertain=len(hidden["uncertain"])))
        both_visible = both_emitted = comparable = n_swaps = 0
        for frame in frame_ids:
            keys = [(frame, p) for p in endpoints]
            emitted = all(key in accepted for key in keys)
            both_emitted += emitted
            if not all(labels.get(key,(None,))[0]=="visible" for key in keys):
                continue
            truth = [labels[key][1] for key in keys]
            margin = .10*math.dist(*truth)
            if margin <= 0:
                continue
            both_visible += 1
            if emitted:
                comparable += 1
                coords = [accepted[key][:2] for key in keys]
                n_swaps += all(math.dist(coords[i],truth[1-i])+margin < math.dist(coords[i],truth[i]) for i in range(2))
        swaps.append(dict(threshold=threshold, frames=len(frame_ids), both_emitted=both_emitted,
                          both_human_visible=both_visible, comparable=comparable, swaps=n_swaps if comparable else None))
    return curves, swaps, hard


def load_run(directory):
    source = directory/"candidates.csv"
    if not source.is_file():
        source = directory/"hrnet_candidates.csv"
    report = json.loads((directory/"report.json").read_text(encoding="utf-8"))
    targets, crops, candidates = {}, {}, {}
    for row in read_csv(directory/"crops.csv"):
        index = int(row["frame_index"])
        timestamp = float(row["timestamp_sec"])
        if index in targets or not math.isfinite(timestamp):
            raise ValueError("Frame duplicado ou PTS inválido nos recortes")
        targets[index] = timestamp
        crops[index] = tuple(float(row[k]) for k in ("input_x","input_y","input_w","input_h")) if row["input_x"] else None
    for row in read_csv(source):
        index = int(row["frame_index"])
        key = (index,row["keypoint"])
        timestamp = float(row["timestamp_sec"])
        if (index not in targets or key in candidates or not math.isfinite(timestamp)
                or abs(timestamp-targets[index]) > PTS_TOLERANCE_SECONDS):
            raise ValueError(f"Candidato duplicado ou desalinhado em {key}")
        candidates[key] = row
    if set(candidates) != {(frame,p) for frame in targets for p in POINTS}:
        raise ValueError("O CSV de candidatos não cobre os pares esperados de frame/landmark")
    if not targets:
        raise ValueError("A execução não contém quadros")
    return report, targets, crops, candidates, source


def paired_spatial(first, second, crops, labels, dimensions, a_threshold, b_threshold):
    pairs = []
    for key, (visibility, truth, _) in labels.items():
        if visibility != "visible":
            continue
        frame, landmark = key
        if crops[frame] is None:
            continue
        box = dict(zip(("x","y","w","h"),crops[frame]),observed=True)
        coords = []
        for method, threshold in ((first,a_threshold),(second,b_threshold)):
            candidate = method[key]
            raw = [candidate.get(k) for k in ("x_px","y_px","score")]
            if not all(raw):
                break
            xyz = tuple(map(float,raw))
            if not point_usable(xyz,box,*dimensions,threshold):
                break
            coords.append(xyz[:2])
        if len(coords)==2:
            a,b = (math.dist(xy,truth) for xy in coords)
            pairs.append(dict(frame_index=frame,landmark=landmark,first_error_px=a,second_error_px=b,change_px=b-a))
    return pairs


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("run_directory", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--reference", type=Path)
    cli.add_argument("--annotator")
    cli.add_argument("--compare-to", type=Path, help="Segunda execução com os mesmos quadros e recortes")
    cli.add_argument("--pair-thresholds", type=float, nargs=2, default=(.6,.6))
    cli.add_argument("--thresholds", type=float, nargs="+", default=[0,.2,.3,.4,.5,.6,.7,.8,.9,.95])
    cli.add_argument("--high-score", type=float, default=.80)
    cli.add_argument("--large-error-px", type=float, default=20)
    args = cli.parse_args()
    if not all(0 <= x <= 1 for x in [args.high_score, *args.thresholds, *args.pair_thresholds]) or not args.large_error_px > 0:
        cli.error("Limiar ou tolerância fora do domínio")
    directory = args.run_directory
    report, targets, crops, candidates, source = load_run(directory)
    labels = read_approved(args.reference,report["videoSha256"],targets,report["dimensions"],args.annotator) if args.reference else {}
    curves, swaps, hard = evaluate(candidates,crops,report["dimensions"],labels,
                                   sorted(set(args.thresholds)),args.high_score,args.large_error_px)
    extra = {}
    second_source = None
    if args.compare_to:
        if not labels:
            cli.error("A comparação de erro exige referência humana aprovada")
        other_report, other_targets, other_crops, other_candidates, second_source = load_run(args.compare_to)
        manifest_identity = report.get("manifestSha256")
        tracking_identity = report.get("trackingSamplesSha256")
        cohort = bool(tracking_identity or other_report.get("trackingSamplesSha256"))
        same_cohort = bool(tracking_identity and manifest_identity and report.get("splitsSha256")
                           and all(report.get(key) == other_report.get(key)
                                   for key in ("trackingSamplesSha256", "splitsSha256", "partition", "manifestSha256")))
        if (report["videoSha256"]!=other_report["videoSha256"] or report["dimensions"]!=other_report["dimensions"]
                or targets!=other_targets or crops!=other_crops or
                (manifest_identity and manifest_identity!=other_report.get("manifestSha256")) or
                (cohort and not same_cohort) or
                (not cohort and report.get("configSha256") and report["configSha256"]!=other_report.get("configSha256"))):
            cli.error("Os quadros, recortes de origem e protocolo de avaliação das duas execuções devem coincidir")
        b_curves, b_swaps, b_hard = evaluate(other_candidates,crops,report["dimensions"],labels,
                                             sorted(set(args.thresholds)),args.high_score,args.large_error_px)
        extra = {"curvas-segunda.csv":(b_curves,list(b_curves[0])), "orientacao-segunda.csv":(b_swaps,list(b_swaps[0])),
                 "erros-score-alto-segunda.csv":(b_hard,HIGH_ERROR_FIELDS),
                 "erros-pareados.csv":(paired_spatial(candidates,other_candidates,crops,labels,report["dimensions"],*args.pair_thresholds),
                                        ["frame_index","landmark","first_error_px","second_error_px","change_px"])}
    args.output.mkdir(parents=True)
    write_csv(args.output/"curvas.csv",curves,list(curves[0]))
    write_csv(args.output/"orientacao.csv",swaps,list(swaps[0]))
    write_csv(args.output/"erros-score-alto.csv",hard,HIGH_ERROR_FIELDS)
    for name, (results, fields) in extra.items():
        write_csv(args.output/name,results,fields)
    (args.output/"metadata.json").write_text(json.dumps(dict(
        approvedLandmarks=len(labels), inputCandidatesSha256=digest(source),
        inputCropsSha256=digest(directory/"crops.csv"), referenceSha256=digest(args.reference) if args.reference else None,
        secondInputCandidatesSha256=digest(second_source) if second_source else None,
        pairThresholds=args.pair_thresholds if second_source else None, highScore=args.high_score, largeErrorPx=args.large_error_px,
    ), indent=2)+"\n", encoding="utf-8")


if __name__ == "__main__":
    main()

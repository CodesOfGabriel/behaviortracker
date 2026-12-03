"""Record the candidates and confidence thresholds chosen on validation before final testing."""

import argparse
import re
from pathlib import Path

from oft_dataset_registry import sha256, write_json
from oft_pose_cohort import read_json


PLAN_KIND = "oft-frozen-pose-test"
CONTRACT_FIELDS = (
    "candidate", "threshold", "model", "checkpointSha256", "initializationSha256", "modelSha256",
    "configSha256", "preprocessing", "runtimeVersion", "preprocessingRuntime", "device",
    "threads", "batchSize", "trainingVideoIds",
)


def candidate_contract(candidate):
    contract = {key: candidate.get(key) for key in CONTRACT_FIELDS}
    weights = [contract[key] for key in ("checkpointSha256", "initializationSha256", "modelSha256") if contract[key]]
    threshold = contract["threshold"]
    if (not contract["model"] or not weights or not isinstance(threshold, (float, int)) or not 0 <= threshold <= 1
            or any(not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest) for digest in weights)):
        raise ValueError("Candidato sem identidade de pesos ou limiar válido")
    return contract


def freeze(report_path, selected, output):
    report = read_json(report_path)
    if (report.get("schemaVersion") != 1 or report.get("partition") != "validation"
            or not report.get("splitsSha256") or not report.get("benchmarkPolicy")):
        raise ValueError("Use um relatório do benchmark da partição de validação")
    candidates = {item["candidate"]: item for item in report["candidates"]}
    if not selected or len(set(selected)) != len(selected) or any(name not in candidates for name in selected):
        raise ValueError("Escolha candidatos distintos que constem no benchmark de validação")
    plan = dict(schemaVersion=1, kind=PLAN_KIND, splitsSha256=report["splitsSha256"],
                benchmarkPolicy=report["benchmarkPolicy"], validationReportSha256=sha256(report_path),
                candidates=[candidate_contract(candidates[name]) for name in selected])
    output.parent.mkdir(parents=True, exist_ok=True)
    write_json(output, plan)
    return plan


def verify(plan_path, splits_sha, benchmark_policy, candidates):
    plan = read_json(plan_path)
    if (plan.get("schemaVersion") != 1 or plan.get("kind") != PLAN_KIND or plan.get("splitsSha256") != splits_sha
            or plan.get("benchmarkPolicy") != benchmark_policy or not plan.get("validationReportSha256")):
        raise ValueError("Plano de teste não corresponde às partições ou ao protocolo de validação")
    expected = {item["candidate"]: item for item in plan["candidates"]}
    actual = {item["candidate"]: candidate_contract(item) for item in candidates}
    if len(expected) != len(plan["candidates"]) or set(expected) != set(actual):
        raise ValueError("Os candidatos do teste precisam coincidir com a seleção congelada")
    for name in actual:
        if actual[name] != expected[name]:
            raise ValueError(f"Pesos, configuração ou limiar diferentes da seleção congelada: {name}")
    return dict(testPlanSha256=sha256(plan_path), validationReportSha256=plan["validationReportSha256"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--validation-report", type=Path, required=True)
    parser.add_argument("--candidate", action="append", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    freeze(args.validation_report, args.candidate, args.output)


if __name__ == "__main__":
    main()

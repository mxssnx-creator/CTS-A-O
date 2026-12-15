"""Offline regression and optional profitability gate. Run from repository root."""
import argparse
import json
import math
import runpy
import subprocess
import sys
import tempfile
from pathlib import Path

audit = runpy.run_path("scripts/check-exec-settlement.py")["audit"]
# flags, expected configs, minimum qualified paths, minimum closes, minimum
# independent entry events, minimum realized unit and sized PF (rounded down).
CASES = {
    "matrix": ([], 1191, (800,245,39), 9,6,1.504,1.291),
    "grid": (["--pullback","--short-windows"],150,(5206,1074,290),249,28,3.415,4.029),
    "overall": (["--pullback","--short-windows","--venue"],150,(5206,1074,290),20,20,1.183,1.914),
    "holdout": (["--pullback","--oct20","--venue"],150,(321,50,12),4,4,.569,.466),
}


def check_stage_progress(session):
    start = session["window"]["startT"]
    end = session["window"]["endT"]
    interval = session["settings"]["effectiveWf"]["stepH"] * 3_600_000
    required = {"validation", "real", "exec"}
    required.update(name for name in ("base", "finalShort20") if name in session["processedStageProgress"])
    expected_at = start
    if not math.isfinite(interval) or interval <= 0 or start + interval <= start:
        raise ValueError("invalid replay reporting interval")
    for snapshot in session["processedValidationProgress"]:
        at = snapshot["t"]
        if at != expected_at or at >= end:
            raise ValueError("missing or duplicate stage snapshots")
        expected_at += interval
        stages = {row["stage"]: row["progress"] for row in snapshot["stages"]}
        if len(stages) != len(snapshot["stages"]) or not required <= stages.keys():
            raise ValueError(f"incomplete stage coverage at {at}")
        for stage, proof in stages.items():
            if not proof or proof["at"] != at or not 0 <= proof["passed"] <= proof["evaluated"]:
                raise ValueError(f"invalid {stage} coverage at {at}")
            sets = proof["setPf"]
            if (not sets or sets["sets"] != proof["passed"] or sets["unavailableSets"]
                    or (sets["finiteMean"] is not None and not sets["finiteMean"] > 1)):
                raise ValueError(f"invalid positive {stage} validation evidence at {at}")
    if expected_at < end:
        raise ValueError("missing stage snapshots before the replay endpoint")


def check_stage_partitions(stages):
    lanes = stages.get("lanes", [])
    grid = stages.get("windowGrid", {}).get("windows", {})
    for name in ("base", "validation", "real", "exec", "finalShort20"):
        if name not in stages:
            continue
        rows = [lane[name] for lane in lanes if name in lane] if lanes else grid.get(name, [])
        if not rows:
            raise ValueError(f"missing {name} policy results")
        policies = [row["passingWindows"] for row in rows]
        for policy in policies:
            sets = policy["setPf"]
            if (sets["sets"] != policy["passed"] or sets["unavailableSets"]
                    or (sets["finiteSets"] and not sets["finiteMean"] > 1)):
                raise ValueError(f"invalid positive {name} policy evidence")
        total = stages[name]["passingWindows"]
        if any(sum(row[key] for row in policies) != total[key] for key in ("evaluated", "passed", "closes")):
            raise ValueError(f"{name} policy totals do not reconcile")


def evaluate(name, root):
    _, configs, minimum, closes, onsets, unit, cash = CASES[name]
    session = json.loads((root / "session.json").read_text())
    coverage = session["engine"]["coverage"]
    stages = session["processedStageProgress"]
    check_stage_progress(session)
    check_stage_partitions(stages)
    checked = audit(root)
    settled = session["execSettlement"]
    passed, factors = [], []
    for key in ("validation","real","exec"):
        stage = stages[key]
        passed.append(stage["qualified"])
        w = stage["passingWindows"]
        factors.append(w["gp"]/w["gl"] if w["gl"] else math.inf if w["gp"] else 0)
    print(name, "qualified", passed, "selection", factors, checked, flush=True)
    if not coverage["evaluated"] == coverage["expectedCombos"] >= configs:
        raise ValueError("configuration coverage")
    if any(n < floor for n, floor in zip(passed, minimum)) or not all(p > 1 for p in factors):
        raise ValueError("stage regression")
    if not (checked["matched"] == checked["execSettled"] == checked["funded"]
            == settled["settledOrders"] >= closes and checked["distinctOnsets"] >= onsets
            and settled["heldOrders"] == checked["held"] and not settled["unknownAllocations"]
            and not settled["unfunded"]):
        raise ValueError("order coverage or reconciliation")
    for field, measured, floor in (("unitPf","fundedPf",unit),("cashPf","cashPf",cash)):
        value = checked[measured]
        if not (isinstance(value,(int,float)) and math.isfinite(value) and value >= floor
                and math.isclose(value,settled[field],abs_tol=1e-10)):
            raise ValueError(field + " regression")
    return (all(a < b for a,b in zip(factors,factors[1:]))
            and checked["fundedPf"] > 1 and checked["cashPf"] > 1)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require-positive",action="store_true",help="Require rising selection PF and both realized PFs above 1 in every window")
    parser.add_argument("--case",choices=CASES,action="append")
    args = parser.parse_args()
    failed, weak = [], []
    for name in args.case or CASES:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)/name
            try:
                subprocess.run([sys.executable,"scripts/compare-stage-lanes.py",
                                "matrix" if name == "matrix" else "ranges",str(root),
                                *CASES[name][0]], check=True)
                if not evaluate(name, root):
                    weak.append(name)
            except Exception as error:
                failed.append(name)
                print(name, error, file=sys.stderr)
                if (root/"log").exists():
                    print((root/"log").read_text()[-1500:], file=sys.stderr)
    print("Regression failures", failed, "Profitability targets missed", weak)
    sys.exit(1 if failed else 2 if weak and args.require_positive else 0)

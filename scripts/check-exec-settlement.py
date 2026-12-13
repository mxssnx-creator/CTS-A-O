"""Reconcile the Exec cohort with exact order outcomes exported by compare-stage-lanes.py."""
import argparse
import hashlib
import json
import math
from pathlib import Path


def records(root, manifest):
    for chunk in manifest["chunks"]:
        data = (root / chunk["path"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != chunk["sha256"]:
            raise ValueError("damaged order data")
        for line in data.splitlines():
            yield json.loads(line)


def audit(root):
    raw = json.loads((root / "raw.json").read_text())
    summary = json.loads((root / "session.json").read_text())
    if not raw.get("processedStageProgress", {}).get("exec"):
        raise ValueError("missing Exec stage")
    orders = raw["trades"].copy()
    if manifest := raw.get("arraySidecars", {}).get("trades"):
        orders.extend(row[2] for row in records(root, manifest))
    key = lambda t: (t["cfg"], t["sym"], t["side"], t["entryT"])
    admitted = {key(t): t for t in orders}
    if len(admitted) != len(orders) or any(key(t) in admitted for t in raw["openEnd"]):
        raise ValueError("duplicate or still-open Exec order")
    source = {}
    configs = {}
    for row in records(root, raw.get("tapeTradesSidecar", {"chunks": []})):
        if row[0] == "t":
            configs[row[1]] = row[2]["id"]
        elif row[0] == "r":
            sym, side, entry, end, net = row[3][:5]
            k = configs[row[1]], sym, side, entry
            if k in admitted:
                if k in source:
                    raise ValueError(f"ambiguous outcome {k}")
                source[k] = (end, net)
    for k, trade in admitted.items():
        end, net = source[k]
        if (end != trade["exitT"] or not math.isclose(net, trade["unitR"], abs_tol=1e-12)
                or not math.isclose(net * trade["mult"], trade["r"], abs_tol=1e-12)):
            raise ValueError(f"exit or volume mismatch {k}")
    def factor(values):
        gains = math.fsum(max(0, v) for v in values)
        losses = math.fsum(max(0, -v) for v in values)
        return gains / losses if losses else None
    pf = factor([v[1] for v in source.values()])
    total = summary["total"]
    funded = total["fundedCounts"]["settledOrders"]
    if funded == len(orders) and pf is not None and not math.isclose(pf, total["pfR"], abs_tol=1e-10):
        raise ValueError("funded and Exec PF disagree on identical orders")
    return dict(execSettled=len(orders), matched=len(source), funded=funded,
                distinctOnsets=len({k[1:] for k in admitted}), execOutcomePf=pf,
                fundedPf=total["pfR"], cashPf=total["cashPfDiagnostic"] if funded else None,
                held=total["fundedCounts"]["openOrders"], net=total["net"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path, nargs="+")
    for folder in parser.parse_args().session:
        result = audit(folder)
        print(folder.name, json.dumps(result, allow_nan=False))

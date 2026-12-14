"""Reconcile the Exec cohort with its tape outcomes and funded allocations."""
import argparse
import json
import subprocess
from pathlib import Path

AUDITOR = Path(__file__).with_suffix(".mjs").resolve()


def audit(root):
    result = subprocess.run(
        ["node", "--no-warnings", AUDITOR, root], check=True, stdout=subprocess.PIPE, text=True
    )
    return json.loads(result.stdout)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session", type=Path, nargs="+")
    for folder in parser.parse_args().session:
        result = audit(folder)
        print(folder.name, json.dumps(result, allow_nan=False))

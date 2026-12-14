#!/usr/bin/env python3
"""Replay the scoped Micro study from a public, recorded candle feed."""
import argparse
import datetime as dt
import gzip
from itertools import product
import json
import os
from pathlib import Path
import subprocess


def block(count, *, base=False):
    return {
        "long": count if base else 0,
        "short": 0 if base else count,
        "minimal": 0,
        "shortPolarity": "positive",
        "minimalPolarity": "positive",
    }



def previous_ranges():
    """The previous signed automatic range, including the former opposite Main semantics."""
    return {
        stage: [
            dict(long=long, short=short, minimal=last, shortPolarity=short_sign, minimalPolarity=last_sign)
            for long, short, last, short_sign in product(longs, shorts, range(6), ("positive", "negative"))
            for last_sign in (("positive", "negative") if last else ("positive",))
        ]
        for stage, longs, shorts in (
            ("base", range(10, 61, 10), (4, 6, 8, 9, 12, 15, 16)),
            ("validation", (0,), (4, 8, 10, 12, 16, 20)),
            ("real", (0,), (4, 8, 10, 12, 16, 20, 24, 28, 30)),
            ("exec", (0,), (4, 8, 10, 12, 16, 20, 24, 28, 30)),
        )
    }

def utc(date):
    return dt.datetime.fromisoformat(date + "T00:00:00+00:00")


def stamp(date):
    return int(date.timestamp() * 1_000)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--feed", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--profile", choices=["kn-intense", "cts-c", "adx", "all", "confirmed-cts", "all-with-confirmed"], default="kn-intense")
    parser.add_argument("--windows", choices=["study", "ranges", "previous-ranges"], default="study")
    parser.add_argument("--final-short20", action="store_true", help="Require a separate Short 20 Exec proof before execution")
    parser.add_argument("--stack", action="store_true", help="Allow multiple distinct strategy sets per symbol and side")
    parser.add_argument("--symbols", type=int, default=15)
    parser.add_argument("--start", help="First scored day (UTC). Defaults to 24 h before the last available close.")
    parser.add_argument("--end", help="Exclusive scoring end day (UTC). Defaults to the last available close.")
    parser.add_argument("--pre-hours", type=int, default=72)
    parser.add_argument("--warmup-hours", type=int, default=24)
    parser.add_argument("--hold", type=int, default=10)
    parser.add_argument("--base-pf", type=float, default=1.02)
    parser.add_argument("--main-pf", type=float, default=1.45)
    parser.add_argument("--auto-max-increase", type=float)
    parser.add_argument("--auto-support-weighted", action="store_true")
    parser.add_argument("--auto-samples", type=int, default=12)
    parser.add_argument("--auto-recalc", type=int, default=12)
    parser.add_argument("--stage-increase", type=int, default=10)
    parser.add_argument("--auto-ratio", type=int, default=8)
    args = parser.parse_args()
    if not 0 < args.warmup_hours < args.pre_hours or args.symbols < 1:
        parser.error("Choose at least one symbol and positive stage warmup shorter than prehistory")
    feed, out = args.feed.resolve(), args.out.resolve()
    opener = gzip.open if feed.suffix == ".gz" else open
    with opener(feed, "rt") as source:
        minute = {key.split("|")[0]: rows for key, rows in json.load(source)["candles"].items() if key.endswith("|1")}
    symbols = list(minute)[:args.symbols]
    if len(symbols) != args.symbols:
        parser.error("The feed has fewer minute symbols than requested")
    end = utc(args.end) if args.end else dt.datetime.fromtimestamp(
        (min(minute[symbol][-1]["t"] for symbol in symbols) + 60_000) / 1_000, tz=dt.timezone.utc)
    start = utc(args.start) if args.start else end - dt.timedelta(hours=24)
    pre = start - dt.timedelta(hours=args.pre_hours)
    warmup = start - dt.timedelta(hours=args.warmup_hours)
    for symbol in symbols:
        rows = [row for row in minute[symbol] if stamp(pre) <= row["t"] < stamp(end)]
        count = (stamp(end) - stamp(pre)) // 60_000
        if not rows or len(rows) != count or any(row["t"] != stamp(pre) + i * 60_000 for i, row in enumerate(rows)):
            parser.error(f"{symbol} has missing minute history in the requested window")
    run_hours = int((end - start).total_seconds() // 3_600)
    if run_hours < 1:
        parser.error("Scoring end must be after start")
    profiles = {
        "kn-intense": ["micro-1-kn-intense"],
        "cts-c": ["micro-1-c-trend-efficiency-20", "micro-1-c-trend-adx-20"],
        "adx": ["micro-1-adx-pullback-selective"],
        "confirmed-cts": ["micro-1-c-break-activity-20", "minimal-c-efficiency-confirmed-10"],
    }
    micro = ["micro-1-kn-thin", *profiles["kn-intense"], *profiles["cts-c"], *profiles["adx"]]
    if args.profile == "all":
        names = micro
    elif args.profile == "all-with-confirmed":
        names = [*micro, *profiles["confirmed-cts"]]
    else:
        names = profiles[args.profile]
    settings = {
        "forceSymbols": symbols, "tfMin": 1, "tfs": [1], "historyDays": 13,
        "focus": [f"follow|{name}@m1" for name in names], "pinned": [], "disabledKinds": [],
        "live": {"enabled": False}, "signals": {"enabled": False}, "exitStrategy": {"enabled": False},
        "toggles": dict(normal=True, trailing=True, axis=False, block=False, blockActive=False,
                        dca=False, dcaActive=False, exit=False),
        "gates": dict(baseMicroMinPf=args.base_pf, rangeMinPf={"micro": args.main_pf}, baseRangeLastN={"micro": 30}),
        "grid": dict(tp=[], minimal=False, short=False, general=False, long=False,
                     lowRange={"enabled": False}, minimalPlus=False,
                     micro=dict(ownInds=False, minTf=1, maxHoldMin=args.hold, holdAuto=False,
                                tp=[.002, .003, .004, .006], slOfTp=[.75, 1.25], trailOfTp=[0, .65])),
    }
    if args.profile in ("confirmed-cts", "all-with-confirmed"):
        settings["grid"]["minimal"] = dict(tp=[.004, .006, .008], slOfTp=[.75, 1.25],
                                            trailOfTp=[0, .65], minTf=1, maxHoldMin=18, holdAuto=False)
    policy = dict(rollingBase=True, baseScope="context", validationN=4, realN=2, execN=2,
                  stageIncreasePct=args.stage_increase, reportDetail="summary",
                  autoPf=dict(mode="independent", ratio=args.auto_ratio, samples=args.auto_samples, recalcEvery=args.auto_recalc),
                  windowGrid={"base": [block(n, base=True) for n in (6, 10, 20)],
                              "validation": [block(n) for n in (4, 10)],
                              "real": [block(n) for n in (2, 4)], "exec": [block(n) for n in (2, 4)]})
    if args.auto_support_weighted:
        policy["autoPf"]["supportWeighted"] = True
    if args.auto_max_increase is not None:
        policy["autoPf"]["maxIncrease"] = args.auto_max_increase
    if args.windows == "ranges":
        policy.update(windowGrid="auto", finalShort20=args.final_short20)
    elif args.windows == "previous-ranges":
        policy.update(windowGrid=previous_ranges(), finalShort20=args.final_short20)
    if args.final_short20 and args.windows == "study":
        policy["finalShort20"] = True
    workflow = dict(continuous=True, onePerPairEvent=False, execVenueOwnership=not args.stack,
                    recordValidation="summary", processedStages=policy,
                    processedWarmup=dict(fromT=stamp(warmup), baseCutT=stamp(warmup), untilT=stamp(start)))
    out.mkdir(parents=True, exist_ok=False)
    desk = out / "desk.json"
    desk.write_text(json.dumps({"settings": settings, "wf": workflow}, indent=2))
    settings_env = dict(os.environ, CTS_CORE_VARIANTS="0", CTS_CORE_WORKERS="2", CTS_CORE_LIVE="0",
                        CTS_CORE_STATE="off", CTS_CORE_AUTOSTART="0", CTS_CORE_COMPARE="0",
                        MALLOC_ARENA_MAX="2", MALLOC_MMAP_THRESHOLD_="1048576")
    with (out / "log").open("w") as log:
        subprocess.run(["node", "--expose-gc", "--no-warnings", "--require", "./scripts/lib/core-test-offline-guard.cjs",
                        "scripts/core-session.mjs", "--feed", str(feed), "--symbols", str(len(symbols)),
                        "--end-at", end.isoformat(), "--evaluation-from", pre.isoformat(), "--selection-hours",
                        str(args.pre_hours), "--replay-preload-all", "--desk", str(desk), "--signals", "off",
                        "--run", str(run_hours), "--pre", str(args.pre_hours), "--chunk-allocations",
                        "--out", str(out / "session"), "--dump", str(out / "raw.json"),
                        "--html", str(out / "html"), "--no-archive", "--quiet", "true"],
                       check=True, env=settings_env, stdout=log, stderr=subprocess.STDOUT,
                       cwd=Path(__file__).resolve().parents[1])


if __name__ == "__main__":
    main()

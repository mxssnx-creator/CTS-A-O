"""Reproduce the CTS-A-O stage comparison offline with Node 24, from the repository root."""
import argparse
import gzip
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("profile", choices=["411", "422", "joint", "joint-axis", "matrix", "kn", "ranges"])
parser.add_argument("out", type=Path)
parser.add_argument("--short20", action="store_true", help="Additional final gate for kn and ranges")
parser.add_argument("--second", action="store_true", help="Use the second cached October feed")
parser.add_argument("--third", action="store_true", help="Use the October stability window")
parser.add_argument("--pullback", action="store_true", help="Require a 10m impulse and 5m pullback inside Exec")
parser.add_argument("--short-windows", action="store_true", help="Add Base 3 to native lanes or Base 3 and Main 2 to the grid")
parser.add_argument("--next-day", action="store_true", help="Use the following 24 hours")
parser.add_argument("--oct20", action="store_true", help="Separate 48-hour archive, 24-hour scoring window")
parser.add_argument("--fast-grid", action="store_true", help="Test Base 3/6, Main 2/4, Real and Exec 1/2")
parser.add_argument("--native", action="store_true", help="Use persistent-compatible named policies and record admissions")
parser.add_argument("--venue", action="store_true", help="Reserve aggregate venue ownership inside Exec")
parser.add_argument("--independent-entries", action="store_true",
                    help="Run the historical matrix with independent same-onset config entries.")
args = parser.parse_args()
if args.independent_entries and args.profile != "matrix":
    parser.error("--independent-entries requires matrix")
grid = args.profile in ("kn", "ranges")
if args.native and not grid:
    parser.error("Use --native with kn or ranges")
if args.venue and not grid:
    parser.error("Use --venue with kn or ranges")
if args.short20 and not grid:
    parser.error("Short 20 needs a grid")
feed = Path("docs/relate-evidence-20261027/reproduction-feed.json.gz" if args.second else
            "docs/main-processing-audit-20261029/feed-8-symbols-72h.json.gz")
if args.third:
    if args.second: parser.error("Choose one replay feed")
    feed = Path("docs/relate-evidence-20261027/stability-second-window/feed.json.gz")
if args.next_day:
    if args.second or args.third: parser.error("Choose one replay feed")
    feed = Path("docs/micro-optimization-2026-10-20/reproduction-feed.json.gz")
if args.short_windows and not grid: parser.error("Short windows require a grid")
if args.oct20:
    if args.second or args.third or args.next_day or not grid: parser.error("Choose one grid archive")
    feed = Path("docs/micro-24-sim-2026-10-21/reproduction-feed.json.gz")
if args.fast_grid and (not grid or args.short_windows): parser.error("Choose one grid")
with gzip.open(feed, "rt") as source:
    candles = json.load(source)["candles"]
symbols = [key.split("|")[0] for key in candles if key.endswith("|1")][:8]
hour = 3600000
end = min(candles[s + "|1"][-1]["t"] for s in symbols) + 60000

def iso(timestamp):
    return datetime.fromtimestamp(timestamp/1000, timezone.utc).isoformat()

def block(n, base=False):
    return dict(long=n if base else 0, short=0 if base else n, minimal=0,
                shortPolarity="positive", minimalPolarity="positive")

if grid:
    filename = "kn-only" if args.profile == "kn" else "short-range-desk"
    desk = json.loads(Path("docs/stage-lanes",filename+".json").read_text())
    windows = {key:[block(n,key=="base") for n in values] for key,values in
               dict(base=[6,10,20],validation=[4,10,20],real=[2,10,20],exec=[2,10,20]).items()}
    if args.short_windows:
        windows["base"].insert(0,block(3,True))
        windows["validation"].insert(0,block(2))
    if args.fast_grid:
        windows = {key:[block(n,key=="base") for n in values] for key,values in
                   dict(base=[3,6], validation=[2,4], real=[1,2], exec=[1,2]).items()}
    warm = 36 if args.oct20 else 48
    wf = dict(processedStages=dict(windowGrid=windows, rollingBase=True, execPullback=args.pullback, finalShort20=args.short20,
              baseScope="context", validationN=4,realN=2,execN=2, reportDetail="summary",
              autoPf=dict(mode="independent",ratio=1,samples=12,recalcEvery=12)),
              execVenueOwnership=args.venue,continuous=True,decisionMin=1,recordValidation="summary",
              processedWarmup=dict(fromT=end-warm*hour,baseCutT=end-warm*hour,untilT=end-24*hour))
    if args.native:
        if args.short20: parser.error("Final Short 20 is an offline grid feature")
        policy = wf["processedStages"]
        for field in ("rollingBase", "windowGrid", "finalShort20"):
            del policy[field]
        policy.update(stageIncreasePct=10, lanes=[
            dict(id=f"{b}-{m}-{r}-{e}", baseBlock=block(b,True), validationN=m, realN=r, execN=e,
                 blocks=dict(validation=block(m), real=block(r), exec=block(e)))
            for b in ([3,6] if args.short_windows else [6])
            for m in (4,10) for r in (2,10) for e in (2,10)])
        wf.update(causalBase=True, onePerPairEvent=False)
    extra = ["--signals","off","--wf",json.dumps(wf),"--quiet","true"]
    pre,run,history,capital,pct = (24 if args.oct20 else 48),24,(48 if args.oct20 else 72),1000,.002
else:
    desk = json.loads(Path("docs/execution-audit-20261030/evidence/exact-lastn-desk.json").read_text())
    wf = desk["wf"]
    n = 1 if args.profile == "411" else 2
    wf["processedStages"].update(validationN=4,realN=n,execN=n,execPullback=args.pullback)
    if args.profile.startswith("joint"):
        wf["processedStages"]["lanes"] = [dict(id="4-%d-%d"%(i,i),validationN=4,realN=i,execN=i) for i in (1,2)]
    if args.profile == "matrix":
        wf["onePerPairEvent"] = not args.independent_entries
        wf["processedStages"]["lanes"] = [dict(id=f"{a}-{b}-{c}",validationN=a,realN=b,execN=c)
            for a in (4,6,10,20) for b in (1,2,4,10,20) for c in (1,2,4,10,20)]
    if args.profile in ("joint-axis","matrix"):
        desk["settings"]["toggles"].update(axis=True,dca=False)
        wf["toggles"] = desk["settings"]["toggles"]
        wf["relate"] = desk["settings"]["relate"] = dict(enabled=True)
    wf["cost"] = .00192
    extra = ["--tape-trades-all"]
    pre,run,history,capital,pct = 12,12,24,10,.001

desk["settings"].update(forceSymbols=symbols,symbols=len(symbols),live=dict(enabled=False),
    cost=.00192,fees=dict(taker=.0008,maker=.0005,slippage=0,slippageRatio=.2,
                         mode="auto",entry="taker",exit="taker"))
out = args.out
out.mkdir(parents=True,exist_ok=False)
(out/"desk.json").write_text(json.dumps(desk,indent=2))
env = dict(os.environ,CTS_CORE_VARIANTS="0",CTS_CORE_WORKERS="2" if grid else "1",CTS_CORE_LIVE="0",
           CTS_CORE_STATE="off",CTS_CORE_AUTOSTART="0",CTS_CORE_COMPARE="0",MALLOC_ARENA_MAX="2",
           MALLOC_MMAP_THRESHOLD_="1048576")
cmd = ["node","--expose-gc","--no-warnings","--require","./scripts/lib/core-test-offline-guard.cjs",
       "scripts/core-session.mjs","--feed",feed,"--desk",out/"desk.json","--symbols",str(len(symbols)),
       "--pre",str(pre),"--run",str(run),"--end-at",iso(end),"--evaluation-from",iso(end-history*hour),
       "--selection-hours",str(run),"--replay-preload-all","--balance",str(capital),"--pct",str(pct),
       "--leverage","10","--out",out/"session","--dump",out/"raw.json","--chunk-allocations","--no-archive",*extra]
if args.native:
    if args.fast_grid: parser.error("Native profile uses explicit named windows")
    env["CTS_NATIVE_TRACE"] = str((out/"admissions.jsonl").resolve())
    cmd[1:1] = ["--import","./scripts/lib/record-native-lanes.mjs"]
with (out/"log").open("w") as log:
    subprocess.run(cmd,env=env,stdout=log,stderr=subprocess.STDOUT,check=True)
result=json.loads((out/"session.json").read_text())
total=result["total"]
if sum(h["fundedCounts"]["settledOrders"] for h in result["hours"])!=total["fundedCounts"]["settledOrders"]:
    raise ValueError("unreconciled hourly orders")
print(args.profile, total["fundedCounts"], "settled PF",total["pfR"])

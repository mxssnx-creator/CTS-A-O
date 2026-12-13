// Offline instrumentation only. Observe accepted orders before knowing their outcome.
import { isMainThread } from "node:worker_threads";
import { openSync, writeSync } from "node:fs";
import { ProcessedLaneReplay } from "../../src/core/sim/processed-replay.ts";
if (isMainThread && process.env.CTS_NATIVE_TRACE) {
  if (!globalThis[Symbol.for("cts.core.offline.guard")] || process.env.CTS_CORE_LIVE !== "0")
    throw new Error("Recording requires offline replay");
  const proto = ProcessedLaneReplay.prototype;
  const { enter, settle } = proto;
  const open = new WeakMap();
  let fd, owner, seq = 0;
  const write = row => writeSync(fd, JSON.stringify(row) + "\n");
  proto.enter = function (tp, sym, side, at, floor, base, allow = true) {
    if (!owner) {
      owner = this;
      fd = openSync(process.env.CTS_NATIVE_TRACE, "wx");
      write(["policy", this.policy]);
    }
    if (owner !== this) throw new Error("multiple simulations in one trace");
    const checks = new Map();
    const recorded = base && ((...args) => {
      const key = JSON.stringify(args);
      if (!checks.has(key)) checks.set(key, base(...args));
      return checks.get(key);
    });
    const row = enter.call(this, tp, sym, side, at, floor, recorded, allow);
    open.set(row, ++seq);
    write(["enter", seq, tp.id, tp.ind, tp.kind, sym, side, at, floor, [...checks], allow, row.stage, tp.protect.sl]);
    return row;
  };
  proto.settle = function (row, t, value) {
    settle.call(this, row, t, value);
    write(["close", open.get(row), t, value]);
  };
}

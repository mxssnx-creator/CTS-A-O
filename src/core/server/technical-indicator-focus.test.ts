import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreRuntime } from "./runtime.server.ts";
import { CoreDb } from "./db.server.ts";
import { DEFAULT_SETTINGS, PREVIOUS_DEFAULT_FOCUS_39 } from "../config.ts";
import { CLASSIC_TECHNICAL_IDS } from "../indications/technical-catalog.ts";
import { INDICATIONS } from "../indications/registry.ts";

test("technical Settings catalog covers every registered RSI, PSAR, Bollinger, trend and reversal identity", () => {
  const kinds = new Set(["rsi", "sar", "bollinger", "trend", "trend-reversal"]);
  const registered = INDICATIONS.filter((source) => kinds.has(source.kind)).map((source) => source.id).sort();
  assert.deepEqual([...CLASSIC_TECHNICAL_IDS].sort(), registered);
  assert.equal(new Set(CLASSIC_TECHNICAL_IDS).size, CLASSIC_TECHNICAL_IDS.length);
});

test("v40 adds the full technical candidate catalog only to the unchanged factory focus", () => {
  const db = new CoreDb(":memory:");
  db.kvSet("wfCapsV", 39);
  db.kvSet("settings", { focus: [...PREVIOUS_DEFAULT_FOCUS_39], disabledKinds: ["sar"] });
  db.kvSet("presets", [
    { id: "factory", settings: { focus: [...PREVIOUS_DEFAULT_FOCUS_39] }, wf: {} },
    { id: "custom", settings: { focus: ["follow|ema-9-21"] }, wf: {} },
    { id: "all", settings: { focus: [] }, wf: {} },
  ]);

  const runtime = new CoreRuntime(db, undefined, { market: "synthetic" });
  try {
    assert.deepEqual(runtime.settings.focus, DEFAULT_SETTINGS.focus);
    assert.ok(runtime.settings.focus.includes("follow|rsi-cross-revert-14-25-75"));
    assert.ok(runtime.settings.focus.includes("follow|psar-flip-0.02-0.2"));
    assert.ok(runtime.settings.focus.includes("follow|bb-squeeze-20-2"));
    assert.ok(runtime.settings.focus.includes("follow|adx-di-14-25"));
    assert.ok(runtime.settings.focus.includes("follow|trend-reversal-rsi-v2-12"));
    assert.deepEqual(runtime.settings.disabledKinds, ["sar"], "a deliberate type disable is preserved");
    assert.equal(db.kvGet<number>("wfCapsV"), 40);
    const backup = db.kvGet<{ settings?: { focus: string[] }; presets: Array<{ id: string }> }>("technicalIndicatorFocusBeforeV40");
    assert.deepEqual(backup?.settings?.focus, PREVIOUS_DEFAULT_FOCUS_39);
    assert.deepEqual(backup?.presets.map((x) => x.id), ["factory"]);
    const presets = db.kvGet<Array<{ id: string; settings: { focus: string[] } }>>("presets")!;
    assert.deepEqual(presets.map((x) => x.settings.focus), [
      DEFAULT_SETTINGS.focus,
      ["follow|ema-9-21"],
      [],
    ]);
    assert.ok(CLASSIC_TECHNICAL_IDS.length > 200);
  } finally {
    runtime.dispose();
  }
});

test("v40 preserves explicit custom, reordered and empty source selections", () => {
  for (const focus of [["follow|ema-9-21"], [...PREVIOUS_DEFAULT_FOCUS_39].reverse(), []]) {
    const db = new CoreDb(":memory:");
    db.kvSet("wfCapsV", 39);
    db.kvSet("settings", { focus });
    const runtime = new CoreRuntime(db, undefined, { market: "synthetic" });
    try {
      assert.deepEqual(runtime.settings.focus, focus);
      assert.equal(db.kvGet("technicalIndicatorFocusBeforeV40"), undefined);
    } finally {
      runtime.dispose();
    }
  }
});

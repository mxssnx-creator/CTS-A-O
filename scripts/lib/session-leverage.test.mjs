import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { FALLBACK_LEVERAGE, sessionLeverage } from "./session-leverage.mjs";

const table = { "A-USDT": { long: 500, short: 200 } };

test("max takes the contract's side maximum; an unlisted symbol is charged at the fallback", () => {
  const l = sessionLeverage("max", table, ["A-USDT", "B-USDT"]);
  assert.equal(l.of({ sym: "A-USDT", side: 1 }), 500);
  assert.equal(l.of({ sym: "A-USDT", side: -1 }), 200);
  assert.equal(l.of({ sym: "B-USDT", side: 1 }), FALLBACK_LEVERAGE);
  assert.equal(l.label, "max 200–500 (1 unlisted at 10)");
});

test("a number stays flat and a bad value is refused", () => {
  assert.equal(sessionLeverage("20").of({ sym: "A-USDT", side: 1 }), 20);
  assert.throws(() => sessionLeverage("lots"));
});

test("the recorded exchange table holds positive maxima per side", () => {
  const { maxLeverage } = JSON.parse(readFileSync(new URL("./bingx-max-leverage.json", import.meta.url), "utf8"));
  for (const v of Object.values(maxLeverage)) assert.ok(v.long >= 1 && v.short >= 1);
});

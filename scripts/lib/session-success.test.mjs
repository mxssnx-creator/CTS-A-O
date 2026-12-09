import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sessionVerdict, verdictMarkdown } from "./session-success.mjs";

const real = JSON.parse(readFileSync(new URL("../../docs/session-24h/data.json", import.meta.url), "utf8"));
const group = (v, g) => v.rows.filter((r) => r.group === g);

test("a recorded real session passes the facts and is judged honestly on success (PF 0.90 misses PF 1.25)", () => {
  const v = sessionVerdict(real, { symbols: 12 });
  assert.ok(v.allFactsPass, JSON.stringify(v.rows.filter((r) => !r.ok && r.group !== "success")));
  const pf = v.rows.find((r) => r.name.startsWith("final PF"));
  assert.equal(pf.ok, false);
  assert.equal(v.successPass, false);
  assert.match(verdictMarkdown(v), /\| success \| final PF/);
});
test("correctness catches a tampered total", () => {
  const bad = structuredClone(real);
  bad.total.net += 5;
  const v = sessionVerdict(bad);
  assert.ok(group(v, "correctness").some((r) => !r.ok));
  assert.equal(v.allFactsPass, false);
});
test("integrity fails when the report's own check fails or none ran", () => {
  const bad = structuredClone(real);
  bad.checks[0].ok = false;
  assert.equal(sessionVerdict(bad).rows.find((r) => r.group === "integrity").ok, false);
  assert.equal(sessionVerdict({ ...real, checks: [], checksOk: true }).rows.find((r) => r.group === "integrity").ok, false);
});
test("functionality fails on a short universe and on a run with no orders", () => {
  assert.equal(sessionVerdict(real, { symbols: 60 }).rows.find((r) => r.name.includes("universe")).ok, false);
  const empty = structuredClone(real);
  empty.total.orders = 0;
  assert.equal(sessionVerdict(empty).rows.find((r) => r.name === "orders were executed").ok, false);
});
test("success follows the targets, and passes only when every target is met", () => {
  const ok = structuredClone(real);
  ok.total.pf = 1.4;
  for (const k of ["ranges", "classes", "types"]) for (const r of ok[k]) r.pf = 1.5;
  ok.hours.forEach((h) => { h.orders = 1; });
  ok.hours.forEach((h) => { h.net = 1; });
  const v = sessionVerdict(ok, { minOrders: 100 });
  assert.equal(group(v, "success").every((r) => r.ok), true, JSON.stringify(group(v, "success").filter((r) => !r.ok)));
  assert.equal(sessionVerdict(ok, { minPf: 2 }).successPass, false);
});
test("empty or malformed input never throws and never passes", () => {
  for (const x of [{}, null, { total: {}, hours: "x" }]) {
    const v = sessionVerdict(x);
    assert.equal(v.allFactsPass, false);
    assert.equal(v.successPass, false);
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { keepEdits } from "./keep-edits.ts";

test("an edit made while a save is in flight survives the reload; everything else is the server's copy", () => {
  const sent = { live: { enabled: true, max: 5 }, gates: { typeMinPf: { dca: 1.2, axis: 1.1 } }, tp: [1, 2], old: 1 };
  const fresh = { live: { enabled: true, max: 8 }, gates: { typeMinPf: { dca: 1.2, axis: 1.1 }, added: 3 }, tp: [1, 2, 3] };
  assert.equal(keepEdits<unknown>(sent, structuredClone(sent), fresh), fresh, "no edit: the server's copy itself");
  const edited = { live: { enabled: false, max: 5 }, gates: { typeMinPf: { axis: 1.1 } }, tp: [1, 2], old: 1 };
  assert.deepEqual(keepEdits<unknown>(edited, sent, fresh),
    { live: { enabled: false, max: 8 }, gates: { typeMinPf: { axis: 1.1 }, added: 3 }, tp: [1, 2, 3] });
  assert.deepEqual(keepEdits<unknown>({ ...sent, tp: [9] }, sent, fresh), { ...fresh, tp: [9] }, "a list is kept whole");
});

test("an edit taken back equals the saved settings again, in the server's key order", () => {
  const sent = { b: 1, a: { x: 1, y: 2 } }, fresh = { a: { y: 2, x: 2 }, b: 1 };
  assert.equal(JSON.stringify(keepEdits({ b: 1, a: { x: 2, y: 2 } }, sent, fresh)), JSON.stringify(fresh));
});

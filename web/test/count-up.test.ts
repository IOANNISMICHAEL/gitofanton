import { test } from "node:test";
import assert from "node:assert/strict";
import { COUNT_UP_DURATION_MS, countUpValue } from "../lib/count-up.ts";

test("countUpValue clamps negative elapsed times to 0 and never returns a negative", () => {
  for (const elapsed of [-1000, -16.7, -0.001]) {
    const v = countUpValue(73_000, elapsed);
    assert.equal(v, 0);
    assert.ok(v >= 0);
  }
});

test("countUpValue returns 0 at elapsed 0, an intermediate count mid-animation, and the exact value at and past duration", () => {
  const target = 73_000;
  assert.equal(countUpValue(target, 0), 0);

  const mid = countUpValue(target, COUNT_UP_DURATION_MS / 2);
  assert.ok(mid > 0 && mid < target, `expected 0 < ${mid} < ${target}`);

  assert.equal(countUpValue(target, COUNT_UP_DURATION_MS), target);
  assert.equal(countUpValue(target, COUNT_UP_DURATION_MS + 500), target);
});

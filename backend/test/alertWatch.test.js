// backend/src/alertWatch.js (§5.134 step 4): the dedupe, the error scrubbing and the startup settings check, and
// that each failure that used to be log-only now names its kind. No Redis, Monday or network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { safeError, onceEvery, missingSettings, REQUIRED_SETTINGS } = require("../src/alertWatch.js");

test("onceEvery: one per key per window", () => {
  let t = 0;
  const once = onceEvery(1000, () => t);
  assert.equal(once("a"), true);
  assert.equal(once("a"), false);
  assert.equal(once("b"), true);
  t = 1000;
  assert.equal(once("a"), true);
});

test("onceEvery keeps at most max keys", () => {
  const once = onceEvery(1000, () => 0, 2);
  once("a"); once("b"); once("c");
  assert.equal(once("a"), true, "the oldest key was forgotten");
});

test("safeError blanks emails and formatted phones, keeps item ids, cuts to 200", () => {
  const s = safeError(new Error("x jane@example.com (516) 555-1234 +15165551234 item 18407459988"));
  assert.ok(!/example\.com|555/.test(s), s);
  assert.match(s, /18407459988/);
  assert.equal(safeError("y".repeat(300)).length, 200);
});

test("missingSettings names only the unset required variables", () => {
  const all = Object.fromEntries(REQUIRED_SETTINGS.map((k) => [k, "x"]));
  assert.deepEqual(missingSettings(all), []);
  assert.deepEqual(missingSettings({ ...all, REDIS_URL: "" }), ["REDIS_URL"]);
});

test("each log-only failure now sends its kind", () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, "../src", f), "utf8");
  assert.match(src("cron.js"), /acquireCronLock\(\)\.catch\(\(err\) => \{[\s\S]*?kind: "reorder-cron-skipped"/);
  assert.match(src("queue.js"), /DEAD LETTER[\s\S]*?kind: "monday-write-dead"/);
  for (const k of ["insurance-card-not-attached", "help-message-not-saved", "started-without-settings"]) {
    assert.ok(src("index.js").includes(`kind: "${k}"`), k);
  }
  assert.match(src("index.js"), /alertOncePerHour\(`unhandled:/);
});

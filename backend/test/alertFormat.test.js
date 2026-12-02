// Port of command-center-test services/monday-gateway/alertFormat.test.mjs (§5.134 step 2): the format's own cases.
const test = require("node:test");
const assert = require("node:assert/strict");
const { formatAlert, alertMeta, cleanKind, cleanSvc, runbookUrl, asciiHeader, LEVEL_PRIORITY } = require("../src/alertFormat.js");

const base = {
  svc: "automate-dvs", repo: "automate-dvs", kind: "epaces-down", level: "warn",
  what: "ePACES not answering, DVS queue paused",
  impact: "12 DVS rows waiting; nothing lost", check: "ePACES login page; /healthz",
  detail: "Trigger: Page.click timeout", ids: { item: 123, pcn: "1796" }, tags: ["warning"],
};

test("formatAlert builds the title, tags, priority, body and runbook link", () => {
  const a = formatAlert(base);
  assert.equal(a.title, "automate-dvs: ePACES not answering, DVS queue paused");
  assert.deepEqual(a.tags, ["lvl-warn", "svc-automate-dvs", "kind-epaces-down", "warning"]);
  assert.equal(a.priority, 4);
  assert.equal(a.message, [
    "Impact: 12 DVS rows waiting; nothing lost",
    "Check: ePACES login page; /healthz",
    "Trigger: Page.click timeout",
    "Ids: item 123, pcn 1796",
    "Runbook: https://github.com/medically-modern/automate-dvs/blob/main/docs/alerts.md#epaces-down",
  ].join("\n"));
  assert.equal(a.click, "https://github.com/medically-modern/automate-dvs/blob/main/docs/alerts.md#epaces-down");
});

test("formatAlert: priority follows the level, and quiet is priority 1 with no-push", () => {
  assert.deepEqual(LEVEL_PRIORITY, { error: 5, warn: 4, info: 2 });
  assert.equal(formatAlert({ ...base, level: "error" }).priority, 5);
  assert.equal(formatAlert({ ...base, level: "info" }).priority, 2);
  const q = formatAlert({ ...base, level: "info", quiet: true });
  assert.equal(q.priority, 1);
  assert.ok(q.tags.includes("no-push"));
});

test("formatAlert keeps the caller's own https link as the Click", () => {
  assert.equal(formatAlert({ ...base, click: "https://x.monday.com/boards/1/pulses/2" }).click, "https://x.monday.com/boards/1/pulses/2");
  assert.match(formatAlert({ ...base, click: "javascript:alert(1)" }).click, /docs\/alerts\.md#epaces-down/);
});

test("formatAlert never doubles the service in the title", () => {
  assert.equal(formatAlert({ ...base, what: "automate-dvs: ePACES down" }).title, "automate-dvs: ePACES down");
  assert.equal(formatAlert({ ...base, what: "[automate-dvs] ePACES down" }).title, "automate-dvs: ePACES down");
});

test("formatAlert makes the title header-safe (an em dash would drop the push)", () => {
  assert.equal(formatAlert({ ...base, what: "Submit error — order state UNKNOWN" }).title, "automate-dvs: Submit error - order state UNKNOWN");
  assert.equal(asciiHeader("a\nb→c"), "a b->c");
});

test("formatAlert drops lvl-, svc-, kind- and no-push tags the caller passed and keeps the rest", () => {
  const a = formatAlert({ ...base, tags: "rotating_light,lvl-error,svc-x,kind-y,no-push" });
  assert.deepEqual(a.tags, ["lvl-warn", "svc-automate-dvs", "kind-epaces-down", "rotating_light"]);
});

test("formatAlert never throws on bad input", () => {
  const a = formatAlert({ svc: "Cmd Ctr Server", kind: "Not A Kind!", level: "loud", what: "" });
  assert.equal(a.title, "cmd-ctr-server: unknown");
  assert.deepEqual(a.tags.slice(0, 3), ["lvl-info", "svc-cmd-ctr-server", "kind-unknown"]);
  assert.equal(a.message, "");
  assert.doesNotThrow(() => formatAlert());
  assert.equal(cleanSvc(""), "unknown");
  assert.equal(cleanKind("ab"), "ab");
  assert.equal(cleanKind("a"), "unknown");
  assert.equal(runbookUrl("bad repo/x", "k"), "");
});

test("formatAlert caps a long body under ntfy's 4 KB and still ends with the runbook", () => {
  const a = formatAlert({ ...base, detail: "x".repeat(10000) });
  assert.ok(Buffer.byteLength(a.message) < 4096);
  assert.match(a.message, /Runbook: \S+#epaces-down$/);
});

test("alertMeta reads svc and kind and whether the alert follows the format", () => {
  assert.deepEqual(alertMeta(["lvl-warn", "svc-automate-dvs", "kind-epaces-down", "warning"]),
    { svc: "automate-dvs", kind: "epaces-down", quiet: false, formatted: true });
  assert.deepEqual(alertMeta(["lvl-error", "warning"]), { svc: "", kind: "", quiet: false, formatted: false });
  assert.equal(alertMeta(["svc-x1", "kind-k1", "no-push"]).quiet, true);
  assert.equal(alertMeta(null).formatted, false);
});

test("alertMeta round-trips what formatAlert writes", () => {
  const a = formatAlert({ svc: "fax-intake", kind: "fax-intake-failed", level: "error", what: "x" });
  const m = alertMeta(a.tags);
  assert.equal(m.svc, "fax-intake");
  assert.equal(m.kind, "fax-intake-failed");
  assert.equal(m.formatted, true);
});

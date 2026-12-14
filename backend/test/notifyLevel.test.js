// Every ntfy push carries exactly one severity tag (lvl-error / lvl-warn / lvl-info) appended to its
// own tags, for the Command Center alerts page; title, priority, body and URL are untouched.
const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.NTFY_BASE = "https://ntfy.test";
process.env.NTFY_TOPIC = "t";
const sent = [];
globalThis.fetch = async (url, init) => { sent.push({ url, ...init }); return new Response("", { status: 200 }); };
const notify = require("../src/notify.js");

test("levelTag: explicit level wins, otherwise it follows the priority", () => {
  assert.equal(notify.levelTag("info", "urgent"), "lvl-info");
  assert.equal(notify.levelTag("error", "default"), "lvl-error");
  assert.equal(notify.levelTag(undefined, "urgent"), "lvl-error");
  assert.equal(notify.levelTag(undefined, "high"), "lvl-warn");
  assert.equal(notify.levelTag(undefined, "default"), "lvl-info");
  assert.equal(notify.levelTag(undefined, "low"), "lvl-info");
});

test("every push goes out in the alert format: three tags, priority from the level, runbook line (§5.134 step 2)", async () => {
  sent.length = 0;
  await notify.notifyCronSummary(5, 0, 1);           // success
  await notify.notifyCronSummary(5, 2, 1);           // partial
  await notify.notifyCronError("boom", "U1");        // failure
  await notify.notifyUnhandled("Exception", new Error("x"));
  await notify.notifyError("Stock status unavailable", "m", { priority: "default", tags: ["package"], level: "warn", kind: "stock-status-unavailable" });
  assert.deepEqual(sent.map((c) => c.headers.Tags), [
    "lvl-info,svc-reorder-patient-form,kind-reorder-cron-summary,no-push,white_check_mark,clock",
    "lvl-warn,svc-reorder-patient-form,kind-reorder-cron-errors,warning,clock",
    "lvl-error,svc-reorder-patient-form,kind-reorder-cron-failed,rotating_light,clock",
    "lvl-error,svc-reorder-patient-form,kind-unhandled-error,skull",
    "lvl-warn,svc-reorder-patient-form,kind-stock-status-unavailable,package",
  ]);
  assert.deepEqual(sent.map((c) => c.headers.Priority), ["1", "4", "5", "5", "4"]);   // the daily success is quiet (§5.134 step 3)
  assert.equal(sent[0].headers.Title, "reorder-patient-form: Reorder cron ran, 5 sent");
  assert.equal(sent[0].url, "https://ntfy.test/t-quiet");   // priority 1 -> the quiet topic
  for (const c of sent) {
    const kind = c.headers.Tags.split(",")[2].slice(5);
    const runbook = `https://github.com/medically-modern/reorder-patient-form/blob/main/docs/alerts.md#${kind}`;
    assert.ok(String(c.body).endsWith(`Runbook: ${runbook}`), c.body);
    assert.equal(c.headers.Click, runbook);
    assert.ok(/^[\x00-\xFF]*$/.test(c.headers.Title), c.headers.Title);
  }
  assert.match(sent[2].body, /Ids: uid U1/);
});

test("a caller's level picks the priority; an old priority alone still picks a level", async () => {
  sent.length = 0;
  await notify.notifyError("t", "m", { kind: "unhandled-error", level: "info", priority: "urgent" });
  await notify.notifyError("t", "m", { kind: "unhandled-error", priority: "urgent" });
  assert.deepEqual(sent.map((c) => c.headers.Priority), ["2", "5"]);
});

test("priority 1 and 2 go to <topic>-quiet, 4 and 5 to <topic> (Josh, 2026-12-14)", async () => {
  sent.length = 0;
  await notify.notifyError("t", "m", { kind: "unhandled-error", level: "info", quiet: true }); // 1
  await notify.notifyError("t", "m", { kind: "unhandled-error", level: "info" });              // 2
  await notify.notifyError("t", "m", { kind: "unhandled-error", level: "warn" });              // 4
  await notify.notifyError("t", "m", { kind: "unhandled-error", level: "error" });             // 5
  assert.deepEqual(sent.map((c) => [c.headers.Priority, c.url]), [
    ["1", "https://ntfy.test/t-quiet"],
    ["2", "https://ntfy.test/t-quiet"],
    ["4", "https://ntfy.test/t"],
    ["5", "https://ntfy.test/t"],
  ]);
  assert.match(sent[0].headers.Tags, /(^|,)no-push(,|$)/);   // tags unchanged
  assert.equal(notify.ntfyUrlFor("https://x/t", 3), "https://x/t");
  assert.equal(notify.ntfyUrlFor("https://x/t/", 2), "https://x/t-quiet");
  assert.equal(notify.ntfyUrlFor("", 1), "");
});

test("a failed send to the quiet topic is counted like any failed send, with no fallback to the loud topic", async () => {
  sent.length = 0;
  const before = notify.notifyHealthCheck().failed;
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url, ...init }); return new Response("", { status: 503 }); };
  try { await notify.notifyError("t", "m", { kind: "unhandled-error", level: "info" }); }
  finally { globalThis.fetch = real; }
  assert.deepEqual(sent.map((c) => c.url), ["https://ntfy.test/t-quiet"]);
  assert.equal(notify.notifyHealthCheck().failed, before + 1);
  await notify.notifyError("t", "m", { kind: "unhandled-error", level: "error" });   // resets consecutive failures
});

test("scan: every kind used in the code has a ## <kind> entry in docs/alerts.md", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const runbook = fs.readFileSync(path.join(__dirname, "../../docs/alerts.md"), "utf8");
  const headings = new Set([...runbook.matchAll(/^## ([a-z0-9-]+)\s*$/gm)].map((m) => m[1]));
  const dir = path.join(__dirname, "../src");
  const kinds = new Set();
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of src.matchAll(/kind: "([a-z0-9]+-[a-z0-9-]+)"/g)) kinds.add(m[1]);
    for (const m of src.matchAll(/return "(friday-forward-[a-z]+)"/g)) kinds.add(m[1]);
  }
  assert.ok(kinds.size >= 15, `found ${kinds.size} kinds`);
  assert.deepEqual([...kinds].filter((k) => !headings.has(k)), []);
});

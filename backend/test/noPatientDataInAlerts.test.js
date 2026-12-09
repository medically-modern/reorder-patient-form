// No patient data in any ntfy push, and never public ntfy.sh (Josh, 2026-12-02). The alerts that used to carry a
// patient's name or number are driven here with a stand-in patient, "TEST Patient", and the request that would go
// to ntfy is checked: the name, phone and email never reach it, and it goes to NTFY_BASE, never ntfy.sh.
// No Redis, Monday, RingCentral or network: fetch is stubbed before anything is required.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

process.env.NTFY_BASE = "https://ntfy.test.invalid/";
process.env.NTFY_TOPIC = "fake-topic";
process.env.RC_SERVER_URL = "https://rc.test.invalid";
process.env.RC_CLIENT_ID = "id";
process.env.RC_CLIENT_SECRET = "secret";
process.env.RC_JWT = "jwt";
process.env.RC_FROM_NUMBER = "+15555550199";

const NAME = "TEST Patient";
const PHONE = "+15555550100";
const PERSONAL = [NAME, PHONE, "5555550100", "(555) 555-0100", "555-555-0100", "test.patient@example.com"];

const pushes = [];
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (/ntfy\.sh/.test(url)) throw new Error("a push to public ntfy.sh");
  if (url.startsWith("https://ntfy.test.invalid/")) {
    pushes.push({ url, title: init.headers.Title, body: String(init.body) });
    return new Response("", { status: 200 });
  }
  if (url.includes("/restapi/oauth/token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 });
  if (url.includes("/sms")) {
    return new Response(JSON.stringify({ message: `Phone number ${PHONE} is invalid; contact test.patient@example.com` }), { status: 400 });
  }
  throw new Error("unexpected fetch " + url);
};

// bullmq is stubbed so queue.js loads without Redis (as verifySmsBatch.test.js does).
const stubId = path.join(__dirname, "__bullmq_stub__noPatientData.js");
if (!Module._resolveFilename.__stubbed) {
  const orig = Module._resolveFilename;
  Module._resolveFilename = function (req, ...rest) { return req === "bullmq" ? stubId : orig.call(this, req, ...rest); };
  Module._resolveFilename.__stubbed = true;
}
const m = new Module(stubId); m.loaded = true;
m.exports = { Queue: class { add() {} on() {} close() {} }, Worker: class { on() {} close() {} } };
require.cache[stubId] = m;

const notify = require("../src/notify.js");
const { verifySmsBatch, FOLLOW_UP_DELAYS_MS } = require("../src/queue.js");
const { reportLandlines } = require("../src/landlines.js");
const { sendSMS } = require("../src/sms.js");

function assertClean(list) {
  assert.ok(list.length > 0, "a push was sent");
  for (const p of list) {
    assert.ok(p.url.startsWith("https://ntfy.test.invalid/fake-topic"), p.url);
    for (const bad of PERSONAL) {
      assert.ok(!String(p.title).includes(bad), `"${bad}" in the title of ${p.title}`);
      assert.ok(!p.body.includes(bad), `"${bad}" in the body of ${p.title}:\n${p.body}`);
    }
  }
}

const sent = (extra = {}) => ({ itemId: 13335224189, uid: "uid-0001", name: NAME, phone: PHONE, messageId: "m1", originalMessage: "hi", ...extra });

test("SMS Delivery Issues: every kind of problem names the item and UID, never the patient", async () => {
  pushes.length = 0;
  const last = FOLLOW_UP_DELAYS_MS.length;
  const base = { notifyError: notify.notifyError, enqueueFollowUp: async () => {}, sleep: async () => {} };
  // failed again after its re-send
  await verifySmsBatch([sent({ resends: 1, errorCodes: ["SMS-CAR-430"] })], 1, { ...base,
    checkMessageStatus: async () => ({ status: "DeliveryFailed", errorCode: "SMS-CAR-431" }), sendSMS: async () => ({}) });
  // the re-send could not be sent
  await verifySmsBatch([sent()], 0, { ...base,
    checkMessageStatus: async () => ({ status: "SendingFailed" }), sendSMS: async () => { throw new Error(`RC refused ${PHONE}`); } });
  // still not confirmed, and a status check that errored, after the last re-check
  await verifySmsBatch([sent(), sent({ messageId: "m2" })], last, { ...base,
    checkMessageStatus: async (id) => { if (id === "m2") throw new Error("RC down"); return { status: "Queued" }; }, sendSMS: async () => ({}) });
  assert.equal(pushes.filter((p) => p.title === "reorder-patient-form: Reorder texts not confirmed delivered").length, 3);
  assertClean(pushes);
  for (const p of pushes) assert.match(p.body, /item 13335224189 \(UID uid-0001\)/);
});

test("Can Text not set, landline spike, and landline report failed: item ids and codes only", async () => {
  pushes.length = 0;
  const { LANDLINE_SPIKE } = require("../src/landlines.js");
  // Can Text write refused, in a pass big enough to be a spike
  await reportLandlines(Array.from({ length: LANDLINE_SPIKE }, () => sent({ errorCodes: ["SMS-CAR-411", "SMS-CAR-411"] })), {
    notifyError: notify.notifyError,
    getStatusIndexMap: async () => ({ color_mm72jg9e: { no: 2 } }),
    mondayQuery: async (q) => (q.includes("change_column_value") ? {} : { create_update: { id: "1" } }),
  });
  await verifySmsBatch([sent({ resends: 1, errorCodes: ["SMS-CAR-411"] })], 1, {
    notifyError: notify.notifyError, enqueueFollowUp: async () => {}, sleep: async () => {}, sendSMS: async () => ({}),
    checkMessageStatus: async () => ({ status: "DeliveryFailed", errorCode: "SMS-CAR-411" }),
    reportLandlines: async () => { throw new Error("Monday down"); },
  });
  assert.deepEqual(pushes.map((p) => p.title), [
    `reorder-patient-form: "Can Text" could not be set to No for ${LANDLINE_SPIKE} patient(s)`,
    `reorder-patient-form: ${LANDLINE_SPIKE} patient numbers could not take the reorder text at once`,
    "reorder-patient-form: Could not set Can Text to No for the numbers that cannot take texts",
  ]);
  assertClean(pushes);
  assert.match(pushes[0].body, /item 13335224189 \(UID uid-0001\)/);
});

test("SMS Send Failed: the item id, not the number, and RingCentral's body is masked", async () => {
  pushes.length = 0;
  await assert.rejects(sendSMS(PHONE, "hi", { patientName: `[TEST] ${NAME}`, itemId: 13335224189 }));
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].title, "reorder-patient-form: Reorder text could not be sent");
  assertClean(pushes);
  assert.match(pushes[0].body, /SMS to item 13335224189 failed \(400\)/);
});

test("redactContact masks phones and emails but leaves Monday item ids alone", () => {
  assert.equal(notify.redactContact(`a ${PHONE} b (555) 555-0100 c 555.555.0100 d x@example.com e 13335224189`),
    "a [phone] b [phone] c [phone] d [email] e 13335224189");
});

test("source scan: no notify call in cron.js or queue.js names the patient", () => {
  const fs = require("node:fs");
  for (const f of ["cron.js", "queue.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "../src", f), "utf8");
    for (const line of src.split("\n").filter((l) => /notify\w*\(|problems\.push|landlines\.map\(l => `  -/.test(l))) {
      assert.doesNotMatch(line, /\.name\b|who\(|\.phone\b/, `${f}: ${line.trim()}`);
    }
  }
});

test("there is no public ntfy.sh fallback: NTFY_BASE unset disables every push", () => {
  const src = require("node:fs").readFileSync(path.join(__dirname, "../src/notify.js"), "utf8");
  assert.doesNotMatch(src, /["'`]https:\/\/ntfy\.sh/);
  assert.match(src, /process\.env\.NTFY_BASE \|\| ""/);
});

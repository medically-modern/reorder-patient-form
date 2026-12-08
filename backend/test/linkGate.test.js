// The reorder link gate (src/linkGate.js): expiry, Subscription Status, already-answered.
// Pure: stand-in rows, no Redis, no Monday, no network. Stamps are built the way the
// service writes them (toLocaleString en-US, America/New_York, + " ET"), never typed by hand.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { evaluateLink, parseEtStamp, linkRowFromItem } = require("../src/linkGate");
const { COLUMNS, AUTH } = require("../src/config");

const DAY = 86400 * 1000;
const TOKEN = "a".repeat(64);
const OTHER = "b".repeat(64);

// The same formatter queue.js (Reorder Text Sent) and monday.js (Patient Response Timestamp) use.
const etStamp = (ms) => new Date(ms).toLocaleString("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric",
  hour: "numeric", minute: "2-digit", hour12: true,
}) + " ET";

const NOW = Date.UTC(2026, 11, 8, 17, 0); // Dec 8 2026, 12:00 PM ET
const row = (over = {}) => ({
  status: "Active", reorderToken: TOKEN, reorderTextSent: etStamp(NOW - 5 * DAY),
  orderResponse: "", responseTimestamp: "", ...over,
});

test("parseEtStamp reads the service's own stamps back to the minute, EST and EDT", () => {
  for (const ms of [Date.UTC(2026, 9, 27, 18, 1), Date.UTC(2026, 11, 8, 16, 50), Date.UTC(2026, 6, 4, 3, 7)]) {
    assert.equal(parseEtStamp(etStamp(ms)), ms);
  }
  assert.equal(parseEtStamp("Oct 27, 2026, 2:01 PM ET"), Date.UTC(2026, 9, 27, 18, 1));
  assert.equal(parseEtStamp("Dec 8, 2026, 11:50 AM ET"), Date.UTC(2026, 11, 8, 16, 50));
  assert.equal(parseEtStamp("2026-10-27T18:01:00.000Z"), Date.UTC(2026, 9, 27, 18, 1));
  for (const bad of ["", null, undefined, "soon", "10/27/2026"]) assert.equal(parseEtStamp(bad), null);
});

test("a link sent 5 days ago to an Active patient who has not answered opens", () => {
  const r = evaluateLink({ token: TOKEN, row: row(), now: NOW });
  assert.equal(r.ok, true);
});

test("the 2026-12-08 case: a 42-day-old link, answered that cycle, Not Active, is refused", () => {
  const sent = NOW - 42 * DAY;
  const r = evaluateLink({
    token: TOKEN, now: NOW,
    row: row({ status: "Not Active", reorderTextSent: etStamp(sent), orderResponse: "Confirmed", responseTimestamp: etStamp(sent + 3600e3) }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "expired");
});

test(`the link closes ${AUTH.LINK_MAX_AGE_DAYS} days after it was sent`, () => {
  const sent = NOW - 30 * DAY;
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderTextSent: etStamp(sent + 60e3) }), now: NOW }).ok, true);
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderTextSent: etStamp(sent - 60e3) }), now: NOW }).reason, "expired");
});

test("Redis's issue time decides the age when present (an admin link on a row with no send stamp)", () => {
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderTextSent: "" }), issuedAt: NOW - 2 * DAY, now: NOW }).ok, true);
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderTextSent: "" }), issuedAt: NOW - 31 * DAY, now: NOW }).reason, "expired");
});

test("no issue time and no send stamp (the stamp is cleared when the next cycle starts) is refused", () => {
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderTextSent: "" }), now: NOW }).reason, "send-time-unknown");
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderTextSent: "garbled" }), now: NOW }).reason, "send-time-unknown");
});

test("a link replaced by a newer one on the row is refused", () => {
  assert.equal(evaluateLink({ token: TOKEN, row: row({ reorderToken: OTHER }), now: NOW }).reason, "replaced");
});

test("an answer given after this link was sent means already submitted", () => {
  const sent = NOW - 5 * DAY;
  const r = evaluateLink({ token: TOKEN, now: NOW, row: row({ reorderTextSent: etStamp(sent), orderResponse: "Delayed", responseTimestamp: etStamp(sent + DAY) }) });
  assert.equal(r.ok, false);
  assert.equal(r.alreadySubmitted, true);
});

test("an answer given in the same minute as the send counts (stamps are minute-precision)", () => {
  const sent = NOW - 5 * DAY + 30e3;
  const r = evaluateLink({ token: TOKEN, now: NOW, issuedAt: sent, row: row({ orderResponse: "Confirmed", responseTimestamp: etStamp(sent) }) });
  assert.equal(r.alreadySubmitted, true);
});

test("last cycle's answer, still on the row, does not block this cycle's link", () => {
  const sent = NOW - 5 * DAY;
  const r = evaluateLink({ token: TOKEN, now: NOW, row: row({ reorderTextSent: etStamp(sent), orderResponse: "Confirmed", responseTimestamp: etStamp(sent - 60 * DAY) }) });
  assert.equal(r.ok, true);
});

test("an answer with no timestamp cannot be placed in a cycle and does not block", () => {
  assert.equal(evaluateLink({ token: TOKEN, row: row({ orderResponse: "Confirmed" }), now: NOW }).ok, true);
});

test("Paused and Not Active close the link; Active and blank (unknown) do not", () => {
  assert.equal(evaluateLink({ token: TOKEN, row: row({ status: "Paused" }), now: NOW }).reason, "inactive");
  assert.equal(evaluateLink({ token: TOKEN, row: row({ status: "Not Active" }), now: NOW }).reason, "inactive");
  assert.equal(evaluateLink({ token: TOKEN, row: row({ status: " not  active " }), now: NOW }).reason, "inactive");
  assert.equal(evaluateLink({ token: TOKEN, row: row({ status: "" }), now: NOW }).ok, true);
});

test("no row is refused", () => {
  assert.equal(evaluateLink({ token: TOKEN, row: null, now: NOW }).ok, false);
});

test("linkRowFromItem reads the gate's columns by id", () => {
  const item = { column_values: [
    { id: COLUMNS.STATUS, text: "Paused" }, { id: COLUMNS.REORDER_TOKEN, text: TOKEN },
    { id: COLUMNS.REORDER_TEXT_SENT, text: "Oct 27, 2026, 2:01 PM ET" },
    { id: COLUMNS.PATIENT_ORDER_RESPONSE, text: "Confirmed" }, { id: COLUMNS.PATIENT_RESPONSE_TIMESTAMP, text: null },
  ] };
  assert.deepEqual(linkRowFromItem(item), {
    status: "Paused", reorderToken: TOKEN, reorderTextSent: "Oct 27, 2026, 2:01 PM ET",
    orderResponse: "Confirmed", responseTimestamp: "",
  });
});

// Wiring: code nothing calls passes its tests and does nothing.
const src = (f) => fs.readFileSync(path.join(__dirname, "..", "src", f), "utf8");

test("verifyReorderToken runs the gate before issuing a session, and never re-seeds a full TTL", () => {
  const auth = src("auth.js");
  const verify = auth.slice(auth.indexOf("async function verifyReorderToken"), auth.indexOf("function requireAuth"));
  assert.ok(verify.indexOf("checkLink(") > 0, "verifyReorderToken must call checkLink");
  assert.ok(verify.indexOf("checkLink(") < verify.indexOf("jwt.sign("), "the gate must run before the JWT is signed");
  assert.ok(!/storeReorderToken\([^)]*AUTH\.TOKEN_TTL/.test(verify), "a re-seed must use the time left, not AUTH.TOKEN_TTL");
});

test("POST /api/submit runs the gate before taking the submission lock", () => {
  const idx = src("index.js");
  const submit = idx.slice(idx.indexOf('app.post("/api/submit"'));
  assert.ok(submit.indexOf("checkLink(") > 0, "/api/submit must call checkLink");
  assert.ok(submit.indexOf("checkLink(") < submit.indexOf("acquireSubmissionLock("), "the gate must run before the lock");
});

test("the Redis TTL is no longer than the link's life", () => {
  assert.ok(AUTH.TOKEN_TTL <= AUTH.LINK_MAX_AGE_DAYS * 86400);
});

// reportLandlines — Can Text = No and the exact number noted on the item. No email; ntfy only when
// Can Text could not be set, or on a spike. No network.
const test = require("node:test");
const assert = require("node:assert/strict");
const { reportLandlines, formatPhone, LANDLINE_SPIKE } = require("../src/landlines");

const one = (i = 1) => ({ itemId: 110 + i, uid: `U${i}`, name: "Test Patient", phone: "+15555550123", errorCodes: ["SMS-CAR-411", "SMS-CAR-411"] });
const L = [one()];

function stubs() {
  const s = { updates: [], alerts: [], columns: [] };
  s.getStatusIndexMap = async () => ({ color_mm72jg9e: { yes: 1, no: 2 } });
  s.mondayQuery = async (q, v) => {
    if (q.includes("change_column_value")) { s.columns.push(v); return { change_column_value: { id: v.id } }; }
    s.updates.push(v); return { create_update: { id: "1" } };
  };
  s.notifyError = async (t, b, o) => { s.alerts.push({ t, b, kind: o && o.kind }); };
  return s;
}

test("sets Can Text to No, notes the number on the item, and sends nothing else", async () => {
  const s = stubs();
  const r = await reportLandlines(L, s);
  assert.equal(r.flagged, 1);
  assert.equal(r.noted, 1);
  assert.deepEqual(s.columns[0], { b: "18407459988", id: "111", c: "color_mm72jg9e", v: JSON.stringify({ index: 2 }) });
  assert.equal(s.updates[0].id, "111");
  assert.match(s.updates[0].body, /Can Text" set to No because of this number/);
  assert.match(s.updates[0].body, /\(555\) 555-0123/);
  assert.match(s.updates[0].body, /SMS-CAR-411/);
  assert.equal(s.alerts.length, 0, "no alert when the flip worked");
});

test("there is no email path left", () => {
  const src = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/landlines.js"), "utf8");
  assert.doesNotMatch(src, /gmail|LANDLINE_EMAIL_TO|sendGmail/i);
});

test("only the update failing → logged, no alert", async () => {
  const s = stubs();
  const base = s.mondayQuery;
  s.mondayQuery = async (q, v) => { if (q.includes("create_update")) throw new Error("Monday down"); return base(q, v); };
  const r = await reportLandlines(L, s);
  assert.equal(r.flagged, 1);
  assert.equal(r.noted, 0);
  assert.equal(s.alerts.length, 0);
});

test("Can Text write refused → one alert naming the item", async () => {
  const s = stubs();
  const base = s.mondayQuery;
  s.mondayQuery = async (q, v) => { if (q.includes("change_column_value")) return {}; return base(q, v); };
  const r = await reportLandlines(L, s);
  assert.equal(r.flagged, 0);
  assert.equal(s.alerts.length, 1);
  assert.equal(s.alerts[0].kind, "landline-can-text-failed");
  assert.match(s.alerts[0].b, /item 111 \(UID U1\)/);
});

test("no \"No\" label on the live board → Can Text is not written, update still posted, ntfy says why", async () => {
  const s = stubs();
  s.getStatusIndexMap = async () => ({ color_mm72jg9e: { yes: 1 } });
  const r = await reportLandlines(L, s);
  assert.equal(r.flagged, 0);
  assert.equal(s.columns.length, 0);
  assert.equal(r.noted, 1);
  assert.equal(s.alerts.length, 1);
  assert.match(s.alerts[0].b, /no "No" label/);
});

test(`fewer than ${LANDLINE_SPIKE} in a pass → no alert; ${LANDLINE_SPIKE} or more → one spike alert`, async () => {
  const s1 = stubs();
  await reportLandlines(Array.from({ length: LANDLINE_SPIKE - 1 }, (_, i) => one(i + 1)), s1);
  assert.equal(s1.alerts.length, 0);
  const s2 = stubs();
  await reportLandlines(Array.from({ length: LANDLINE_SPIKE }, (_, i) => one(i + 1)), s2);
  assert.deepEqual(s2.alerts.map(a => a.kind), ["landline-spike"]);
  assert.equal(s2.columns.length, LANDLINE_SPIKE, "Can Text is still set on every one");
});

test("formatPhone", () => {
  assert.equal(formatPhone("+15555550123"), "(555) 555-0123");
});

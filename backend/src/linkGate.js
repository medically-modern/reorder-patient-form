// The reorder link's gate: is this link still allowed to open the form, and to submit it?
//
// Why this exists (2026-12-08): a patient opened a 42-day-old link, the form loaded, and
// her resubmission sent the confirmation text again, although she had answered that cycle
// and her subscription was Not Active. Three holes let her in:
//   1. The link never expired. Redis forgot the token after its TTL, but the Monday fallback
//      found it again (the token stays on the row across cycles) and re-seeded Redis with a
//      FRESH full TTL, with no age check at all.
//   2. Nothing checked Subscription Status.
//   3. "Already submitted" was a Redis flag (30 days). The Monday Patient Order Response check
//      ran only when the token could not be verified, which the fallback made never happen.
//
// The rules, applied in this order at /auth/verify AND at /api/submit:
//   a. The row's Reorder Token must still be this token (a newer link replaces an older one).
//   b. The link closes AUTH.LINK_MAX_AGE_DAYS (30) after it was sent. "Sent" is the time Redis
//      recorded when the token was issued, else the row's Reorder Text Sent stamp. With
//      neither, the link's age is unknown and it is refused: the stamp is cleared when the
//      next cycle starts while the old token stays on the row, so a blank stamp is exactly
//      the stale-link case.
//   c. The patient's answer for THIS link is final: a Patient Order Response whose Patient
//      Response Timestamp is at or after the send counts as submitted. The answer and its
//      timestamp are NOT cleared between cycles (measured on the live board 2026-12-08: 174
//      Active rows with no send stamp still hold an answer), so the response alone would
//      block every patient's next cycle; the timestamp comparison is what scopes it.
//   d. Subscription Status "Paused" or "Not Active" closes the link. Blank is unknown and is
//      not treated as inactive. Matched by label text, never by index.
//
// Pure: no Redis, no Monday. index.js supplies the row and the issue time.

const { COLUMNS, AUTH } = require("./config");

const DAY_MS = 86400 * 1000;

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// Minutes that America/New_York is behind UTC at a given instant (240 in EDT, 300 in EST).
function etOffsetMinutes(utcMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const asIfUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
  return Math.round((utcMs - asIfUtc) / 60000);
}

// Parse the stamps this service writes ("Oct 27, 2026, 2:01 PM ET", from
// toLocaleString en-US in America/New_York + " ET") into epoch ms. Also takes an ISO
// instant (markReorderTextSent's fallback). Anything else, or blank, is null: unknown.
function parseEtStamp(text) {
  if (text == null) return null;
  const s = String(text).replace(/[\s  ]+/g, " ").trim();
  if (!s) return null;
  const m = s.match(/^([A-Za-z]{3})[a-z]* (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2}) ?(AM|PM) ET$/i);
  if (m) {
    const mon = MONTHS[m[1].toLowerCase()];
    if (mon === undefined) return null;
    let hour = Number(m[4]) % 12;
    if (m[6].toUpperCase() === "PM") hour += 12;
    const wall = Date.UTC(Number(m[3]), mon, Number(m[2]), hour, Number(m[5]));
    // Wall time in ET → UTC: add the offset; recompute once at the result for DST edges.
    let utc = wall + etOffsetMinutes(wall) * 60000;
    utc = wall + etOffsetMinutes(utc) * 60000;
    return utc;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

// The four columns the gate reads, from a Monday item ({ column_values: [{id, text}] }).
function linkRowFromItem(item) {
  const col = (id) => (item?.column_values?.find((c) => c.id === id)?.text || "").trim();
  return {
    status: col(COLUMNS.STATUS),
    reorderToken: col(COLUMNS.REORDER_TOKEN),
    reorderTextSent: col(COLUMNS.REORDER_TEXT_SENT),
    orderResponse: col(COLUMNS.PATIENT_ORDER_RESPONSE),
    responseTimestamp: col(COLUMNS.PATIENT_RESPONSE_TIMESTAMP),
  };
}

const MESSAGES = {
  expired: "This reorder link has expired. Please text or call us and we'll help with your order.",
  inactive: "This reorder link is no longer active. Please text or call us and we'll help with your order.",
  alreadySubmitted: "Your order has already been submitted. If you need to make changes, please text or call us.",
};

const INACTIVE_STATUSES = new Set(["paused", "not active"]);
const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();

// → { ok: true, sentAt } or { ok: false, reason, alreadySubmitted, message }
function evaluateLink({ token, row, issuedAt = null, now = Date.now(), maxAgeDays = AUTH.LINK_MAX_AGE_DAYS }) {
  if (!row) return { ok: false, reason: "no-row", alreadySubmitted: false, message: MESSAGES.expired };

  // a. replaced by a newer link
  if (row.reorderToken && token && row.reorderToken !== token) {
    return { ok: false, reason: "replaced", alreadySubmitted: false, message: MESSAGES.expired };
  }

  // b. age
  const issued = Number.isFinite(Number(issuedAt)) && Number(issuedAt) > 0 ? Number(issuedAt) : null;
  const sentAt = issued ?? parseEtStamp(row.reorderTextSent);
  if (sentAt == null) {
    return { ok: false, reason: "send-time-unknown", alreadySubmitted: false, message: MESSAGES.expired };
  }
  if (now - sentAt > maxAgeDays * DAY_MS) {
    return { ok: false, reason: "expired", alreadySubmitted: false, message: MESSAGES.expired };
  }

  // c. already answered this link
  if (row.orderResponse) {
    const answeredAt = parseEtStamp(row.responseTimestamp);
    // The stamps are minute-precision and the issue time is not, so compare at the minute.
    if (answeredAt != null && answeredAt >= Math.floor(sentAt / 60000) * 60000) {
      return { ok: false, reason: "already-submitted", alreadySubmitted: true, message: MESSAGES.alreadySubmitted };
    }
  }

  // d. subscription status
  if (INACTIVE_STATUSES.has(norm(row.status))) {
    return { ok: false, reason: "inactive", alreadySubmitted: false, message: MESSAGES.inactive };
  }

  return { ok: true, sentAt };
}

module.exports = { evaluateLink, parseEtStamp, linkRowFromItem, etOffsetMinutes, MESSAGES };

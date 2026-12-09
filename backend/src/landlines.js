// ─── "Landline" patients: numbers RingCentral says cannot receive texts ───
// Called by the SMS verify pass (queue.js verifySmsBatch) with the patients whose reorder text
// AND its re-send both failed with a "this number can't take texts" code (CANT_TEXT_CODES).
// These are not treated as send failures, and the patient is NOT skipped next cycle (the number
// may start taking texts again). For each one:
//   - "Can Text" (COLUMNS.CAN_TEXT) is set to No — the index is read from the live board, never
//     inferred;
//   - a Monday update on the item names the exact number and the code that caused it, because a
//     patient can have more than one number saved.
// No email and no alert for this (Josh, 2026-12-09: "as long as it flips to No it's fine"). ntfy is
// pushed only when Can Text could NOT be set to No, or when LANDLINE_SPIKE or more numbers fail in
// one pass (the most seen in one pass, Nov 17 - Dec 9 2026, was 3).

const LANDLINE_SPIKE = 10;

const CODE_TEXT = {
  "SMS-CAR-400": "carrier does not support texting to this number",
  "SMS-CAR-411": "number is invalid, unallocated, or cannot receive texts",
};

function formatPhone(p) {
  const d = String(p || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || "unknown");
}

function describeCodes(codes) {
  return [...new Set(codes)].map(c => `${c} (${CODE_TEXT[c] || "cannot receive texts"})`).join("; ");
}

function updateBody(l, today) {
  return `📵 Reorder text could not be delivered to ${formatPhone(l.phone)} on ${today} — tried ${l.errorCodes.length} times. ` +
    `RingCentral: ${describeCodes(l.errorCodes)}. "Can Text" set to No because of this number (landline / can't text). ` +
    `Other numbers on this profile were not tested. The patient will still be texted next cycle.`;
}

/**
 * @param {Array<{itemId?, uid, name, phone, errorCodes: string[]}>} landlines
 * @param {object} deps  {mondayQuery, getStatusIndexMap, notifyError, now} — injectable for tests
 */
async function reportLandlines(landlines, deps = {}) {
  if (!landlines || landlines.length === 0) return { flagged: 0, noted: 0, flagErrors: [], noteErrors: [] };
  const monday = deps.mondayQuery ? null : require("./monday");
  const mondayQuery = deps.mondayQuery || monday.mondayQuery;
  const getStatusIndexMap = deps.getStatusIndexMap || monday.getStatusIndexMap;
  const { COLUMNS, SUBSCRIPTION_BOARD_ID } = require("./config");
  const notifyError = deps.notifyError || require("./notify").notifyError;
  const today = (deps.now || new Date()).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });

  // Each item: Can Text = No, then an update naming the number. One failure does not stop the rest.
  let noted = 0;
  let flagged = 0;
  const flagErrors = [];   // Can Text not set to No: alerted
  const noteErrors = [];   // the update not posted: logged only
  let noIndex = null;
  let labelError = null;
  try {
    noIndex = (await getStatusIndexMap())?.[COLUMNS.CAN_TEXT]?.["no"];
    if (noIndex === undefined) noIndex = null;
    if (noIndex === null) labelError = `"Can Text" column has no "No" label`;
  } catch (err) {
    labelError = `Can Text labels unreadable: ${err.message}`;
  }
  for (const l of landlines) {
    if (!l.itemId) { flagErrors.push({ l, why: "no itemId on this message" }); continue; }
    if (noIndex === null) {
      flagErrors.push({ l, why: labelError });
    } else {
      try {
        const r = await mondayQuery(
          `mutation ($b: ID!, $id: ID!, $c: String!, $v: JSON!) { change_column_value(board_id: $b, item_id: $id, column_id: $c, value: $v) { id } }`,
          { b: String(SUBSCRIPTION_BOARD_ID), id: String(l.itemId), c: COLUMNS.CAN_TEXT, v: JSON.stringify({ index: noIndex }) });
        if (!r?.change_column_value?.id) throw new Error("Monday returned no item id");
        flagged++;
      } catch (err) {
        flagErrors.push({ l, why: err.message });
      }
    }
    try {
      const r = await mondayQuery(
        `mutation ($id: ID!, $body: String!) { create_update(item_id: $id, body: $body) { id } }`,
        { id: String(l.itemId), body: updateBody(l, today) });
      if (!r?.create_update?.id) throw new Error("Monday returned no update id");
      noted++;
    } catch (err) {
      noteErrors.push(`${l.uid}: ${err.message}`);
    }
  }

  // ntfy carries item ids, UIDs and codes only (Josh, 2026-12-02: no patient data in any alert).
  const ref = (l) => `item ${l.itemId || "unknown"} (UID ${l.uid})`;
  if (flagErrors.length) {
    await notifyError(`"Can Text" could not be set to No for ${flagErrors.length} patient(s)`,
      `${flagErrors.length} patient number(s) could not receive the reorder text (${today}) — the original and the re-send ` +
      `both came back with a code meaning the number cannot take texts — but "Can Text" was NOT set to No:\n\n` +
      flagErrors.map(({ l, why }) => `- ${ref(l)} - ${describeCodes(l.errorCodes)} - ${why}`).join("\n"),
      {
        kind: "landline-can-text-failed", tags: ["telephone_receiver"], level: "error",
        impact: "These patients still show Can Text = Yes although their number cannot take texts.",
        check: "Set Can Text to No on each listed item; npm run check:labels if the No label is missing.",
      });
  }
  if (landlines.length >= LANDLINE_SPIKE) {
    await notifyError(`${landlines.length} patient numbers could not take the reorder text at once`,
      `${landlines.length} patient number(s) came back "cannot take texts" in one check (${today}); ` +
      `the usual is 1 to 3. Can Text was set to No on ${flagged}.\n\n` +
      landlines.map(l => `- ${ref(l)} - ${describeCodes(l.errorCodes)}`).join("\n"),
      {
        kind: "landline-spike", tags: ["telephone_receiver", "warning"], level: "error",
        impact: `Can Text was set to No on ${flagged} patient(s); if these numbers are really mobiles, they stop being treated as textable.`,
        check: "RingCentral's message log for these numbers: a carrier or RingCentral problem looks like many good mobiles failing together.",
      });
  }
  console.log(`[landlines] ${landlines.length} patient(s): Can Text=No on ${flagged}, ${noted} noted on Monday` +
    (flagErrors.length ? `; Can Text NOT set for ${flagErrors.map(({ l, why }) => `${l.uid} (${why})`).join("; ")}` : "") +
    (noteErrors.length ? `; update not posted for ${noteErrors.join("; ")}` : ""));
  return { flagged, noted, flagErrors: flagErrors.map(({ l, why }) => `${l.uid}: ${why}`), noteErrors };
}

module.exports = { reportLandlines, updateBody, formatPhone, LANDLINE_SPIKE };

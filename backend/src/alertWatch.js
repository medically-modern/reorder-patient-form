// ─── Alerts for failures that used to reach only the log ───
//
// §5.134 step 4 in command-center-test, "fill the silences" (Josh, 2026-12-07: "make sure that any major
// errors aren't hidden and all notified through this system"). Ported from email-service src/alertWatch.js.
// Every alert still goes through notifyError (the format helper, redactContact); this only adds the dedupe,
// the error scrubbing and the startup settings check. Nothing here changes what the service does.

const HOUR = 60 * 60 * 1000;

/** An error message safe for a push: no emails, no formatted phone numbers, 200 characters at most. */
function safeError(error) {
  return String((error && error.message) ?? error ?? "unknown error")
    .replace(/\S+@\S+\.\S+/g, "<email>")
    // Formatted phones and +1 numbers only: a bare 10/11-digit run is how Monday item ids look.
    .replace(/(?<!\d)(?:\+1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\d)/g, "<phone>")
    .replace(/\+1\d{10}(?!\d)/g, "<phone>")
    .slice(0, 200);
}

/** true the first time a key is seen in each window. Keeps at most `max` keys. */
function onceEvery(windowMs = HOUR, now = Date.now, max = 5000) {
  const last = new Map();
  return (key) => {
    const t = now();
    const prev = last.get(key);
    if (prev != null && t - prev < windowMs) return false;
    last.delete(key);
    last.set(key, t);
    if (last.size > max) last.delete(last.keys().next().value);
    return true;
  };
}

/** Without these the cron, the form or the texts cannot work (names only, never values). */
const REQUIRED_SETTINGS = ["MONDAY_TOKEN", "JWT_SECRET", "REDIS_URL", "RC_CLIENT_ID", "RC_CLIENT_SECRET", "RC_JWT"];
function missingSettings(env = process.env) {
  return REQUIRED_SETTINGS.filter((name) => !String(env[name] || "").trim());
}

module.exports = { HOUR, safeError, onceEvery, REQUIRED_SETTINGS, missingSettings };

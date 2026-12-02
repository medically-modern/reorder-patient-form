// ─── Error Notification via ntfy ───
// Sends all system errors to our own ntfy server (NTFY_BASE) on the topic named by
// NTFY_TOPIC as push notifications. Fire-and-forget — notification failures are
// logged but never throw.
//
// ⚠️ No push may carry patient data (Josh, 2026-12-02): no name, DOB, member id,
// phone, email or address in the title or body. Identify a patient by Monday item id
// and UID. As a last guard, notifyError() masks any E.164 / formatted phone number
// and any email address that still reaches it (redactContact below).
//
// The topic name is the ONLY access control ntfy has: anyone who knows it can
// read every alert this service sends and publish forged ones into it. This repo is
// public, so the name must come from the environment and must never be committed
// here. An unset NTFY_TOPIC therefore disables notifications rather than falling
// back to a literal — a fallback in this file would be a published credential.

// NTFY_BASE selects the server and has NO default: alerts never go to public ntfy.sh
// (Josh, 2026-12-02; ntfy.sh also silently dropped packets from this service's Railway
// egress IP from 2026-08). Production points it at the self-hosted server. Either
// variable unset disables notifications.
const NTFY_BASE = (process.env.NTFY_BASE || "").replace(/\/+$/, "");
const NTFY_TOPIC = process.env.NTFY_TOPIC || "";
const NTFY_URL = NTFY_BASE && NTFY_TOPIC ? `${NTFY_BASE}/${NTFY_TOPIC}` : "";
const SERVICE_NAME = "reorder-patient-form";

// Delivery counters, surfaced on /health. Sends are deliberately fire-and-forget, so
// a broken notification path leaves no trace in the request that triggered it. That
// makes alerting the one subsystem whose failure is invisible precisely because it is
// the thing that reports failure — these counters are what make it observable.
const state = {
  sent: 0,
  failed: 0,
  consecutiveFailures: 0,
  lastOkAt: null,
  lastFailAt: null,
  lastError: null,
};

if (!NTFY_URL) {
  // Loud at startup: every send below is a silent no-op until this is set, and
  // the alerts it drops are the ones that report the service is unhealthy.
  console.warn("[notify] NTFY_BASE or NTFY_TOPIC is not set — error notifications are DISABLED.");
}

// Health snapshot for /health. Reports "degraded" after a single failure rather than
// on a threshold: this channel carries every other subsystem's bad news, so one
// dropped push already means something may have gone unreported.
function notifyHealthCheck() {
  if (!NTFY_URL) {
    return { status: "disabled", reason: "NTFY_BASE or NTFY_TOPIC not set" };
  }
  return {
    status: state.consecutiveFailures > 0 ? "degraded" : "ok",
    server: NTFY_BASE,
    sent: state.sent,
    failed: state.failed,
    consecutiveFailures: state.consecutiveFailures,
    lastOkAt: state.lastOkAt,
    lastFailAt: state.lastFailAt,
    lastError: state.lastError,
  };
}

/**
 * Send an error notification to our ntfy server
 * @param {string} title - Short error title (shown as notification heading)
 * @param {string} message - Detailed error info
 * @param {Object} [opts]
 * @param {string} [opts.priority] - ntfy priority: "urgent", "high", "default", "low", "min"
 * @param {string[]} [opts.tags] - ntfy emoji tags, e.g. ["rotating_light", "warning"]
 * @param {string} [opts.uid] - Patient UID if relevant
 * @param {string} [opts.level] - severity for the Command Center alerts page: "error" | "warn" | "info".
 *   Sent as one extra ntfy tag (lvl-error / lvl-warn / lvl-info). Defaults from the priority
 *   (urgent/max → error, high → warn, else info); callers pass it explicitly where that is wrong.
 */
async function notifyError(title, message, opts = {}) {
  if (!NTFY_URL) return;

  const priority = opts.priority || "high";
  const tags = [...(opts.tags || ["rotating_light"]), levelTag(opts.level, priority)];
  const fullMessage = redactContact(opts.uid
    ? `[${SERVICE_NAME}] UID: ${opts.uid}\n\n${message}`
    : `[${SERVICE_NAME}]\n\n${message}`);

  try {
    const res = await fetch(NTFY_URL, {
      method: "POST",
      headers: {
        "Title": redactContact(title),
        "Priority": priority,
        "Tags": tags.join(","),
      },
      body: fullMessage,
    });
    // A non-2xx drops the alert just as completely as a network error does, but
    // fetch() resolves for both 404 and 503, so without this check an unknown
    // topic or a rejected token would be counted as delivered.
    if (!res.ok) throw new Error(`ntfy returned HTTP ${res.status}`);
    state.sent++;
    state.lastOkAt = new Date().toISOString();
    state.consecutiveFailures = 0;
  } catch (err) {
    // Never let notification failures propagate — but never let them vanish either.
    // The throw is swallowed because a failed alert must not break order
    // processing; the counters and the log line are what stop that swallow from
    // also erasing the evidence.
    state.failed++;
    state.consecutiveFailures++;
    state.lastFailAt = new Date().toISOString();
    state.lastError = err.message;
    console.error(
      `[notify] FAILED (${state.consecutiveFailures} consecutive, ${state.failed} total) ` +
        `sending "${title}" to ${NTFY_URL}: ${err.message}`
    );
  }
}

// The last guard against patient contact details in a push: a phone number written with a
// leading + (RingCentral's E.164, e.g. in an error body) or with separators ((555) 555-0100,
// 555-555-0100, 555.555.0100) and any email address are masked. Bare digit runs are left
// alone on purpose: Monday item ids are 10-11 bare digits and are how alerts name a patient.
function redactContact(text) {
  return String(text ?? "")
    .replace(/\+\d[\d\s().-]{8,16}\d/g, "[phone]")
    .replace(/\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, "[phone]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
}

// The one severity tag every push carries. An explicit level wins; otherwise it follows
// the ntfy priority, which is how this file has always graded urgency.
const LEVELS = new Set(["error", "warn", "info"]);
function levelTag(level, priority) {
  if (LEVELS.has(level)) return `lvl-${level}`;
  const p = String(priority || "").toLowerCase();
  if (p === "urgent" || p === "max" || p === "5") return "lvl-error";
  if (p === "high" || p === "4") return "lvl-warn";
  return "lvl-info";
}

// ─── Pre-built notification helpers ───

function notifyCronError(message, uid) {
  return notifyError("Reorder Cron Error", message, {
    tags: ["rotating_light", "clock"],
    uid,
    level: "error",
  });
}

function notifySmsError(message, uid) {
  return notifyError("SMS Send Failed", message, {
    tags: ["rotating_light", "phone"],
    uid,
    level: "error",
  });
}

function notifyMondayError(message, uid) {
  return notifyError("Monday Write Error", message, {
    tags: ["rotating_light", "memo"],
    uid,
    level: "error",
  });
}

function notifySubmissionError(message, uid) {
  return notifyError("Form Submission Error", message, {
    tags: ["rotating_light", "clipboard"],
    uid,
    level: "error",
  });
}

function notifyAuthError(message) {
  return notifyError("Auth Error", message, {
    tags: ["rotating_light", "lock"],
    level: "error",
  });
}

function notifyCronSummary(processed, errors, skipped) {
  if (errors > 0) {
    return notifyError(
      `Cron Complete: ${errors} error(s)`,
      `Processed: ${processed}, Errors: ${errors}, Skipped: ${skipped}`,
      { priority: "high", tags: ["warning", "clock"], level: "warn" }
    );
  }
  // Always notify — confirms the cron ran successfully
  return notifyError(
    `Reorder Cron: ${processed} sent`,
    `Processed: ${processed}, Skipped: ${skipped}, Errors: 0`,
    { priority: processed > 0 ? "default" : "low", tags: ["white_check_mark", "clock"], level: "info" }
  );
}

function notifyUnhandled(type, error) {
  return notifyError(
    `Unhandled ${type}`,
    `${error.message}\n\n${error.stack || "No stack trace"}`,
    { priority: "urgent", tags: ["skull"], level: "error" }
  );
}

module.exports = {
  notifyHealthCheck,
  notifyError,
  levelTag,
  redactContact,
  notifyCronError,
  notifySmsError,
  notifyMondayError,
  notifySubmissionError,
  notifyAuthError,
  notifyCronSummary,
  notifyUnhandled,
};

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
const REPO = "reorder-patient-form";
// Every push goes through the one alert format (src/alertFormat.js, §5.134 step 2 in command-center-test):
// title "<svc>: <what failed>", tags lvl-/svc-/kind-, priority from the level, Impact / Check / Ids lines and a
// Runbook link to docs/alerts.md#<kind>. Every kind used here has a "## <kind>" entry in docs/alerts.md.
const { formatAlert } = require("./alertFormat");

// Alerts at priority 1-2 (quiet -> 1, info -> 2) go to the topic "<topic>-quiet" on the same server, which no
// phone subscribes to (Josh, 2026-12-14: only action items reach the phone). Priority 3-5 keep the topic.
// The quiet topic is the last path segment of the URL plus "-quiet"; nothing else about the push changes.
function ntfyUrlFor(url, priority) {
  if (!url || Number(priority) > 2) return url;
  return String(url).replace(/\/+$/, "") + "-quiet";
}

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
 * Send an alert to our ntfy server, in the one alert format.
 * @param {string} title - What failed, in plain words (becomes "<svc>: <title>")
 * @param {string} message - The detail text, as before
 * @param {Object} [opts]
 * @param {string} [opts.kind] - stable alert kind; has a "## <kind>" entry in docs/alerts.md
 * @param {string} [opts.level] - "error" | "warn" | "info"; sets the priority (5 / 4 / 2).
 *   Without it the level follows the legacy priority (urgent/max -> error, high -> warn, else info).
 * @param {string} [opts.priority] - legacy ntfy priority, only used to pick a level when none is given
 * @param {string} [opts.impact] - who or what is affected
 * @param {string} [opts.check] - the first thing to look at
 * @param {Object|Array|string} [opts.ids] - Monday item ids, UIDs (never a name)
 * @param {string} [opts.uid] - Patient UID if relevant (added to Ids)
 * @param {string} [opts.click] - an https link to open (else the runbook)
 * @param {string[]} [opts.tags] - ntfy emoji tags, e.g. ["rotating_light", "warning"]
 * @param {boolean} [opts.quiet] - priority 1 + tag no-push: on the Command Center alerts page,
 *   never on a phone (§5.134 step 3). For pushes nobody has to act on.
 */
async function notifyError(title, message, opts = {}) {
  if (!NTFY_URL) return;

  const a = buildAlert(title, message, opts);
  const url = ntfyUrlFor(NTFY_URL, a.priority);

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Title": a.title,
        "Priority": String(a.priority),
        "Tags": a.tags.join(","),
        "Click": a.click,
      },
      body: a.message,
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
        `sending "${a.title}" to ${url}: ${err.message}`
    );
  }
}

// The formatted alert, with step 1's contact redaction applied to the final title and body. Never throws.
function buildAlert(title, message, opts = {}) {
  const level = LEVELS.has(opts.level) ? opts.level : levelTag(undefined, opts.priority || "high").slice(4);
  let ids = opts.ids;
  if (opts.uid) {
    if (ids && typeof ids === "object" && !Array.isArray(ids)) ids = { ...ids, uid: opts.uid };
    else if (ids) ids = `${Array.isArray(ids) ? ids.join(", ") : ids}, uid ${opts.uid}`;
    else ids = { uid: opts.uid };
  }
  const a = formatAlert({
    svc: SERVICE_NAME, repo: REPO, kind: opts.kind, level, what: title,
    impact: opts.impact, check: opts.check, detail: message, ids, click: opts.click,
    tags: opts.tags || ["rotating_light"], quiet: opts.quiet === true,
  });
  return { ...a, title: redactContact(a.title), message: redactContact(a.message) };
}

// The Friday forward (src/fridayForward.js, a shared file kept byte-identical) raises three alerts by title;
// each maps to the same kind the gateway uses for the same failure.
function fridayForwardKind(title) {
  const t = String(title || "");
  if (/refused/i.test(t)) return "friday-forward-auth";
  if (/gave up/i.test(t)) return "friday-forward-dead";
  return "friday-forward-queue";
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
// Each takes an optional last argument `extra` ({ kind, what, impact, check, ids }) so a call site names its
// own kind; the defaults below are the helper's most common use.

function notifyCronError(message, uid, extra = {}) {
  return notifyError(extra.what || "Reorder cron failed", message, {
    kind: "reorder-cron-failed",
    impact: "The daily 2 PM reorder check stopped: patients at 20 days out may not have been texted their link.",
    check: "Railway logs for [cron]; POST /admin/trigger-reorder-check reruns it.",
    ...extra,
    tags: ["rotating_light", "clock"],
    uid,
    level: extra.level || "error",
  });
}

function notifySmsError(message, uid, extra = {}) {
  return notifyError(extra.what || "Reorder text could not be sent", message, {
    kind: "sms-send-failed",
    impact: "One patient did not get their reorder link text.",
    check: "Railway logs for [sms]; RingCentral's message log for the main line.",
    ...extra,
    tags: ["rotating_light", "phone"],
    uid,
    level: extra.level || "error",
  });
}

function notifyMondayError(message, itemId, extra = {}) {
  return notifyError(extra.what || "Patient's form answer only partly saved to Monday", message, {
    kind: "monday-partial-write",
    impact: "A patient submitted the reorder form but some of their answers did not reach the Subscription board.",
    check: "Open the item on the Subscription board and compare with the failures listed; Railway logs for [monday].",
    ...extra,
    tags: ["rotating_light", "memo"],
    ids: { item: itemId },
    level: extra.level || "error",
  });
}

function notifySubmissionError(message, uid, extra = {}) {
  return notifyError(extra.what || "Patient's reorder form submit failed", message, {
    kind: "form-submit-failed",
    impact: "A patient pressed Submit and saw an error; their answer was not saved.",
    check: "Railway logs for [api] Submit error; the patient's row on the Subscription board.",
    ...extra,
    tags: ["rotating_light", "clipboard"],
    uid,
    level: extra.level || "error",
  });
}

function notifyAuthError(message, extra = {}) {
  return notifyError(extra.what || "RingCentral login failed, texts cannot be sent", message, {
    kind: "ringcentral-auth-failed",
    impact: "No reorder or confirmation texts go out until RingCentral accepts the login.",
    check: "RingCentral's status page; the RC_* variables on reorder-patient-form (names only).",
    ...extra,
    tags: ["rotating_light", "lock"],
    level: extra.level || "error",
  });
}

function notifyCronSummary(processed, errors, skipped) {
  if (errors > 0) {
    return notifyError(
      `Reorder cron finished with ${errors} error(s)`,
      `Processed: ${processed}, Errors: ${errors}, Skipped: ${skipped}`,
      {
        kind: "reorder-cron-errors",
        impact: "Some patients due today were not queued for their reorder text.",
        check: "The reorder-cron-failed alerts sent just before this one; Railway logs for [cron].",
        priority: "high", tags: ["warning", "clock"], level: "warn",
      }
    );
  }
  // Always sent, as proof the cron ran — but quiet (§5.134 step 3): a daily success is a heartbeat
  // for the alerts page, not a push to a phone. Errors above still push (warn).
  return notifyError(
    `Reorder cron ran, ${processed} sent`,
    `Processed: ${processed}, Skipped: ${skipped}, Errors: 0`,
    {
      kind: "reorder-cron-summary",
      impact: "None: the daily reorder check ran.",
      check: "Nothing to do.",
      priority: processed > 0 ? "default" : "low", tags: ["white_check_mark", "clock"], level: "info", quiet: true,
    }
  );
}

function notifyUnhandled(type, error) {
  return notifyError(
    `Unhandled ${type}`,
    `${error.message}\n\n${error.stack || "No stack trace"}`,
    {
      kind: "unhandled-error",
      impact: "Unknown: something threw that no code caught. The process keeps running.",
      check: "Railway logs for reorder-patient-form around this time; the stack below.",
      priority: "urgent", tags: ["skull"], level: "error",
    }
  );
}

module.exports = {
  notifyHealthCheck,
  notifyError,
  ntfyUrlFor,
  levelTag,
  redactContact,
  buildAlert,
  fridayForwardKind,
  notifyCronError,
  notifySmsError,
  notifyMondayError,
  notifySubmissionError,
  notifyAuthError,
  notifyCronSummary,
  notifyUnhandled,
};

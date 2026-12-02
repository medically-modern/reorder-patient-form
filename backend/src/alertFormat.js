// PORT (CommonJS) of command-center-test services/monday-gateway/alertFormat.mjs (§5.134 step 2). Change the reference first.
/**
 * alertFormat.mjs — the one alert format every service uses (§5.134 step 2, 2026-12-02).
 *
 * THIS FILE IS THE REFERENCE. Every other repo carries a copy (or a line-for-line port for Python / TypeScript /
 * CommonJS), and the gateway's alerts page reads what it produces. Change the format here first, then the copies.
 *
 * An alert built with `formatAlert` is:
 *
 *   Title     <svc>: <what failed>                         "automate-dvs: ePACES not answering, DVS queue paused"
 *   Tags      lvl-<level>, svc-<svc>, kind-<kind>, then the sender's own emoji tags
 *   Priority  from the level: error 5, warn 4, info 2 (quiet: 1, and the tag no-push)
 *   Body      Impact: <who or what is affected>
 *             Check: <the first thing to look at>
 *             <detail: the sender's own text, as before>
 *             Ids: <item ids, PCN, fax id, CAH — never a patient's name>
 *             Runbook: https://github.com/medically-modern/<repo>/blob/main/docs/alerts.md#<kind>
 *   Click     the caller's link when it has one (usually the Monday item), else the runbook
 *
 * - `svc` is the Railway service name, lowercase (`automate-dvs`, `cardinal-api-poller`, `cmd-ctr-server`).
 * - `kind` is a stable id for this kind of alert: lowercase, digits and hyphens, 2–40 characters
 *   (`epaces-down`, `claim-denied`, `monday-writes-failing`). Same failure → same kind, every time. It is the
 *   key for the runbook heading, the alerts page's grouping and (step 3) dedupe. Never put an id or a count in it.
 * - `docs/alerts.md` in the sender's repo has one `## <kind>` heading per kind (GitHub makes that the anchor).
 * - No patient data anywhere (§5.134 step 1): ids, not names.
 *
 * Pure: no I/O, never throws on bad input (a bad kind becomes `unknown`, a bad level `info`), so a sender's
 * alert path can't be broken by its own formatting.
 */

const FORMAT_VERSION = 1;
const ALERT_LEVELS = ["error", "warn", "info"];
const LEVEL_PRIORITY = { error: 5, warn: 4, info: 2 };
const QUIET_PRIORITY = 1;
const KIND_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const SVC_RE = /^[a-z0-9][a-z0-9-]{1,59}$/;
const RUNBOOK_BASE = "https://github.com/medically-modern";
/** ntfy refuses a message over 4,096 bytes; keep room for the runbook line. */
const MAX_MESSAGE = 3800;

/** A header can't carry a character above 255 (an em dash drops the whole push): map the usual typography. */
function asciiHeader(text) {
  return String(text ?? "")
    .replace(/[—–]/g, "-")
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/→/g, "->")
    .replace(/[   ]/g, " ")
    .replace(/[•·]/g, "*")
    .replace(/[^\x00-\xFF]/g, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

/** `svc` cleaned to the Railway-name shape: "cmd ctr server" → "cmd-ctr-server". */
function cleanSvc(svc) {
  const s = String(svc ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return SVC_RE.test(s) ? s : "unknown";
}

function cleanKind(kind) {
  const k = String(kind ?? "").trim().toLowerCase();
  return KIND_RE.test(k) ? k : "unknown";
}

function runbookUrl(repo, kind) {
  const r = String(repo ?? "").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(r)) return "";
  return `${RUNBOOK_BASE}/${r}/blob/main/docs/alerts.md#${cleanKind(kind)}`;
}

function idsText(ids) {
  if (ids == null) return "";
  if (Array.isArray(ids)) return ids.map((x) => String(x).trim()).filter(Boolean).join(", ");
  if (typeof ids === "object") {
    return Object.entries(ids).filter(([, v]) => v != null && String(v).trim() !== "")
      .map(([k, v]) => `${k} ${String(v).trim()}`).join(", ");
  }
  return String(ids).trim();
}

/**
 * Build one alert. Returns `{ title, message, priority, tags, click }` (tags as an array) ready for an ntfy POST:
 * Title / Priority / Tags / Click headers and the message as the body.
 */
function formatAlert({
  svc, repo, kind, level, what, impact, check, detail, ids, click, tags = [], quiet = false,
} = {}) {
  const s = cleanSvc(svc);
  const k = cleanKind(kind);
  const lvl = ALERT_LEVELS.includes(level) ? level : "info";
  let w = asciiHeader(what) || k;
  // A title that already starts with the service ("automate-dvs: …", "[automate-dvs] …") isn't doubled.
  const name = s.replace(/-/g, "[- ]");
  const lead = new RegExp(`^(?:\\[${name}\\]\\s*[:\\-]?|${name}\\s*[:\\-])\\s*`, "i");
  w = w.replace(lead, "");
  const title = `${s}: ${w}`.slice(0, 250);

  const runbook = runbookUrl(repo, k);
  const lines = [];
  if (impact) lines.push(`Impact: ${String(impact).trim()}`);
  if (check) lines.push(`Check: ${String(check).trim()}`);
  if (detail != null && String(detail).trim()) lines.push(String(detail).trim());
  const idLine = idsText(ids);
  if (idLine) lines.push(`Ids: ${idLine}`);
  let message = lines.join("\n");
  if (message.length > MAX_MESSAGE) message = `${message.slice(0, MAX_MESSAGE - 1)}…`;
  if (runbook) message = message ? `${message}\nRunbook: ${runbook}` : `Runbook: ${runbook}`;

  const own = (Array.isArray(tags) ? tags : String(tags || "").split(","))
    .map((t) => asciiHeader(t)).filter((t) => t && !/^(lvl|svc|kind)-/i.test(t) && t !== "no-push");
  const outTags = [`lvl-${lvl}`, `svc-${s}`, `kind-${k}`, ...(quiet ? ["no-push"] : []), ...own];

  const c = String(click ?? "").trim();
  return {
    title,
    message,
    priority: quiet ? QUIET_PRIORITY : LEVEL_PRIORITY[lvl],
    tags: outTags,
    click: /^https:\/\//.test(c) ? c : runbook,
  };
}

/**
 * What the alerts page reads back from a stored alert's tags: its service, kind, and whether it follows the
 * format. `formatted` = it carries svc- and kind- (the level tag is checked separately, as before).
 */
function alertMeta(tags) {
  const list = (tags || []).map((t) => String(t));
  const pick = (p) => {
    const t = list.find((x) => x.toLowerCase().startsWith(p));
    return t ? t.slice(p.length).toLowerCase() : "";
  };
  const svc = pick("svc-");
  const kind = pick("kind-");
  return { svc, kind, quiet: list.includes("no-push"), formatted: SVC_RE.test(svc) && KIND_RE.test(kind) };
}

module.exports = {
  FORMAT_VERSION, ALERT_LEVELS, LEVEL_PRIORITY, QUIET_PRIORITY, KIND_RE, SVC_RE, RUNBOOK_BASE, MAX_MESSAGE,
  asciiHeader, cleanSvc, cleanKind, runbookUrl, formatAlert, alertMeta,
};

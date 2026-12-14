# Alerts runbook: reorder-patient-form

Every ntfy alert this service sends ends with a `Runbook:` link to one heading below (§5.134 step 2 in
command-center-test). Each entry has the same parts, so a person on alert duty can follow it, or paste its
**Claude Code** line into a Claude Code session that has the `ntfy` skill.

Alerts at priority 1-2 go to the -quiet topic (Josh, 2026-12-14: only action items reach the phone).

Service: **reorder-patient-form** (Railway service `reorder-patient-form`, code `backend/`), the 20-day reorder form's
backend. `GET /health` (no key) shows Redis, the queues, RingCentral, the ntfy path itself, stock status and the Friday
forward. `POST /admin/trigger-reorder-check` reruns the daily 2 PM cron (admin key; `rkey "reorder-patient-form"` lists the
names). Patients are named by Monday item id and UID only, never by name or number.

**Never, without Josh:** rerun a paid job that failed, write to Monday or production data, turn on
`PRODUCTION_SMS_ENABLED`, or rerun the cron for the whole subscriber base.

---

## reorder-cron-failed
- **What it means:** the daily 2 PM ET reorder check threw before it finished (`src/cron.js`).
- **Impact:** patients at "20 Days" may not have been queued for their reorder link text today.
- **Is it us?** Usually Monday (the read of the Subscription board) or Redis. Read the error in the body.
- **Do:** check `/health` (Redis connected?) and Railway logs for `[cron]`. Once healthy, ask Josh before rerunning with `POST /admin/trigger-reorder-check`; patients already stamped Reorder Text Sent are skipped, so a rerun does not double-text.
- **Escalate when:** it fails two days running, or the error is a Monday refusal.
- **Claude Code:** "Read the last reorder-cron-failed alert (ntfy skill), check reorder-patient-form's /health and Railway logs around 2 PM ET, and tell me why the cron stopped."

## reorder-cron-errors
- **What it means:** the cron finished but some patients could not be queued (a summary; the per-patient alerts come just before it).
- **Impact:** those patients get no reorder text from today's run.
- **Is it us?** Usually Redis (BullMQ) refusing the job.
- **Do:** read the reorder-enqueue-failed alerts sent just before; check `/health`.
- **Escalate when:** every patient failed.
- **Claude Code:** "Read today's reorder-cron-errors and reorder-enqueue-failed alerts and tell me which items were not queued and why."

## reorder-cron-summary
- **What it means:** the daily cron ran; the count of patients queued. Sent every day on purpose, as proof the cron ran.
- **Quiet (§5.134 step 3):** priority 1 + `no-push`: on the Command Center alerts page as the daily proof, never on a phone. reorder-cron-errors still pushes.
- **Impact:** none.
- **Is it us?** Not a problem.
- **Do:** nothing. A missing summary on a weekday afternoon is the thing to look into.
- **Escalate when:** no summary arrives by 3 PM ET.
- **Claude Code:** "Did reorder-patient-form send its reorder-cron-summary today? If not, check its Railway logs for [cron]."

## patient-no-phone
- **What it means:** a patient is due for their reorder text but their Subscription row has no phone number.
- **Impact:** that patient gets no reorder link text.
- **Is it us?** No, a data gap on the row.
- **Do:** open the item id on the Subscription board and add the phone (or call the patient another way).
- **Escalate when:** many in one day (the phone column read may be broken).
- **Claude Code:** "List the item ids from today's patient-no-phone alerts and check, read-only, whether their phone columns are really empty on the Subscription board."

## reorder-enqueue-failed
- **What it means:** the cron could not put one patient's job on the BullMQ queue.
- **Impact:** that patient gets no reorder text today.
- **Is it us?** Usually Redis.
- **Do:** `/health` for Redis; Railway logs for `[cron]`.
- **Escalate when:** more than a couple, or Redis is disconnected.
- **Claude Code:** "Read the reorder-enqueue-failed alerts and reorder-patient-form's /health; is Redis down?"

## reorder-job-failed
- **What it means:** a patient's reorder job (token, Monday write, text) failed all its retries.
- **Impact:** that patient has no reorder link text.
- **Is it us?** Read the error: Monday, RingCentral or Redis.
- **Do:** check the item's Reorder Link and Reorder Text Sent columns; Railway logs for `[reorder-queue]`. A link can be made by hand with the manual-generator skill.
- **Escalate when:** several in one run.
- **Claude Code:** "Read the last reorder-job-failed alerts and Railway logs for [reorder-queue]; which step failed for each item?"

## sms-send-failed
- **What it means:** RingCentral refused a reorder text (`src/sms.js`), even after a fresh login.
- **Impact:** one patient did not get their text; the job retries.
- **Is it us?** Read RingCentral's answer in the body (rate limit, bad number, outage).
- **Do:** RingCentral's status page; if one item keeps failing, check its phone.
- **Escalate when:** every text fails.
- **Claude Code:** "Read the last sms-send-failed alerts and tell me whether RingCentral is refusing everything or one number."

## confirmation-sms-failed
- **What it means:** the order-confirmation text (after a patient confirms or delays) failed all its retries.
- **Impact:** the patient did not get the confirmation; their form answer IS saved.
- **Is it us?** Usually RingCentral, or no phone on the row.
- **Do:** Railway logs for `[sms-queue]`; the item's phone.
- **Escalate when:** several in a day.
- **Claude Code:** "Read the confirmation-sms-failed alerts and Railway logs for [sms-queue]; why did the texts fail?"

## ringcentral-auth-failed
- **What it means:** RingCentral refused this service's login.
- **Impact:** no reorder or confirmation texts go out until it is fixed.
- **Is it us?** Check RingCentral's status page first; otherwise the JWT or app credentials expired.
- **Do:** the `RC_*` variables on `reorder-patient-form` are Josh's to change.
- **Escalate when:** always; tell Josh.
- **Claude Code:** "Read the last ringcentral-auth-failed alert and check reorder-patient-form's /health sms section; is it RingCentral or our credentials?"

## sms-delivery-issues
- **What it means:** the delivery check (~10 min after a batch, then +30m, +2h, +6h) found texts that failed after their re-send, a re-send that could not be sent, or texts still unconfirmed after the last re-check.
- **Impact:** the listed patients may not have their reorder link.
- **Is it us?** Usually the carrier or the number. RingCentral's message log has the reason.
- **Do:** look up each messageId in RingCentral; call the patient if it failed.
- **Escalate when:** most of a batch failed.
- **Claude Code:** "Read the last sms-delivery-issues alert and summarise, per item id, what RingCentral said."

## sms-verify-failed
- **What it means:** the delivery-check job itself failed its retries.
- **Impact:** failures in that batch were not re-sent or reported.
- **Is it us?** Usually RingCentral's API or Redis.
- **Do:** Railway logs for `[sms-verify]`; check the batch's messages in RingCentral by hand.
- **Escalate when:** it happens two days running.
- **Claude Code:** "Read the sms-verify-failed alert and Railway logs for [sms-verify]; why did the check fail?"

## landline-can-text-failed
- **What it means:** numbers whose original text and re-send both came back "cannot take texts" (SMS-CAR-400/411), but "Can Text" could not be set to No on those items. A number that cannot take texts is otherwise silent: Can Text goes to No, an update names the number, and nobody is alerted or emailed (Josh, 2026-12-09).
- **Impact:** those patients still show Can Text = Yes.
- **Is it us?** Yes or Monday: the "No" label is missing on the Can Text column, the label read failed, or Monday refused the write. The reason is on each line.
- **Do:** set Can Text to No on each listed item; `npm run check:labels` if the label is missing.
- **Escalate when:** every item in the pass failed (the column or label changed).
- **Claude Code:** "Read the last landline-can-text-failed alert, say why Can Text was not set for each item, and fix the cause."

## landline-spike
- **What it means:** 10 or more numbers came back "cannot take texts" in one verify pass (`LANDLINE_SPIKE` in `src/landlines.js`). From Nov 17 to Dec 9 2026 the most in one pass was 3.
- **Impact:** Can Text was set to No on all of them; if they are really mobiles, they wrongly stop counting as textable.
- **Is it us?** Usually not: a carrier or RingCentral problem makes good mobiles fail together. A real batch of landlines would be unusual.
- **Do:** check RingCentral's message log for the listed numbers; if it was an outage, set Can Text back to Yes on those items.
- **Escalate when:** it happens two passes running.
- **Claude Code:** "Read the last landline-spike alert; check RingCentral for those messages and tell me whether it was a carrier problem."

## landline-report-failed
- **What it means:** setting Can Text to No for the landline numbers threw.
- **Impact:** those patients still show Can Text = Yes.
- **Is it us?** Usually Monday; read the error.
- **Do:** set Can Text to No on the listed items; Railway logs for `[landlines]`.
- **Escalate when:** always.
- **Claude Code:** "Read the landline-report-failed alert and Railway logs for [landlines]; what failed?"

## monday-partial-write
- **What it means:** a patient submitted the form but some of the column writes to the Subscription board failed.
- **Impact:** part of the patient's answer is missing on Monday.
- **Is it us?** Read the failures: a Monday 5xx, or a value Monday refused (a code bug).
- **Do:** open the item and compare with the listed failures; tell the team which fields to fill.
- **Escalate when:** the same column fails for several patients.
- **Claude Code:** "Read the last monday-partial-write alert and tell me which columns failed and why, read-only."

## form-submit-failed
- **What it means:** `POST /api/submit` threw; the patient saw "Failed to submit your form".
- **Impact:** that patient's answer was not saved.
- **Is it us?** Read the error; often Monday or Redis.
- **Do:** Railway logs for `[api] Submit error`; the patient can retry with the same link.
- **Escalate when:** more than one in an hour.
- **Claude Code:** "Read the last form-submit-failed alerts and Railway logs for [api]; why are submits failing?"

## token-verify-failed
- **What it means:** opening a reorder link threw (not an expired link, which is not alerted).
- **Impact:** the patient saw an error page.
- **Is it us?** Usually Redis or Monday (the token is checked in both).
- **Do:** `/health`; Railway logs for `[auth]`.
- **Escalate when:** repeats.
- **Claude Code:** "Read the token-verify-failed alerts and reorder-patient-form's /health; why can't links open?"

## stock-status-unavailable
- **What it means:** the Cardinal SKU Tracker board could not be read, or its data is over 48 hours old.
- **Impact:** the form shows no backorder warnings; ordering still works.
- **Is it us?** Check whether cardinal-api-poller's 9:05 ET SKU refresh ran.
- **Do:** `/health` (stock); the SKU Tracker board's Run Log.
- **Escalate when:** over a day.
- **Claude Code:** "Read the last stock-status-unavailable alert, check reorder-patient-form's /health stock section and whether the SKU Tracker refreshed today."

## unhandled-error
- **What it means:** an exception or rejection nothing caught.
- **Impact:** unknown; the process keeps running.
- **Is it us?** Yes, a code bug.
- **Do:** read the stack; Railway logs around the time.
- **Escalate when:** repeats.
- **Claude Code:** "Read the last unhandled-error alert from reorder-patient-form and find the code path in the stack."

## friday-forward-queue
- **What it means:** the Friday forward's in-memory queue is full and dropped a change.
- **Impact:** Friday's copy of the Subscription board misses that change; Monday is fine.
- **Is it us?** Usually Friday not answering.
- **Do:** `/health` (friday); Friday's own health.
- **Escalate when:** repeats.
- **Claude Code:** "Read the friday-forward alerts from reorder-patient-form and its /health friday section; is Friday answering?"

## friday-forward-dead
- **What it means:** a forward to Friday gave up after its retries.
- **Impact:** Friday misses that change; its Monday load usually repairs it.
- **Is it us?** Read Friday's answer in the body.
- **Do:** `/health` (friday).
- **Escalate when:** many in an hour.
- **Claude Code:** "Read the last friday-forward-dead alerts and say whether Friday is down or refusing one kind of write."

## friday-forward-auth
- **What it means:** Friday refused this service's key.
- **Impact:** no changes reach Friday until the key is fixed.
- **Is it us?** Yes: `FRIDAY_API_KEY` on `reorder-patient-form`.
- **Do:** tell Josh; that variable is his to change.
- **Escalate when:** always.
- **Claude Code:** "Check whether reorder-patient-form's Friday key is the one Friday expects (names only, never print values)."

---

The kinds below were added on 2026-12-07 (§5.134 step 4, "fill the silences"): each failure used to reach only the
Railway log. Deduped in `backend/src/alertWatch.js` (once per item or once an hour). `unhandled-error` is now also
once per error message an hour.

## reorder-cron-skipped
- **What it means:** at 2 PM ET the cron could not take its Redis leader lock because Redis threw, so today's run was skipped (as it always was; before 2026-12-07 silently). "Another instance holds the lock" is normal and never alerts.
- **Impact:** no patient was queued for a reorder link today.
- **Is it us?** Yes: Redis (Railway) was not answering.
- **Do:** check `/health` (redis). Once Redis answers, ask Josh before rerunning with `POST /admin/trigger-reorder-check` (patients already stamped are skipped).
- **Escalate when:** always the same day: a whole day's reorders are waiting.
- **Claude Code:** "Read the last reorder-cron-skipped alert for reorder-patient-form (ntfy skill), check its /health and the Redis service on Railway, and tell me whether it is safe to rerun the reorder check."

## monday-write-dead
- **What it means:** a queued Monday write (`reorder-monday-writes`) failed every retry. The caller had stopped waiting after 15 s and was told "queued", so nothing else reports it. Once per column and item an hour.
- **Impact:** one answer or status (the column in the alert) is missing from the patient's Subscription row.
- **Is it us?** Monday refusing or down, or `MONDAY_TOKEN`; the error is in the alert.
- **Do:** open the item and compare with what the patient submitted (Railway logs for `[queue] DEAD LETTER`); a person fixes the row.
- **Escalate when:** several items in an hour (every write failing).
- **Claude Code:** "Read the last monday-write-dead alerts for reorder-patient-form and find the Monday errors in its Railway logs (read-only)."

## insurance-card-not-attached
- **What it means:** a patient uploaded an insurance card with their reorder, but Monday refused the file upload to the Insurance Card column. The submit still succeeded. Once per item an hour.
- **Impact:** the new card is not on the row; nothing retries it.
- **Is it us?** Monday's file API, or `MONDAY_TOKEN`; the error is in the alert.
- **Do:** ask the patient (care team) to send the card again.
- **Escalate when:** several in a day (every upload failing).
- **Claude Code:** "Read the last insurance-card-not-attached alert for reorder-patient-form and find Monday's answer in its Railway logs."

## help-message-not-saved
- **What it means:** `/api/help-message` could not write a patient's message to Monday and answered 500. Once an hour.
- **Impact:** the patient was told to try again; if they don't, the care team never sees it.
- **Is it us?** Usually Monday; the error is in the alert.
- **Do:** fix the cause; the message text is not logged, so it cannot be recovered.
- **Escalate when:** it repeats.
- **Claude Code:** "Read the last help-message-not-saved alert for reorder-patient-form and find the error in its Railway logs."

## started-without-settings
- **What it means:** at startup a required variable was unset (names in the alert): `MONDAY_TOKEN`, `JWT_SECRET`, `REDIS_URL`, `RC_CLIENT_ID`, `RC_CLIENT_SECRET`, `RC_JWT`.
- **Impact:** the cron, the form or the texts fail until it is set.
- **Is it us?** Yes: a Railway variable is missing.
- **Do:** tell Josh; only he changes Railway variables.
- **Escalate when:** always.
- **Claude Code:** "Check (names only, never values) which required variables reorder-patient-form is missing."

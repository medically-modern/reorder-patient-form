const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis");
const cookieParser = require("cookie-parser");
const multer = require("multer");
const { verifyReorderToken, generateReorderToken, requireAuth, logout, COOKIE_OPTIONS } = require("./auth");
const {
  getPatientData, getPatientOrderDetails, processReorderSubmission, findPatientByPhone, findPatientByUid, getPatientItemById,
  writeHelpMessage, storeTokenInMonday, getStatusIndexMap, resolveStatusIndex, initWriteQueue, uploadFileToMonday,
  mondayQuery, getOopEstimateColumns,
} = require("./monday");
const { getProductStatus, toPatientMap, skuHealthCheck } = require("./skuStatus");
const { sendSMS, buildConfirmationText, smsHealthCheck } = require("./sms");
const { uploadInsuranceCard } = require("./s3");
const { queueHealthCheck } = require("./queue");
const { startCron, checkAndProcessReorders } = require("./cron");
const { notifySubmissionError, notifySmsError, notifyUnhandled, notifyError, notifyHealthCheck } = require("./notify");
const { redis, healthCheck, getCachedPatientData, cachePatientData, invalidatePatientCache, acquireSubmissionLock, releaseSubmissionLock, deleteReorderToken, getIdempotencyResult, setIdempotencyResult, markSubmitted, hasSubmitted } = require("./redis");
const { enqueueConfirmationSms } = require("./queue");
const { COLUMNS, stediBackendConfig } = require("./config");
const { onceEvery, safeError, missingSettings } = require("./alertWatch");

// Failures that used to reach only the log (alertWatch.js): once per item, or once an hour.
const alertOncePerHour = onceEvery();
const { fetchBackendEstimate } = require("./oopEstimator");
const { buildOopEstimateResponse, parseInfusionSetsParam } = require("./oopEstimateRoute");

const app = express();

// RETIRED Monday webhook path for OOP estimate inputs (see the route below). The
// board's webhooks still POST here until they are deleted, so the path is still
// known to the rate limiter and still answers 200.
const OOP_WEBHOOK_PATH = "/webhooks/monday/oop-inputs";

// ─── Multer for file uploads (insurance cards) ───
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,   // 10MB max per file
    files: 2,                      // Front + back of insurance card
  },
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/heic", "image/heif", "application/pdf"];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`File type ${file.mimetype} not allowed. Please upload JPEG, PNG, HEIC, or PDF.`));
    }
  },
});

// ─── Security headers ───
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "script-src": ["'self'"],
      "style-src": ["'self'", "https:", "'unsafe-inline'"],
      "font-src": ["'self'", "https:", "data:"],
      "img-src": ["'self'", "data:", "https:"],
    },
  },
}));

// ─── CORS ───
const ALLOWED_ORIGINS = [
  "https://medically-modern.github.io",
  "https://reorder.medicallymodern.com",
  process.env.REORDER_URL,
].filter(Boolean);

app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.some((o) => origin.startsWith(o))) return cb(null, true);
    cb(new Error("Not allowed by CORS"));
  },
  credentials: true,
}));

app.use(express.json());
app.use(cookieParser());
app.set("trust proxy", 1);

// ─── Rate limiters ───
const redisStore = (prefix) => new RedisStore({ sendCommand: (...args) => redis.call(...args), prefix: `rl:reorder:${prefix}:` });
// The retired Monday webhook path stays exempt: until the board's webhooks are deleted
// it still arrives from a handful of Monday IPs, one call per changed column, and a
// batch eligibility check would blow a 60/min per-IP limit and make Monday retry.
const globalLimiter = rateLimit({
  windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false, store: redisStore("global"),
  skip: (req) => req.path === OOP_WEBHOOK_PATH,
});
const authLimiter = rateLimit({ windowMs: 60_000, max: 10, standardHeaders: true, legacyHeaders: false, store: redisStore("auth") });
const apiLimiter = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false, store: redisStore("api") });

app.use(globalLimiter);

// ─── Health check ───
app.get("/health", async (req, res) => {
  const redisOk = await healthCheck();
  const queue = queueHealthCheck();
  const sms = smsHealthCheck();
  const notify = notifyHealthCheck();
  res.json({
    status: "ok",
    service: "reorder-patient-form",
    redis: redisOk ? "connected" : "disconnected",
    queue,
    sms,
    // Alerting is the channel that reports every other failure here, so its own
    // state has to be externally visible — otherwise a dead notification path
    // looks exactly like a healthy service with nothing to report.
    notify,
    // Stock status fails silently to the patient on purpose — a wrong badge is worse
    // than none. That makes an outage look identical to "everything is in stock", so
    // its state has to be readable from outside.
    stock: skuHealthCheck(),
    // The OOP number comes from the Stedi backend. Without these two variables the form
    // silently shows the (possibly stale) Monday column instead of a live quantity-aware
    // estimate, which is indistinguishable from a healthy service — so say so here.
    stediBackend: (() => {
      const cfg = stediBackendConfig();
      return cfg.url && cfg.adminKey ? "configured" : "not configured (OOP_ESTIMATOR_URL / OOP_ESTIMATOR_KEY) — column fallback only";
    })(),
    oopWebhook: "retired (Stedi backend writes OOP Estimate)",
    // The Friday forward (src/fridayForward.js): on or off, the boards it names, and its counts. A give-up is
    // also pushed, but a forward switched off or misconfigured says so only here.
    friday: require("./monday").fridayForward.status(),
    // The Friday read shadow (src/fridayShadow.js): on or off and why, and its counts (never a value).
    friday_shadow: require("./monday").fridayShadow.health(),
    cron: "active",
    timestamp: new Date().toISOString(),
  });
});

// ─── Frontend config ───
app.get("/api/config", (req, res) => {
  res.json({
    googleMapsKey: process.env.GOOGLE_MAPS_API_KEY || null,
  });
});

// ═══════════════════════════════════════════════════════
// AUTH ROUTES
// ═══════════════════════════════════════════════════════

// GET /auth/verify/:token — Verify reorder token, issue session
app.get("/auth/verify/:token", authLimiter, async (req, res) => {
  try {
    const { token } = req.params;
    const result = await verifyReorderToken(token);

    if (result.error) {
      // Token expired/invalid — check if the patient already submitted successfully
      // This handles the case where response was lost to client on a spotty connection
      if (result.status === 401) {
        try {
          const { lookupTokenInMonday, getPatientItemById } = require("./monday");
          // Resolve the exact row via Monday (token is unique per row, even after Redis expiry)
          const found = await lookupTokenInMonday(token);
          if (found?.itemId) {
            const patient = await getPatientItemById(found.itemId);
            if (patient) {
              const responseCol = patient.column_values?.find(c => c.id === COLUMNS.PATIENT_ORDER_RESPONSE);
              if (responseCol?.text) {
                return res.status(200).json({
                  success: false,
                  alreadySubmitted: true,
                  message: "Your order has already been submitted. If you need to make changes, please text or call us.",
                });
              }
            }
          }
        } catch (lookupErr) {
          console.warn("[auth] Already-submitted lookup failed:", lookupErr.message);
        }
      }
      return res.status(result.status).json({ error: result.error });
    }

    // Check if patient already submitted — catches the case where token was
    // recovered from Monday after Redis deletion (the 401-branch check above
    // only fires when token verification fails; this catches when it succeeds
    // via Monday fallback re-seeding).
    const alreadyDone = await hasSubmitted(result.itemId || result.uid);
    if (alreadyDone) {
      return res.status(200).json({
        success: false,
        alreadySubmitted: true,
        message: "Your order has already been submitted. If you need to make changes, please text or call us.",
      });
    }

    // Set session cookie
    res.cookie("session", result.jwt, COOKIE_OPTIONS);

    // Also return in body for cross-origin
    res.json({ success: true, uid: result.uid, token: result.jwt });
  } catch (err) {
    console.error("[auth] Error verifying reorder token:", err.message);
    notifyError("Patient's reorder link failed to open", `Token verification failed: ${err.message}`, {
      kind: "token-verify-failed", tags: ["lock"], level: "error",
      impact: "A patient clicked their reorder link and saw an error.",
      check: "Redis and Monday reachability; Railway logs for [auth].",
    });
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// GET /auth/check — Check if session is valid
app.get("/auth/check", requireAuth, (req, res) => {
  res.json({ authenticated: true, uid: req.uid });
});

// POST /auth/logout — End session
app.post("/auth/logout", requireAuth, async (req, res) => {
  try {
    const jwt = require("jsonwebtoken");
    const sessionToken = req.cookies?.session || req.headers.authorization?.slice(7);
    const decoded = jwt.decode(sessionToken);
    if (decoded?.jti && decoded?.exp) {
      await logout(decoded.jti, decoded.exp);
    }
    res.clearCookie("session", { ...COOKIE_OPTIONS, maxAge: 0 });
    res.json({ success: true });
  } catch (err) {
    console.error("[auth] Logout error:", err.message);
    res.clearCookie("session", { ...COOKIE_OPTIONS, maxAge: 0 });
    res.json({ success: true });
  }
});

// ═══════════════════════════════════════════════════════
// ADMIN ROUTE — Generate reorder token for a patient
// This would be called by the command center / automation
// to create the reorder link 20 days before order date
// ═══════════════════════════════════════════════════════

app.post("/admin/generate-token", async (req, res) => {
  try {
    // Simple API key auth for admin routes
    const apiKey = req.headers["x-api-key"];
    if (apiKey !== process.env.ADMIN_API_KEY) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { phone, uid } = req.body;
    if (!phone && !uid) {
      return res.status(400).json({ error: "Phone or UID required" });
    }

    let patientUid = uid;
    let patientPhone = phone;
    let patientItemId = req.body.itemId || null;

    // If phone provided, look up the patient
    if (phone && !uid) {
      const patient = await findPatientByPhone(phone);
      if (!patient || !patient.uid) {
        return res.status(404).json({ error: "Patient not found" });
      }
      patientUid = patient.uid;
      patientPhone = patient.phone;
      patientItemId = patientItemId || patient.itemId;
    }

    // Resolve the exact Monday row (itemId) the token belongs to. Writes route by
    // itemId, not UID, because a patient can have multiple rows sharing one UID.
    // If the caller didn't supply itemId, fall back to the first row for this UID.
    if (!patientItemId && patientUid) {
      const item = await findPatientByUid(patientUid);
      if (!item) {
        return res.status(404).json({ error: "Patient not found" });
      }
      patientItemId = item.id;
    }
    if (!patientItemId) {
      return res.status(404).json({ error: "Patient row not found" });
    }

    // Generate token (bound to this specific order row)
    const token = await generateReorderToken(patientUid, patientItemId);
    const reorderUrl = process.env.REORDER_URL || "https://reorder.medicallymodern.com";
    const link = `${reorderUrl}?token=${token}`;

    // Store token + link in Monday (this exact row)
    await storeTokenInMonday(patientItemId, token, link);

    console.log(`[admin] Reorder token generated for UID ${patientUid}`);

    res.json({
      success: true,
      uid: patientUid,
      itemId: String(patientItemId),
      link,
      token,
      expiresIn: "20 days",
    });
  } catch (err) {
    console.error("[admin] Error generating token:", err.message, err.stack);
    res.status(500).json({ error: "Failed to generate reorder token" });
  }
});

// POST /admin/trigger-reorder-check — Manually trigger the cron job
app.post("/admin/trigger-reorder-check", async (req, res) => {
  try {
    const apiKey = req.headers["x-api-key"];
    if (apiKey !== process.env.ADMIN_API_KEY) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    console.log("[admin] Manual reorder check triggered");
    const result = await checkAndProcessReorders();
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("[admin] Manual reorder check failed:", err.message);
    res.status(500).json({ error: "Reorder check failed" });
  }
});

// POST /admin/refresh-oop-estimates — RETIRED. This used to recompute OOP_ESTIMATE
// from this repo's own estimator (one row, or a board-wide backfill). The Stedi
// backend owns that column now; refresh or backfill it from there. Answers 200 so an
// old automation calling it does not alarm, but writes nothing.
app.post("/admin/refresh-oop-estimates", async (req, res) => {
  const apiKey = req.headers["x-api-key"];
  if (apiKey !== process.env.ADMIN_API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  console.log("[admin] /admin/refresh-oop-estimates called — retired, nothing written (Stedi backend owns OOP Estimate)");
  res.json({
    success: true,
    retired: true,
    message: "Retired: the Stedi backend (stedi-monday-integration) writes OOP Estimate. Refresh or backfill it there.",
  });
});

// ═══════════════════════════════════════════════════════
// MONDAY WEBHOOK — RETIRED
// One Monday webhook per former OOP input column still points here until it is
// deleted from the board (`npm run check:oop-webhooks` lists them). Nothing is
// recomputed any more; the event is acknowledged so Monday does not retry, and the
// one-time challenge handshake is still echoed so a stray re-creation cannot wedge.
// ═══════════════════════════════════════════════════════

let _oopWebhookRetiredLogged = false;
app.post(OOP_WEBHOOK_PATH, (req, res) => {
  if (req.body?.challenge) {
    return res.json({ challenge: req.body.challenge });
  }
  if (!_oopWebhookRetiredLogged) {
    _oopWebhookRetiredLogged = true;
    console.log("[oop-webhook] retired — events are acknowledged and ignored; delete the board webhooks (npm run check:oop-webhooks)");
  }
  res.json({ ok: true, retired: true });
});

// ═══════════════════════════════════════════════════════
// CONFIRMATION TEXT — now handled via BullMQ delayed job
// See queue.js: enqueueConfirmationSms()
// ═══════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════
// PATIENT API ROUTES (all require auth)
// ═══════════════════════════════════════════════════════

// GET /api/me — Full patient data for reorder form
app.get("/api/me", apiLimiter, requireAuth, async (req, res) => {
  try {
    // Always pull fresh from Monday — no cache
    const data = await getPatientData(req.itemId);
    if (!data) {
      return res.status(404).json({ error: "Patient not found" });
    }

    // Strip internal fields
    const { itemId, ...safeData } = data;
    res.json(safeData);
  } catch (err) {
    console.error("[api] Error fetching patient data:", err.message);
    res.status(500).json({ error: "Unable to load your data. Please try again." });
  }
});

// GET /api/order-options — Get dropdown options for order fields
app.get("/api/order-options", apiLimiter, requireAuth, async (req, res) => {
  try {
    // Stock status is a courtesy on top of the reorder, never a gate on it. If the SKU
    // board is unreachable the form must still load and still submit, just without the
    // backorder notes.
    //
    // getProductStatus handles its own failures — it degrades to an empty map, records
    // the reason on /health and alerts — so it does not throw. The catch is a backstop
    // for anything unforeseen, and deliberately keeps the same never-block-the-reorder
    // behaviour rather than letting it 500 the whole endpoint.
    const [indexMap, productStatus] = await Promise.all([
      getStatusIndexMap(),
      getProductStatus(mondayQuery)
        .then(toPatientMap)
        .catch((err) => {
          console.warn("[api] Stock status unavailable, rendering without it:", err.message);
          return {};
        }),
    ]);

    // Build human-readable options from the index map
    const buildOptions = (columnId) => {
      const colMap = indexMap[columnId];
      if (!colMap) return [];
      return Object.entries(colMap)
        .filter(([label]) => label && label !== "not serving" && label.trim() !== "")
        .map(([label, index]) => ({
          label: label.split(" ").map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" "),
          index,
        }))
        .sort((a, b) => a.index - b.index);
    };

    res.json({
      sensorsTypes: buildOptions(COLUMNS.SENSORS_TYPE),
      suppliesTypes: buildOptions(COLUMNS.SUPPLIES_TYPE),
      infusionSets: buildOptions(COLUMNS.INFUSION_SET_1),
      // { "Infusion Sets::autosoft 90 6 mm 23\"": "backordered" } — unavailable products
      // only. An absent key means say nothing. Empty when the SKU board is unreachable
      // or its poller has gone stale.
      productStatus,
      insuranceTypes: [
        "United", "Aetna", "Cigna", "Anthem BCBS", "Medicare",
        "Medicaid", "NYSHIP", "Fidelis", "WellCare", "Humana", "Other",
      ],
    });
  } catch (err) {
    console.error("[api] Error fetching order options:", err.message);
    res.status(500).json({ error: "Unable to load options." });
  }
});

// GET /api/oop-estimate?infusionSets=N — the number on the form's OOP card.
// Asks the Stedi backend (POST /oop/estimate) for this row with the quantity the patient
// is choosing; when the backend cannot be reached, falls back to the OOP Estimate column
// the backend last wrote to Monday (source: "column" — not quantity-aware). This repo
// does no math either way. Shape: oopEstimateRoute.js.
app.get("/api/oop-estimate", apiLimiter, requireAuth, async (req, res) => {
  try {
    if (!req.itemId) {
      return res.status(404).json({ ok: false, error: "Patient not found" });
    }
    const infusionSets = parseInfusionSetsParam(req.query.infusionSets);
    const result = await buildOopEstimateResponse({
      itemId: req.itemId,
      infusionSets,
      fetchEstimate: fetchBackendEstimate,
      readColumns: getOopEstimateColumns,
    });
    if (result.notFound) {
      return res.status(404).json({ ok: false, error: "Patient not found" });
    }
    res.json(result);
  } catch (err) {
    console.error("[api] OOP estimate error:", err.message);
    res.status(500).json({ ok: false, error: "Unable to load your estimate right now." });
  }
});

// POST /api/submit — Submit the reorder form
// Accepts multipart/form-data (with optional insurance card files) or JSON
// Supports idempotency key via X-Idempotency-Key header for safe retries
app.post("/api/submit", apiLimiter, requireAuth, upload.array("cards", 2), async (req, res) => {
  try {
    // ─── Idempotency check ───
    const idempotencyKey = req.headers["x-idempotency-key"];
    if (idempotencyKey) {
      const cached = await getIdempotencyResult(idempotencyKey);
      if (cached) {
        console.log(`[api] Idempotency hit for key ${idempotencyKey.slice(0, 8)}… — returning cached response`);
        return res.status(cached.status).json(cached.body);
      }
    }

    // Prevent double submission
    const lockAcquired = await acquireSubmissionLock(req.itemId || req.uid);
    if (!lockAcquired) {
      return res.status(409).json({ error: "Your form is already being submitted. Please wait." });
    }

    try {
      // Parse submission — multipart sends JSON in a "submission" field, plain JSON sends it in the body
      const submission = req.body.submission ? JSON.parse(req.body.submission) : req.body;

      // Validate required fields
      if (!submission.response || !["confirm", "delay", "cancel"].includes(submission.response)) {
        return res.status(400).json({ error: "Invalid response. Must be confirm, delay, or cancel." });
      }

      // Validate delay-specific fields
      if (submission.response === "delay" && !submission.indefinite && !submission.newOrderDate) {
        return res.status(400).json({ error: "Please select a new order date or choose indefinitely." });
      }

      // Validate new order date cannot be earlier than current order date
      if (submission.response === "delay" && submission.newOrderDate && submission.currentOrderDate) {
        const newDate = new Date(submission.newOrderDate);
        const currentDate = new Date(submission.currentOrderDate);
        if (newDate < currentDate) {
          return res.status(400).json({
            error: "Sorry, this is the earliest insurance will cover your reorder. Please text/call us if there is an extraordinary situation where your order date needs to be pushed up.",
          });
        }
      }

      // Validate ZIP code in address if changed
      if (submission.addressChange?.address) {
        const zipMatch = submission.addressChange.address.match(/\b(\d{5})\b/);
        if (!zipMatch) {
          return res.status(400).json({ error: "Address must include a valid 5-digit ZIP code." });
        }
      }

      // Validate insurance fields if changed
      if (submission.insuranceResponse === "changed") {
        if (!submission.newInsuranceType) {
          return res.status(400).json({ error: "Please select your new insurance type." });
        }
        if (!submission.newMemberId) {
          return res.status(400).json({ error: "Please enter your new member ID." });
        }
      }

      // Validate infusion set quantities
      if (submission.orderChanges) {
        const qty1 = parseFloat(submission.orderChanges.infQty1) || 0;
        const qty2 = parseFloat(submission.orderChanges.infQty2) || 0;
        const totalQty = qty1 + qty2;

        const maxQty = submission.isAnthemOrCigna ? 9 : 3;
        if (totalQty > maxQty) {
          return res.status(400).json({
            error: `Total infusion set quantity cannot exceed ${maxQty}. Current total: ${totalQty}.`,
          });
        }
      }

      // ─── Insurance card upload (merged into submit) ───
      const uploadedCardUrls = [];
      if (req.files && req.files.length > 0) {
        const itemId = req.itemId;

        for (const file of req.files) {
          // Save to Railway volume (local backup)
          const s3Result = await uploadInsuranceCard(
            file.buffer, file.originalname, file.mimetype, req.uid
          );
          uploadedCardUrls.push(s3Result.url);

          // Upload to Monday Insurance Card file column
          if (itemId) {
            const mondayResult = await uploadFileToMonday(
              itemId, COLUMNS.INSURANCE_CARD, file.buffer, file.originalname
            );
            if (!mondayResult.success) {
              console.warn(`[api] Monday file upload failed for UID ${req.uid}:`, mondayResult);
              // The submit still succeeds; nothing retries the file, so the card is not on the row.
              if (alertOncePerHour(`card:${itemId}`)) {
                notifyError("Insurance card not attached to the Monday row", `Monday refused the file upload: ${safeError(mondayResult.error)}`, {
                  kind: "insurance-card-not-attached", level: "error", tags: ["warning"],
                  impact: "The patient uploaded a new insurance card with their reorder, but it is not on their Subscription row. Nothing retries it.",
                  check: "Railway logs for [api] Monday file upload failed; ask the patient for the card again.",
                  ids: { item: itemId, uid: req.uid },
                });
              }
            }
          }
        }
        submission.insuranceCardUrls = uploadedCardUrls;
        console.log(`[api] Insurance cards uploaded for UID ${req.uid}: ${uploadedCardUrls.length} file(s)`);
      }

      // ─── Process Monday writes ───
      const result = await processReorderSubmission(req.itemId, submission);

      if (result.partial) {
        return res.status(207).json({
          success: false,
          message: `Saved ${result.saved} field(s), but some had issues.`,
          failures: result.failures,
        });
      }

      // Return success with response-specific message
      const messages = {
        confirm: "Thank you! Your order has been confirmed. We'll begin processing it shortly. Please reach out if anything changes.",
        delay: submission.indefinite
          ? "Thank you! Your order has been paused. When you're ready to resume, please text or call us to set a new order date."
          : "Thank you! Your order has been successfully postponed to the new date. Please reach out if anything changes.",
      };

      let message = messages[submission.response] || messages.confirm;

      // Invalidate the reorder token so the link can't be reused after successful submission
      if (req.reorderToken) {
        await deleteReorderToken(req.reorderToken);
        console.log(`[auth] Reorder token invalidated after successful submission for UID ${req.uid}`);
      }

      const responseBody = { success: true, message };
      const responseStatus = 200;

      // Cache successful response for idempotency
      if (idempotencyKey) {
        await setIdempotencyResult(idempotencyKey, { status: responseStatus, body: responseBody });
      }

      // Mark as submitted — prevents re-submission even if token is recovered from Monday.
      // TTL = 30 days (outlasts the 20-day token window with margin).
      await markSubmitted(req.itemId || req.uid, 86400 * 30);

      res.status(responseStatus).json(responseBody);

      // ─── Enqueue confirmation SMS via BullMQ (persisted, auto-retries) ───
      // Send for confirm and delay responses (not cancel — patient is leaving)
      if (submission.response === "confirm" || submission.response === "delay") {
        await enqueueConfirmationSms(req.itemId, {});
      }
    } finally {
      await releaseSubmissionLock(req.itemId || req.uid);
    }
  } catch (err) {
    console.error("[api] Submit error:", err.message, err.stack);
    await notifySubmissionError(`Submit failed: ${err.message}`, req.uid);
    await releaseSubmissionLock(req.itemId || req.uid).catch(() => {});
    res.status(500).json({ error: "Failed to submit your form. Please try again." });
  }
});

// POST /api/help-message — Standalone care team message (completely separate from order submission)
app.post("/api/help-message", apiLimiter, requireAuth, async (req, res) => {
  try {
    const { helpMessage, helpChip } = req.body;
    if (!helpMessage || !helpMessage.trim()) {
      return res.status(400).json({ error: "Please type a message first." });
    }

    await writeHelpMessage(req.itemId, helpMessage.trim(), helpChip);
    res.json({ success: true });
  } catch (err) {
    console.error("[api] Help message error:", err.message);
    if (alertOncePerHour("help-message")) {
      notifyError("A patient's help message was not saved", `Error: ${safeError(err)}`, {
        kind: "help-message-not-saved", level: "warn",
        impact: "The patient was told to try again; if they don't, the care team never sees the message. Others this hour are not alerted.",
        check: "Railway logs for [api] Help message error; Monday's status.",
        ids: { item: req.itemId },
      });
    }
    res.status(500).json({ error: "Couldn't send your message. Please try again." });
  }
});

// NOTE: /api/upload-insurance-card merged into /api/submit
// NOTE: /files/ route removed — volume detached, files live in Monday only

// ─── Error handler for multer ───
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({ error: "File too large. Maximum size is 10MB." });
    }
    if (err.code === "LIMIT_FILE_COUNT") {
      return res.status(400).json({ error: "Too many files. Maximum is 2 (front and back of card)." });
    }
    return res.status(400).json({ error: err.message });
  }
  next(err);
});

// ─── Start server ───
const PORT = process.env.PORT || 3001;

app.listen(PORT, () => {
  console.log(`[reorder-api] Reorder patient form backend running on port ${PORT}`);
  initWriteQueue();
  startCron();
  // Without these the cron, the form or the texts fail: say so at startup (names only).
  const missing = missingSettings();
  if (missing.length) {
    console.error(`[startup] Missing required settings: ${missing.join(", ")}`);
    notifyError("Started without required settings", `Missing: ${missing.join(", ")}`, {
      kind: "started-without-settings", level: "error",
      impact: "Reorder links, the form or the texts fail until the variables are set.",
      check: "The Railway variables of reorder-patient-form (Josh changes them).",
    });
  }
});

// ─── Global error handlers → ntfy ───
process.on("uncaughtException", (err) => {
  console.error("[FATAL] Uncaught exception:", err);
  // Once per error an hour: the same throw on every request would otherwise push on every request.
  if (alertOncePerHour(`unhandled:${err && err.message}`)) notifyUnhandled("Exception", err);
});

process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error("[FATAL] Unhandled rejection:", err);
  if (alertOncePerHour(`unhandled:${err.message}`)) notifyUnhandled("Rejection", err);
});

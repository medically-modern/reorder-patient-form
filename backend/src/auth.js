const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { AUTH } = require("./config");
const {
  storeReorderToken, getReorderToken, deleteReorderToken,
  checkAuthRateLimit, blacklistSession, isSessionBlacklisted,
} = require("./redis");
const { lookupTokenInMonday, getPatientItemById } = require("./monday");
const { evaluateLink, linkRowFromItem } = require("./linkGate");

// Read the row live and run the gate. Used by /auth/verify (above) and /api/submit.
async function checkLink(token, itemId, issuedAt = null) {
  const item = await getPatientItemById(itemId);
  return evaluateLink({ token, row: item ? linkRowFromItem(item) : null, issuedAt });
}

const JWT_SECRET = process.env.JWT_SECRET;

// ═══════════════════════════════════════════════════════
// DIRECT TOKEN AUTH FLOW
// ═══════════════════════════════════════════════════════
//
// Unlike the subscriber portal (which uses phone → magic link → verify),
// the reorder form uses a DIRECT TOKEN link:
//
// 1. System generates a reorder token and stores it in Redis + Monday
// 2. SMS is sent with link: https://reorder.example.com?token=<TOKEN>
// 3. Patient clicks link → token is verified → JWT session issued
// 4. Patient fills out form within that session
//
// The token is REUSABLE: it stays alive in Redis until its TTL expires
// (closed 30 days after the send by linkGate.js; see verifyReorderToken). Each click
// issues a fresh JWT session (24h). Patient can re-open the link anytime.

// ─── Generate a reorder token for a patient ───

async function generateReorderToken(uid, itemId) {
  const token = crypto.randomBytes(AUTH.TOKEN_BYTES).toString("hex");
  await storeReorderToken(token, uid, itemId, AUTH.TOKEN_TTL);
  console.log(`[auth] Reorder token generated for UID ${uid} (item ${itemId})`);
  return token;
}

// ─── Verify reorder token → issue JWT session ───

async function verifyReorderToken(token) {
  if (!token || token.length !== AUTH.TOKEN_BYTES * 2) {
    return { error: "Invalid link", status: 400 };
  }

  // Rate limit by token prefix to prevent brute force
  const tokenPrefix = token.slice(0, 8);
  const allowed = await checkAuthRateLimit(`token:${tokenPrefix}`, AUTH.RATE_LIMIT_AUTH, AUTH.RATE_LIMIT_AUTH_WINDOW);
  if (!allowed) {
    return { error: "Too many attempts. Please try again later.", status: 429 };
  }

  // Lookup token in Redis first, fall back to Monday if Redis missed (restart/flush).
  // The token is unique per Monday row, so it is the reliable way to resolve the
  // exact order (itemId) — not the UID, which can be shared across rows.
  let rec = await getReorderToken(token);
  let uid = rec?.uid || null;
  let itemId = rec?.itemId || null;
  const issuedAt = rec?.issuedAt || null;
  let reseed = false;

  if (!uid || !itemId) {
    // Redis missed (expired, restart/flush), or a legacy record without itemId: recover the
    // exact row by token. Re-seeding waits until the gate below has passed, and then keeps
    // the original send time and only the time left, never a fresh TTL (that restart is how
    // a 42-day-old link reopened on 2026-12-08).
    try {
      const found = await lookupTokenInMonday(token);
      if (found) {
        uid = uid || found.uid;
        itemId = found.itemId;
        reseed = true;
      }
    } catch (err) {
      console.error(`[auth] Monday fallback lookup failed:`, err.message);
    }
  }

  if (!uid || !itemId) {
    return { error: "This link has expired or already been used. Please contact us for a new one.", status: 401 };
  }

  // The gate (linkGate.js): still this row's token, under LINK_MAX_AGE_DAYS since it was sent,
  // not already answered for this link, subscription not Paused / Not Active. Read live.
  let gate;
  try {
    gate = await checkLink(token, itemId, issuedAt);
  } catch (err) {
    console.error(`[auth] Link check could not read Monday for item ${itemId}:`, err.message);
    return { error: "We couldn't load your order just now. Please try your link again in a few minutes.", status: 503 };
  }
  if (!gate.ok) {
    console.log(`[auth] Link refused for item ${itemId}: ${gate.reason}`);
    if (gate.alreadySubmitted) return { alreadySubmitted: true, message: gate.message, status: 200 };
    return { error: gate.message, status: gate.reason === "inactive" ? 403 : 410, reason: gate.reason };
  }

  if (reseed) {
    const leftSec = Math.floor((gate.sentAt + AUTH.LINK_MAX_AGE_DAYS * 86400 * 1000 - Date.now()) / 1000);
    if (leftSec > 0) {
      await storeReorderToken(token, uid, itemId, leftSec, gate.sentAt);
      console.log(`[auth] Token re-seeded in Redis from Monday for UID ${uid} (item ${itemId}), ${Math.ceil(leftSec / 86400)} day(s) left`);
    }
  }

  // Token stays alive — the patient can re-open the link until the gate closes it

  // Generate JWT
  const jti = crypto.randomUUID();
  const jwtToken = jwt.sign(
    { uid, itemId, jti, purpose: "reorder", reorderToken: token },
    JWT_SECRET,
    { expiresIn: AUTH.JWT_EXPIRY, issuer: "mm-reorder-form" }
  );

  console.log(`[auth] Reorder session created for UID ${uid} (item ${itemId}, jti: ${jti})`);

  return {
    success: true,
    jwt: jwtToken,
    uid,
    itemId,
    expiresIn: AUTH.JWT_EXPIRY,
  };
}

// ─── JWT authentication middleware ───

function requireAuth(req, res, next) {
  // Check cookie first, then Authorization header
  let token = req.cookies?.session;
  if (!token) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith("Bearer ")) {
      token = authHeader.slice(7);
    }
  }
  if (!token) {
    return res.status(401).json({ error: "Not authenticated" });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET, { issuer: "mm-reorder-form" });
    req.uid = payload.uid;
    req.itemId = payload.itemId || null;
    req.jti = payload.jti;
    req.reorderToken = payload.reorderToken;

    // Check blacklist
    isSessionBlacklisted(payload.jti).then(async (blacklisted) => {
      if (blacklisted) {
        return res.status(401).json({ error: "Session expired" });
      }
      // Legacy sessions (JWT issued before itemId routing) carry no itemId.
      // Recover the exact row from the per-row token so writes route correctly.
      if (!req.itemId && req.reorderToken) {
        try {
          const found = await lookupTokenInMonday(req.reorderToken);
          if (found?.itemId) req.itemId = found.itemId;
        } catch (e) {
          console.warn("[auth] itemId recovery in requireAuth failed:", e.message);
        }
      }
      next();
    }).catch((err) => {
      console.error("[auth] Blacklist check failed:", err.message);
      // Fail open — JWT is still cryptographically valid, allow the request
      next();
    });
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return res.status(401).json({ error: "Session expired. Please use your original link to start a new session." });
    }
    return res.status(401).json({ error: "Invalid session" });
  }
}

// ─── Logout ───

async function logout(jti, exp) {
  const remaining = exp - Math.floor(Date.now() / 1000);
  if (remaining > 0) {
    await blacklistSession(jti, remaining);
  }
}

// ─── Cookie config ───

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "none",
  maxAge: 24 * 60 * 60 * 1000, // 24 hours
  path: "/",
};

module.exports = {
  generateReorderToken,
  checkLink,
  verifyReorderToken,
  requireAuth,
  logout,
  COOKIE_OPTIONS,
};

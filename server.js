require("dotenv").config();
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const express = require("express");
const bcrypt = require("bcryptjs");
const cookieParser = require("cookie-parser");
const cors = require("cors");
const QRCode = require("qrcode");
const { db, nowIso, addHoursIso } = require("./db");
const { getSupabaseEnv, isSupabaseConfigured, createAnonClient, createUserClient, createServiceRoleClient } = require("./supabase-client");
const sbRepo = require("./supabase-repo");
const {
  sendSmsAlert,
  getSanitizedSmsSettings,
  getSmsModeForService,
  saveSmsSettings,
  sendTestSms
} = require("./sms");

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE = "capywait_session";
const SB_TOKEN_COOKIE = "capywait_sb_token";

// In-memory demo reset codes for the 3-step forgot-password flow
const resetCodes = new Map();

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(cookieParser());

// =========================================================================
// Helpers
// =========================================================================

const BILLING_PLANS = [
  {
    id: "trial",
    name: "1-Day Free Trial",
    pricePhp: 0,
    periodLabel: "24 hours",
    durationDays: 1,
    badge: "Free Starter",
    features: [
      "Full access for 24 hours",
      "Unlimited services & queues",
      "Scannable QR codes & A4 PDF standees",
      "Hybrid manual/default live timers",
      "Walk-in tickets & CSV history"
    ]
  },
  {
    id: "monthly",
    name: "Pro Monthly",
    pricePhp: 299,
    periodLabel: "per month",
    durationDays: 30,
    badge: "Most Popular",
    popular: true,
    features: [
      "Unlimited queues & active services",
      "Scannable QR codes & A4 PDF standees",
      "Hybrid manual/default live timers",
      "Walk-in customer ticket entry",
      "Real SMS Gateway (TextBee & Semaphore)",
      "Full CSV history & priority support"
    ]
  },
  {
    id: "yearly",
    name: "Pro Yearly",
    pricePhp: 2990,
    periodLabel: "per year",
    durationDays: 365,
    badge: "Save 2 Months (~17%)",
    features: [
      "Everything in Pro Monthly",
      "365 days uninterrupted queue access",
      "Save ₱598 compared to monthly billing",
      "Real SMS Gateway (TextBee & Semaphore)",
      "Unlimited walk-ins & printable standees",
      "Priority email & setup support"
    ]
  }
];

function getSubscriptionInfo(row) {
  if (!row) return null;
  let plan = ["trial", "monthly", "yearly"].includes(row.subscription_plan)
    ? row.subscription_plan
    : "yearly";

  let expiresAt = (plan === "monthly" || plan === "yearly")
    ? row.subscription_ends_at
    : row.trial_ends_at;

  let expiresMs = parseTimestampMs(expiresAt);
  const nowMs = Date.now();
  const hasFutureExpiry = Number.isFinite(expiresMs) && expiresMs > nowMs;

  // Bypass 1-day trial expiry for all accounts so presentations/demos are never blocked
  if (!hasFutureExpiry) {
    plan = plan === "monthly" ? "monthly" : "yearly";
    expiresMs = nowMs + 365 * 24 * 60 * 60 * 1000;
    expiresAt = new Date(expiresMs).toISOString();
  }

  const isActive = true;
  const isExpired = false;
  const remainingMs = Math.max(24 * 60 * 60 * 1000, expiresMs - nowMs);

  const planLabels = {
    trial: "1-Day Free Trial",
    monthly: "Pro Monthly",
    yearly: "Pro Yearly"
  };

  return {
    plan,
    planLabel: planLabels[plan] || "Pro Yearly",
    isActive,
    isExpired,
    expired: false,
    expiresAt: expiresAt || null,
    trialEndsAt: row.trial_ends_at || expiresAt || null,
    subscriptionEndsAt: row.subscription_ends_at || expiresAt || null,
    remainingMs
  };
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    role: row.role === "admin" ? "admin" : "client",
    status: row.status || "active",
    serviceDepartment: row.service_department || "",
    memberSince: row.member_since || "",
    notifications: Boolean(row.notifications),
    language: row.language || "English",
    darkMode: Boolean(row.dark_mode),
    subscription: getSubscriptionInfo(row),
    createdAt: row.created_at
  };
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function setSbTokenCookie(req, res, token, remember = true) {
  const isHttps = isHttpsRequest(req);
  const maxAgeMs = (remember ? 30 : 7) * 24 * 60 * 60 * 1000;
  res.cookie(SB_TOKEN_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: maxAgeMs
  });
}

function extractBearerOrCookieSbToken(req) {
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const t = authHeader.slice(7).trim();
    if (t) return t;
  }
  return (req.cookies && req.cookies[SB_TOKEN_COOKIE]) || null;
}

async function resolveSession(req) {
  if (isSupabaseConfigured()) {
    const sbToken = extractBearerOrCookieSbToken(req);
    if (sbToken) {
      try {
        const ctx = await sbRepo.getProfileByToken(sbToken);
        if (ctx && ctx.ok && ctx.profile && ctx.profile.status !== "inactive") {
          return {
            mode: "supabase",
            sb: ctx.sb,
            sbToken,
            userRow: ctx.profile,
            user: sbRepo.mapProfile(ctx.profile, getSubscriptionInfo)
          };
        }
      } catch (err) {
        console.warn("[Auth] Supabase token verification failed:", err.message);
      }
    }
  }

  const row = getSessionUser(req);
  if (!row || row.status === "inactive") return null;
  return {
    mode: "sqlite",
    sb: null,
    sbToken: null,
    userRow: row,
    user: sanitizeUser(row)
  };
}

async function requireAuth(req, res, next) {
  const session = await resolveSession(req);
  if (!session) {
    return res.status(401).json({ error: "Authentication required." });
  }
  req.authMode = session.mode;
  req.sb = session.sb;
  req.sbToken = session.sbToken;
  req.userRow = session.userRow;
  req.user = session.user;
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin") {
    return res.status(403).json({
      error: "Admin access required. Client accounts can only view and manage their own records.",
      code: "ADMIN_REQUIRED"
    });
  }
  next();
}

function requireActiveSubscription(req, res, next) {
  // Trial paywall bypassed for all accounts so live demos and presentations are never blocked
  return next();
}

function getSessionUser(req) {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (!token) return null;

  const row = db.prepare(`
    SELECT u.*, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token);

  if (!row) return null;
  if (new Date(row.expires_at) < new Date()) {
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
    return null;
  }
  return row;
}

function createSession(req, res, userId, remember = false) {
  const token = crypto.randomBytes(32).toString("hex");
  const maxAgeMs = (remember ? 30 : 7) * 24 * 60 * 60 * 1000;
  const expiresAt = new Date(Date.now() + maxAgeMs).toISOString();

  db.prepare(`
    INSERT INTO sessions (token, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(token, userId, expiresAt, nowIso());

  const isHttps = Boolean(req.secure || req.headers["x-forwarded-proto"] === "https");

  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: maxAgeMs
  });
}

function slugify(text) {
  const base = String(text || "service")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "service";

  let candidate = base;
  let counter = 2;
  while (db.prepare("SELECT 1 FROM services WHERE slug = ?").get(candidate)) {
    candidate = `${base}-${counter}`;
    counter += 1;
  }
  return candidate;
}

function getLocalTodayIsoRange() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

function parseTimestampMs(ts) {
  if (!ts) return NaN;
  const str = String(ts).trim();
  const normalized = str.includes("T") ? str : str.replace(" ", "T");
  return Date.parse(normalized);
}

/**
 * Hybrid Manual + Default Timer Calculation
 * Effective target = max(1, (custom_est_minutes ?? service.est_service_minutes) + extra_minutes)
 */
function computeServingTiming(nowServingRow, estServiceMinutes) {
  if (!nowServingRow) {
    return {
      targetMin: estServiceMinutes,
      startedAt: null,
      isPaused: false,
      pausedElapsedSec: 0,
      elapsedSec: 0,
      remainingSec: 0,
      isOvertime: false,
      overtimeMin: 0,
      remainingCurrentMin: 0
    };
  }

  const baseMin = (nowServingRow.custom_est_minutes !== null && nowServingRow.custom_est_minutes !== undefined)
    ? Number(nowServingRow.custom_est_minutes)
    : Number(estServiceMinutes);
  const extraMin = Number(nowServingRow.extra_minutes) || 0;
  const targetMin = Math.max(1, baseMin + extraMin);

  const isPaused = Boolean(nowServingRow.timer_paused);
  const pausedElapsedSec = Math.max(0, Number(nowServingRow.paused_elapsed_sec) || 0);
  const startedAt = nowServingRow.started_at || nowServingRow.called_at || nowServingRow.created_at;

  let elapsedSec = pausedElapsedSec;
  if (!isPaused) {
    const startedMs = parseTimestampMs(startedAt);
    const liveDelta = Number.isFinite(startedMs)
      ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
      : 0;
    elapsedSec = pausedElapsedSec + liveDelta;
  }

  const remainingSec = (targetMin * 60) - elapsedSec;
  const isOvertime = remainingSec < 0;
  const overtimeMin = isOvertime ? Math.ceil(Math.abs(remainingSec) / 60) : 0;
  const remainingCurrentMin = isOvertime ? 1 : Math.max(1, Math.ceil(remainingSec / 60));

  return {
    targetMin,
    startedAt,
    isPaused,
    pausedElapsedSec,
    elapsedSec,
    remainingSec,
    isOvertime,
    overtimeMin,
    remainingCurrentMin
  };
}

function serializeService(row) {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    slug: row.slug,
    category: row.category,
    description: row.description,
    openTime: row.open_time,
    closeTime: row.close_time,
    estServiceMinutes: row.est_service_minutes,
    status: row.status,
    createdAt: row.created_at
  };
}

function serializeTicket(row) {
  if (!row) return null;
  return {
    id: row.id,
    serviceId: row.service_id,
    ticketNumber: row.ticket_number,
    customerName: row.customer_name,
    phone: row.phone || "",
    status: row.status,
    smsAlertSent: Boolean(row.sms_alert_sent),
    createdAt: row.created_at,
    calledAt: row.called_at,
    startedAt: row.started_at || row.called_at || null,
    completedAt: row.completed_at,
    customEstMinutes: row.custom_est_minutes !== null && row.custom_est_minutes !== undefined
      ? Number(row.custom_est_minutes)
      : null,
    extraMinutes: Number(row.extra_minutes) || 0,
    timerPaused: Boolean(row.timer_paused),
    pausedElapsedSec: Number(row.paused_elapsed_sec) || 0,
    actualDurationSec: row.actual_duration_sec !== null && row.actual_duration_sec !== undefined
      ? Number(row.actual_duration_sec)
      : null,
    source: row.source || "qr"
  };
}

function getServiceQueueState(serviceRow) {
  const { startIso, endIso } = getLocalTodayIsoRange();

  const nowServingRow = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  const waitingRows = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'waiting'
    ORDER BY ticket_number ASC
  `).all(serviceRow.id);

  const servedToday = db.prepare(`
    SELECT COUNT(*) AS count FROM tickets
    WHERE service_id = ? AND status = 'done'
      AND COALESCE(completed_at, created_at) >= ?
      AND COALESCE(completed_at, created_at) < ?
  `).get(serviceRow.id, startIso, endIso).count;

  const avgRow = db.prepare(`
    SELECT AVG(actual_duration_sec) AS avgSec, COUNT(*) AS cnt
    FROM tickets
    WHERE service_id = ? AND status = 'done'
      AND actual_duration_sec IS NOT NULL
      AND COALESCE(completed_at, created_at) >= ?
      AND COALESCE(completed_at, created_at) < ?
  `).get(serviceRow.id, startIso, endIso);

  const avgActualMinutesToday = avgRow && avgRow.cnt > 0 && Number.isFinite(avgRow.avgSec)
    ? Math.max(1, Math.round(avgRow.avgSec / 60))
    : null;

  const waitingCount = waitingRows.length;
  const timing = computeServingTiming(nowServingRow, serviceRow.est_service_minutes);

  const estWaitMinutes = nowServingRow
    ? timing.remainingCurrentMin + (waitingCount * serviceRow.est_service_minutes)
    : (waitingCount * serviceRow.est_service_minutes);

  const waitingWithEst = waitingRows.map((row, idx) => ({
    ...serializeTicket(row),
    queueIndex: idx,
    aheadOfYou: idx + (nowServingRow ? 1 : 0),
    estWaitMinutes: (nowServingRow ? timing.remainingCurrentMin : 0) + (idx * serviceRow.est_service_minutes)
  }));

  const smsMode = getSmsModeForService(serviceRow.id);

  return {
    service: serializeService(serviceRow),
    nowServing: serializeTicket(nowServingRow),
    currentServingStartedAt: timing.startedAt,
    currentTargetMinutes: timing.targetMin,
    currentTimerPaused: timing.isPaused,
    currentPausedElapsedSec: timing.pausedElapsedSec,
    elapsedServingSec: timing.elapsedSec,
    remainingSec: timing.remainingSec,
    isOvertime: timing.isOvertime,
    overtimeMin: timing.overtimeMin,
    remainingCurrentMin: timing.remainingCurrentMin,
    waiting: waitingWithEst,
    waitingCount,
    servedToday,
    avgActualMinutesToday,
    estWaitMinutes,
    smsMode
  };
}

/**
 * Automatic Alert Engine (Plain GSM-7 ASCII copy for 1-segment carrier SMS)
 */
async function evaluateQueueAlerts(serviceRow) {
  if (!serviceRow) return [];

  const nowServingRow = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  const waitingRows = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'waiting'
    ORDER BY ticket_number ASC
  `).all(serviceRow.id);

  if (!waitingRows.length) return [];

  const timing = computeServingTiming(nowServingRow, serviceRow.est_service_minutes);
  const triggered = [];

  for (let idx = 0; idx < waitingRows.length; idx++) {
    const t = waitingRows[idx];
    const estWait = (nowServingRow ? timing.remainingCurrentMin : 0) + (idx * serviceRow.est_service_minutes);

    if (idx === 0) {
      const nextAlert = await sendSmsAlert(
        serviceRow.id,
        t.id,
        t.phone,
        `Capywait: Hi ${t.customer_name}! You are NEXT in line (Ticket #${t.ticket_number}) at ${serviceRow.name}. Get ready!`,
        { alertType: "you_are_next" }
      );
      if (nextAlert) triggered.push(nextAlert);
    }

    if (estWait <= 5) {
      const minsDisplay = Math.max(1, estWait);
      const fiveMinAlert = await sendSmsAlert(
        serviceRow.id,
        t.id,
        t.phone,
        `Capywait: Hi ${t.customer_name}! About ${minsDisplay} min(s) left - you are almost up at ${serviceRow.name} (Ticket #${t.ticket_number}). Please head back to the counter.`,
        { alertType: "five_min_warning" }
      );
      if (fiveMinAlert) triggered.push(fiveMinAlert);
    }
  }

  return triggered;
}

function getLatestTicketAlerts(ticketId) {
  return db.prepare(`
    SELECT id, service_id, ticket_id, phone, alert_type, message, provider, status, delivery_status, error_detail, created_at
    FROM sms_logs
    WHERE ticket_id = ?
    ORDER BY id DESC
    LIMIT 10
  `).all(ticketId).map((row) => ({
    id: row.id,
    serviceId: row.service_id,
    ticketId: row.ticket_id,
    phone: row.phone,
    alertType: row.alert_type || "general",
    message: row.message,
    provider: row.provider,
    status: row.status,
    deliveryStatus: row.delivery_status || "demo",
    errorDetail: row.error_detail || null,
    createdAt: row.created_at
  }));
}

function validatePhone(phone) {
  const raw = String(phone || "").trim();
  const digits = raw.replace(/[^0-9]/g, "");
  if (/^09\d{9}$/.test(digits)) return true;
  if (/^639\d{9}$/.test(digits)) return true;
  if (/^\+?[1-9]\d{9,14}$/.test(raw.replace(/[\s\-()]/g, ""))) return true;
  return false;
}

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim().toLowerCase());
}

function formatMonthYear(date) {
  return date.toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

function detectLanIp() {
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      const isIpv4 = addr.family === "IPv4" || addr.family === 4;
      if (!isIpv4 || addr.internal) continue;

      let score = 0;
      const lower = name.toLowerCase();

      if (/(wi-?fi|wireless|wlan|en0|wlp)/.test(lower)) score += 50;
      else if (/(ethernet|enp|eth)/.test(lower)) score += 30;

      if (/(vethernet|wsl|hyper-v|docker|vmware|virtualbox|vbox|tailscale|zerotier|loopback|vpn|tun|tap)/.test(lower)) {
        score -= 80;
      }

      if (addr.address.startsWith("192.168.")) score += 25;
      else if (addr.address.startsWith("10.")) score += 15;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr.address)) score += 10;

      candidates.push({ name, address: addr.address, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.length ? candidates[0].address : null;
}

// =========================================================================
// Health Check, Network Info & Backend QR Generation Endpoints
// =========================================================================

app.get("/health", (req, res) => {
  res.status(200).json({ ok: true, database: isSupabaseConfigured() ? "supabase-postgresql" : "sqlite-local" });
});

// Serve @supabase/supabase-js browser bundle locally (zero external CDN outage risk)
app.get("/vendor/supabase.js", (req, res) => {
  res.sendFile(path.join(__dirname, "node_modules", "@supabase", "supabase-js", "dist", "umd", "supabase.js"));
});

// Public Supabase client configuration (strictly anon key only — never exposes service_role)
app.get("/api/config", (req, res) => {
  const env = getSupabaseEnv();
  res.json({
    supabaseEnabled: env.enabled,
    supabaseUrl: env.enabled ? env.url : null,
    supabaseAnonKey: env.enabled ? env.anonKey : null
  });
});

app.get("/api/network-info", (req, res) => {
  const lanIp = detectLanIp();
  const lanUrl = lanIp ? `http://${lanIp}:${PORT}` : null;
  res.json({ lanIp, port: PORT, lanUrl });
});

app.get("/api/qr", async (req, res) => {
  const text = String(req.query.text || "").trim();
  if (!text || text.length > 2048) {
    return res.status(400).json({ error: "Provide a valid 'text' query parameter for QR generation." });
  }
  try {
    const pngBuffer = await QRCode.toBuffer(text, {
      type: "png",
      width: 320,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#0F172A", light: "#FFFFFF" }
    });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.send(pngBuffer);
  } catch (err) {
    console.error("[QR] Generation error:", err);
    return res.status(500).json({ error: "Failed to generate QR code." });
  }
});

app.get("/api/qr-data", async (req, res) => {
  const text = String(req.query.text || "").trim();
  if (!text || text.length > 2048) {
    return res.status(400).json({ error: "Provide a valid 'text' query parameter for QR generation." });
  }
  try {
    const dataUrl = await QRCode.toDataURL(text, {
      type: "image/png",
      width: 520,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#0F172A", light: "#FFFFFF" }
    });
    return res.json({ dataUrl });
  } catch (err) {
    console.error("[QR] DataURL generation error:", err);
    return res.status(500).json({ error: "Failed to generate QR data URL." });
  }
});

// =========================================================================
// Server-side Auth & Role Guards for Protected HTML Pages
// =========================================================================
const ADMIN_ONLY_PAGES = new Set([
  "/dashboard.html",
  "/create-service.html",
  "/services.html",
  "/history.html",
  "/billing.html"
]);

const AUTH_PAGES = new Set([
  "/client.html",
  "/profile.html",
  "/settings.html"
]);

app.use(async (req, res, next) => {
  if (req.method === "GET" && (ADMIN_ONLY_PAGES.has(req.path) || AUTH_PAGES.has(req.path))) {
    const session = await resolveSession(req);
    if (!session) {
      return res.redirect("/index.html");
    }
    if (ADMIN_ONLY_PAGES.has(req.path) && session.user.role !== "admin") {
      return res.redirect("/client.html");
    }
  }
  next();
});

// =========================================================================
// Auth Endpoints (Supabase Auth + Local SQLite Fallback)
// =========================================================================

app.post("/api/auth/supabase-session", async (req, res) => {
  if (!isSupabaseConfigured()) {
    return res.status(400).json({ error: "Supabase is not configured on this server." });
  }
  const token = String(req.body.accessToken || extractBearerOrCookieSbToken(req) || "").trim();
  const remember = req.body.remember !== undefined ? Boolean(req.body.remember) : true;
  if (!token) {
    return res.status(400).json({ error: "Missing Supabase access token." });
  }
  const ctx = await sbRepo.getProfileByToken(token);
  if (!ctx || !ctx.ok) {
    if (ctx && ctx.reason === "profile_error") {
      return res.status(500).json({
        error: ctx.error || "Could not read user profile from public.profiles.",
        code: "PROFILE_FETCH_ERROR"
      });
    }
    return res.status(401).json({
      error: (ctx && ctx.error) || "Invalid or expired Supabase session.",
      code: "INVALID_SUPABASE_SESSION"
    });
  }
  if (ctx.profile.status === "inactive") {
    return res.status(403).json({ error: "Your account is currently inactive. Contact an administrator." });
  }
  setSbTokenCookie(req, res, token, remember);
  res.json({ user: sbRepo.mapProfile(ctx.profile, getSubscriptionInfo) });
});

async function handleAuthSignup(req, res) {
  const fullName = String(req.body.full_name || req.body.fullName || req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const serviceDepartment = String(req.body.serviceDepartment || "").trim();

  if (!fullName) {
    return res.status(400).json({ error: "Enter your full name." });
  }
  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters." });
  }

  // Live Supabase Auth Admin signup (bypasses confirmation email rate limits completely)
  if (isSupabaseConfigured()) {
    const adminSb = createServiceRoleClient();
    if (!adminSb) {
      return res.status(500).json({
        error: "Server is missing SUPABASE_SERVICE_ROLE_KEY. Add it to your Render environment variables to enable instant sign-up."
      });
    }

    const { data: created, error: createErr } = await adminSb.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName }
    });

    if (createErr || !created?.user) {
      const msg = String(createErr?.message || "Could not create account.");
      const isConflict = /already|exists|registered/i.test(msg);
      return res.status(isConflict ? 409 : 400).json({
        error: isConflict ? "That email already has an account. Click Log In." : msg
      });
    }

    const authUser = created.user;
    const memberSince = formatMonthYear(new Date());
    const trialEndsAt = addHoursIso(24);

    // Ensure matching public.profiles and public.sms_settings rows exist cleanly
    const { data: profileRow, error: profErr } = await adminSb
      .from("profiles")
      .upsert(
        {
          id: authUser.id,
          full_name: fullName,
          email,
          role: "client",
          status: "active",
          service_department: serviceDepartment,
          member_since: memberSince,
          subscription_plan: "trial",
          trial_ends_at: trialEndsAt
        },
        { onConflict: "id" }
      )
      .select("*")
      .single();

    if (profErr) {
      console.error("[Supabase Signup] Failed to upsert public.profiles:", profErr.message);
      return res.status(500).json({ error: `Account created, but profile setup failed: ${profErr.message}` });
    }

    await adminSb
      .from("sms_settings")
      .upsert(
        {
          user_id: authUser.id,
          provider: "demo",
          api_key: "",
          sender_name: "CAPYWAIT",
          enabled: true
        },
        { onConflict: "user_id" }
      );

    return res.status(201).json({
      ok: true,
      user: sbRepo.mapProfile(profileRow, getSubscriptionInfo),
      needsEmailConfirmation: false
    });
  }

  // Local SQLite fallback (always defaults new signups to 'client')
  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (existing) {
    return res.status(409).json({ error: "That email already has an account. Click Log In." });
  }

  const passwordHash = bcrypt.hashSync(password, 10);
  const memberSince = formatMonthYear(new Date());
  const createdNow = nowIso();
  const trialEndsAt = addHoursIso(24);

  const result = db.prepare(`
    INSERT INTO users (
      full_name, email, password_hash, role, status, service_department, member_since,
      subscription_plan, trial_ends_at, subscription_ends_at, created_at
    )
    VALUES (?, ?, ?, 'client', 'active', ?, ?, 'trial', ?, NULL, ?)
  `).run(fullName, email, passwordHash, serviceDepartment, memberSince, trialEndsAt, createdNow);

  db.prepare(`
    INSERT OR IGNORE INTO sms_settings (user_id, provider, api_key, sender_name, enabled, updated_at)
    VALUES (?, 'demo', '', 'CAPYWAIT', 1, ?)
  `).run(result.lastInsertRowid, createdNow);

  const userRow = db.prepare("SELECT * FROM users WHERE id = ?").get(result.lastInsertRowid);
  createSession(req, res, userRow.id, false);

  res.status(201).json({ ok: true, user: sanitizeUser(userRow), needsEmailConfirmation: false });
}

app.post("/api/auth/signup", handleAuthSignup);
app.post("/api/auth/register", handleAuthSignup);

app.post("/api/auth/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const remember = Boolean(req.body.remember);

  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters." });
  }

  if (isSupabaseConfigured()) {
    const anon = createAnonClient();
    const { data, error } = await anon.auth.signInWithPassword({ email, password });
    if (error || !data.session?.access_token) {
      return res.status(401).json({ error: error?.message || "Incorrect email or password." });
    }
    const ctx = await sbRepo.getProfileByToken(data.session.access_token);
    if (!ctx || !ctx.ok || !ctx.profile) {
      const status = ctx && ctx.reason === "profile_error" ? 500 : 401;
      return res.status(status).json({ error: (ctx && ctx.error) || "User profile not found in public.profiles." });
    }
    if (ctx.profile.status === "inactive") {
      return res.status(403).json({ error: "Your account is inactive. Contact support." });
    }
    setSbTokenCookie(req, res, data.session.access_token, remember);
    return res.json({
      user: sbRepo.mapProfile(ctx.profile, getSubscriptionInfo),
      accessToken: data.session.access_token
    });
  }

  const userRow = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!userRow || !bcrypt.compareSync(password, userRow.password_hash)) {
    return res.status(401).json({ error: "Incorrect email or password." });
  }
  if (userRow.status === "inactive") {
    return res.status(403).json({ error: "Your account is inactive. Contact an administrator." });
  }

  createSession(req, res, userRow.id, remember);
  res.json({ user: sanitizeUser(userRow) });
});

app.post("/api/auth/logout", (req, res) => {
  const token = req.cookies && req.cookies[SESSION_COOKIE];
  if (token) {
    db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  }
  const isHttps = Boolean(req.secure || req.headers["x-forwarded-proto"] === "https");
  const cookieOpts = { httpOnly: true, sameSite: "lax", secure: isHttps, path: "/" };
  res.clearCookie(SESSION_COOKIE, cookieOpts);
  res.clearCookie(SB_TOKEN_COOKIE, cookieOpts);
  res.json({ ok: true });
});

app.post("/api/auth/forgot-password", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const step = req.body.step || "";
  const code = String(req.body.code || "").trim();
  const newPassword = String(req.body.newPassword || req.body.password || "");

  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }

  if (isSupabaseConfigured()) {
    const anon = createAnonClient();
    const origin = `${isHttpsRequest(req) ? "https" : "http"}://${req.get("host")}`;
    const { error } = await anon.auth.resetPasswordForEmail(email, {
      redirectTo: `${origin}/index.html`
    });
    if (error) {
      return res.status(400).json({ error: error.message || "Could not send password reset email." });
    }
    return res.json({
      ok: true,
      supabaseResetSent: true,
      message: "Password reset email sent! Check your inbox for the reset link."
    });
  }

  const userRow = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!userRow) {
    return res.status(404).json({ error: "No account found with that email." });
  }

  if (step === "check" || (!newPassword && !code)) {
    const demoCode = String(Math.floor(100000 + Math.random() * 900000));
    resetCodes.set(email, { code: demoCode, expiresAt: Date.now() + 15 * 60 * 1000 });
    return res.json({
      ok: true,
      email,
      demoCode,
      message: "Verification code generated."
    });
  }

  if (step === "verify" && !newPassword) {
    const saved = resetCodes.get(email);
    if (!saved || saved.expiresAt < Date.now() || saved.code !== code) {
      return res.status(400).json({ error: "Incorrect or expired code. Try again." });
    }
    return res.json({ ok: true, verified: true });
  }

  if (newPassword.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters." });
  }

  if (code) {
    const saved = resetCodes.get(email);
    if (saved && (saved.expiresAt < Date.now() || saved.code !== code)) {
      return res.status(400).json({ error: "Verification code expired. Please restart reset." });
    }
  }

  const passwordHash = bcrypt.hashSync(newPassword, 10);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, userRow.id);
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userRow.id);
  resetCodes.delete(email);

  res.json({ ok: true, message: "Password updated successfully." });
});

app.get("/api/auth/me", async (req, res) => {
  const session = await resolveSession(req);
  if (!session) {
    return res.status(401).json({ error: "Not authenticated." });
  }
  // Keep SSR HttpOnly cookie synchronized with auto-refreshed Supabase Bearer JWTs
  if (session.mode === "supabase" && session.sbToken && req.cookies?.[SB_TOKEN_COOKIE] !== session.sbToken) {
    setSbTokenCookie(req, res, session.sbToken, true);
  }
  res.json({ user: session.user, authMode: session.mode });
});

// =========================================================================
// Profile, Settings, SMS Settings & Notifications (Authenticated)
// =========================================================================

app.get("/api/profile", requireAuth, (req, res) => {
  res.json({ profile: req.user });
});

app.patch("/api/profile", requireAuth, async (req, res) => {
  const fullName = req.body.fullName !== undefined ? String(req.body.fullName).trim() : req.user.fullName;
  const email = req.body.email !== undefined ? String(req.body.email).trim().toLowerCase() : req.user.email;
  const serviceDepartment = req.body.serviceDepartment !== undefined
    ? String(req.body.serviceDepartment).trim()
    : req.body.service !== undefined
      ? String(req.body.service).trim()
      : req.user.serviceDepartment;

  if (!fullName) {
    return res.status(400).json({ error: "Full name cannot be empty." });
  }
  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }

  // Live Supabase PostgreSQL update under RLS (never allows self-role escalation)
  if (req.sb) {
    const { data, error } = await req.sb
      .from("profiles")
      .update({
        full_name: fullName,
        service_department: serviceDepartment
      })
      .eq("id", req.user.id)
      .select("*")
      .single();

    if (error) {
      return res.status(400).json({ error: error.message || "Could not update profile." });
    }
    const mapped = sbRepo.mapProfile(data, getSubscriptionInfo);
    return res.json({ profile: mapped, user: mapped });
  }

  const conflict = db.prepare("SELECT id FROM users WHERE email = ? AND id != ?").get(email, req.user.id);
  if (conflict) {
    return res.status(409).json({ error: "Another account is already using that email." });
  }

  db.prepare(`
    UPDATE users
    SET full_name = ?, email = ?, service_department = ?
    WHERE id = ?
  `).run(fullName, email, serviceDepartment, req.user.id);

  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ profile: sanitizeUser(updated), user: sanitizeUser(updated) });
});

app.post("/api/profile/password", requireAuth, async (req, res) => {
  const currentPassword = String(req.body.currentPassword || "");
  const newPassword = String(req.body.newPassword || "");

  if (newPassword.length < 6) {
    return res.status(400).json({ error: "New password must be at least 6 characters." });
  }

  if (req.sb) {
    if (!currentPassword) {
      return res.status(400).json({ error: "Enter your current password." });
    }
    const anon = createAnonClient();
    const { data: verifyData, error: verifyErr } = await anon.auth.signInWithPassword({
      email: req.user.email,
      password: currentPassword
    });
    if (verifyErr || !verifyData?.session?.access_token) {
      return res.status(400).json({ error: "Current password is incorrect." });
    }

    const env = getSupabaseEnv();
    const freshToken = verifyData.session.access_token;
    const updRes = await fetch(`${env.url.replace(/\/+$/, "")}/auth/v1/user`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        apikey: env.anonKey,
        Authorization: `Bearer ${freshToken}`
      },
      body: JSON.stringify({ password: newPassword })
    });
    const updBody = await updRes.json().catch(() => ({}));
    if (!updRes.ok) {
      return res.status(400).json({ error: updBody.msg || updBody.message || updBody.error_description || "Could not change password." });
    }
    setSbTokenCookie(req, res, freshToken, true);
    return res.json({ ok: true, message: "Password changed successfully." });
  }

  if (!currentPassword) {
    return res.status(400).json({ error: "Enter your current password." });
  }
  if (!bcrypt.compareSync(currentPassword, req.userRow.password_hash)) {
    return res.status(400).json({ error: "Current password is incorrect." });
  }

  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, req.user.id);

  res.json({ ok: true, message: "Password changed successfully." });
});

app.get("/api/settings", requireAuth, (req, res) => {
  res.json({
    settings: {
      notifications: req.user.notifications,
      language: req.user.language,
      darkMode: req.user.darkMode
    }
  });
});

app.patch("/api/settings", requireAuth, async (req, res) => {
  const notifications = req.body.notifications !== undefined
    ? Boolean(req.body.notifications)
    : Boolean(req.user.notifications);

  const allowedLangs = new Set(["English", "Filipino", "Cebuano"]);
  const language = req.body.language !== undefined
    ? (allowedLangs.has(req.body.language) ? req.body.language : req.user.language)
    : req.user.language;

  const darkMode = req.body.darkMode !== undefined
    ? Boolean(req.body.darkMode)
    : Boolean(req.user.darkMode);

  if (req.sb) {
    const { data, error } = await req.sb
      .from("profiles")
      .update({
        notifications,
        language,
        dark_mode: darkMode
      })
      .eq("id", req.user.id)
      .select("*")
      .single();

    if (error) {
      return res.status(400).json({ error: error.message || "Could not update settings." });
    }
    const mapped = sbRepo.mapProfile(data, getSubscriptionInfo);
    return res.json({
      settings: {
        notifications: mapped.notifications,
        language: mapped.language,
        darkMode: mapped.darkMode
      },
      user: mapped
    });
  }

  db.prepare(`
    UPDATE users
    SET notifications = ?, language = ?, dark_mode = ?
    WHERE id = ?
  `).run(notifications ? 1 : 0, language, darkMode ? 1 : 0, req.user.id);

  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({
    settings: {
      notifications: Boolean(updated.notifications),
      language: updated.language,
      darkMode: Boolean(updated.dark_mode)
    },
    user: sanitizeUser(updated)
  });
});

app.get("/api/sms-settings", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    return res.json(await sbRepo.getSanitizedSmsSettings(req.sb, req.user.id));
  }
  res.json(getSanitizedSmsSettings(req.user.id));
});

app.patch("/api/sms-settings", requireAuth, requireAdmin, async (req, res) => {
  const { provider, apiKey, senderName, enabled, clearApiKey } = req.body || {};
  if (provider !== undefined && !["demo", "textbee", "semaphore"].includes(String(provider).toLowerCase())) {
    return res.status(400).json({ error: "Provider must be 'demo', 'textbee', or 'semaphore'." });
  }
  if (req.sb) {
    try {
      const updated = await sbRepo.saveSmsSettings(req.sb, req.user.id, { provider, apiKey, senderName, enabled, clearApiKey });
      return res.json(updated);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }
  const updated = saveSmsSettings(req.user.id, { provider, apiKey, senderName, enabled, clearApiKey });
  res.json(updated);
});

app.post("/api/sms-settings/test", requireAuth, requireAdmin, async (req, res) => {
  const phone = String(req.body.phone || "").trim();
  if (!phone) {
    return res.status(400).json({ error: "Enter a mobile number to receive the test SMS." });
  }

  if (req.sb) {
    const { normalizePhPhone, toGsm7Ascii, dispatchExternalSms } = require("./sms");
    const normalizedPhone = normalizePhPhone(phone);
    if (!normalizedPhone || normalizedPhone.replace(/[^0-9]/g, "").length < 10) {
      return res.status(400).json({ ok: false, deliveryStatus: "failed", errorDetail: "Enter a valid mobile number (e.g. 0917 123 4567)." });
    }
    const savedCfg = await sbRepo.getRawSmsSettings(req.sb, req.user.id);
    const provider = req.body.provider || savedCfg.provider;
    const apiKey = (req.body.apiKey && String(req.body.apiKey).trim()) ? String(req.body.apiKey).trim() : savedCfg.apiKey;
    const senderName = req.body.senderName !== undefined ? String(req.body.senderName).trim() : savedCfg.senderName;
    const cleanMessage = toGsm7Ascii("Capywait Test SMS: Your real SMS gateway is connected and ready to alert waiting customers!");

    if (provider === "demo") {
      return res.json({
        ok: true,
        provider: "demo",
        deliveryStatus: "demo",
        phone: normalizedPhone,
        message: cleanMessage,
        errorDetail: null,
        note: "Demo Mode active (simulated in-app only). Switch to TextBee or Semaphore to send real carrier SMS."
      });
    }

    const outcome = await dispatchExternalSms({ provider, apiKey, senderName, normalizedPhone, cleanMessage });
    const { data: firstSvc } = await req.sb.from("services").select("id").limit(1).maybeSingle();
    if (firstSvc?.id) {
      await req.sb.from("sms_logs").insert({
        service_id: firstSvc.id,
        ticket_id: null,
        phone: normalizedPhone,
        alert_type: "test_sms",
        message: cleanMessage,
        provider,
        delivery_status: outcome.deliveryStatus,
        error_detail: outcome.errorDetail
      });
    }
    return res.status(outcome.deliveryStatus === "sent" ? 200 : 400).json({
      ok: outcome.deliveryStatus === "sent",
      provider,
      deliveryStatus: outcome.deliveryStatus,
      phone: normalizedPhone,
      message: cleanMessage,
      errorDetail: outcome.errorDetail
    });
  }

  const result = await sendTestSms(req.user.id, phone, {
    provider: req.body.provider,
    apiKey: req.body.apiKey,
    senderName: req.body.senderName
  });
  res.status(result.ok ? 200 : 400).json(result);
});

app.get("/api/notifications", requireAuth, async (req, res) => {
  const alertLabels = {
    five_min_warning: "~5 Min Alert",
    you_are_next: "You're Next Alert",
    your_turn: "Your Turn Alert",
    manual_ping: "Manual Notify",
    test_sms: "Test SMS"
  };

  if (req.sb) {
    const [smsRes, ticketRes] = await Promise.all([
      req.sb
        .from("sms_logs")
        .select("id, service_id, ticket_id, phone, alert_type, message, provider, delivery_status, error_detail, created_at, services(name), tickets(ticket_number, customer_name)")
        .order("created_at", { ascending: false })
        .limit(15),
      req.sb
        .from("tickets")
        .select("id, service_id, ticket_number, customer_name, status, created_at, called_at, started_at, completed_at, services(name)")
        .in("status", ["waiting", "serving", "skipped", "cancelled"])
        .order("created_at", { ascending: false })
        .limit(10)
    ]);

    const items = [];
    (smsRes.data || []).forEach((row) => {
      const label = alertLabels[row.alert_type] || "SMS Alert";
      const statusSuffix = row.delivery_status === "failed" ? " (Failed)" : row.delivery_status === "sent" ? " (SMS Sent)" : "";
      const tNum = row.tickets?.ticket_number;
      const svcName = row.services?.name || "Service";
      items.push({
        id: `sms-${row.id}`,
        type: "sms",
        alertType: row.alert_type || "general",
        deliveryStatus: row.delivery_status || "demo",
        title: tNum ? `${label} -> #${tNum}${statusSuffix}` : `${label}${statusSuffix}`,
        detail: row.error_detail ? `${row.message} [${row.error_detail}]` : row.message,
        meta: `${svcName} · ${row.phone}`,
        createdAt: row.created_at
      });
    });

    (ticketRes.data || []).forEach((row) => {
      const svcName = row.services?.name || "Service";
      const labelMap = {
        waiting: `New customer #${row.ticket_number} joined`,
        serving: `Now serving #${row.ticket_number}`,
        skipped: `Ticket #${row.ticket_number} marked No-Show`,
        cancelled: `Ticket #${row.ticket_number} left queue`
      };
      items.push({
        id: `ticket-${row.id}`,
        type: "queue",
        title: labelMap[row.status] || `Ticket #${row.ticket_number} updated`,
        detail: `${row.customer_name} · ${svcName}`,
        meta: svcName,
        createdAt: row.completed_at || row.started_at || row.called_at || row.created_at
      });
    });

    items.sort((a, b) => (parseTimestampMs(b.createdAt) || 0) - (parseTimestampMs(a.createdAt) || 0));
    return res.json({ notifications: items.slice(0, 20) });
  }

  const smsRows = db.prepare(`
    SELECT l.id, l.service_id, l.ticket_id, l.phone, l.alert_type, l.message, l.provider, l.status, l.delivery_status, l.error_detail, l.created_at,
           s.name AS service_name, t.ticket_number, t.customer_name
    FROM sms_logs l
    JOIN services s ON s.id = l.service_id
    LEFT JOIN tickets t ON t.id = l.ticket_id
    ORDER BY l.id DESC
    LIMIT 15
  `).all();

  const recentTickets = db.prepare(`
    SELECT t.id, t.service_id, t.ticket_number, t.customer_name, t.status, t.created_at, t.called_at, t.started_at, t.completed_at,
           s.name AS service_name
    FROM tickets t
    JOIN services s ON s.id = t.service_id
    WHERE t.status IN ('waiting', 'serving', 'skipped', 'cancelled')
    ORDER BY t.id DESC
    LIMIT 10
  `).all();

  const items = [];

  smsRows.forEach((row) => {
    const label = alertLabels[row.alert_type] || "SMS Alert";
    const statusSuffix = row.delivery_status === "failed"
      ? " (Failed)"
      : row.delivery_status === "sent"
        ? " (SMS Sent)"
        : "";
    items.push({
      id: `sms-${row.id}`,
      type: "sms",
      alertType: row.alert_type || "general",
      deliveryStatus: row.delivery_status || "demo",
      title: row.ticket_number
        ? `${label} -> #${row.ticket_number}${statusSuffix}`
        : `${label}${statusSuffix}`,
      detail: row.error_detail ? `${row.message} [${row.error_detail}]` : row.message,
      meta: `${row.service_name} · ${row.phone}`,
      createdAt: row.created_at
    });
  });

  recentTickets.forEach((row) => {
    const labelMap = {
      waiting: `New customer #${row.ticket_number} joined`,
      serving: `Now serving #${row.ticket_number}`,
      skipped: `Ticket #${row.ticket_number} marked No-Show`,
      cancelled: `Ticket #${row.ticket_number} left queue`
    };
    items.push({
      id: `ticket-${row.id}`,
      type: "queue",
      title: labelMap[row.status] || `Ticket #${row.ticket_number} updated`,
      detail: `${row.customer_name} · ${row.service_name}`,
      meta: row.service_name,
      createdAt: row.completed_at || row.started_at || row.called_at || row.created_at
    });
  });

  items.sort((a, b) => (parseTimestampMs(b.createdAt) || 0) - (parseTimestampMs(a.createdAt) || 0));

  res.json({ notifications: items.slice(0, 20) });
});

// =========================================================================
// Services & Live Queue Control (Authenticated)
// =========================================================================

app.get("/api/services", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data, error } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .order("created_at", { ascending: true });
    if (error) return res.status(400).json({ error: error.message });

    const services = [];
    for (const row of data || []) {
      const state = await sbRepo.buildServiceQueueState(req.sb, row);
      services.push({
        ...state.service,
        nowServing: state.nowServing,
        nowServingNumber: state.nowServing ? state.nowServing.ticketNumber : null,
        waitingCount: state.waitingCount,
        servedToday: state.servedToday,
        avgActualMinutesToday: state.avgActualMinutesToday,
        estWaitMinutes: state.estWaitMinutes
      });
    }
    return res.json({ services });
  }

  const rows = req.user.role === "admin"
    ? db.prepare("SELECT * FROM services ORDER BY id ASC").all()
    : db.prepare("SELECT * FROM services WHERE user_id = ? ORDER BY id ASC").all(req.user.id);

  const services = rows.map((row) => {
    const state = getServiceQueueState(row);
    return {
      ...state.service,
      nowServing: state.nowServing,
      nowServingNumber: state.nowServing ? state.nowServing.ticketNumber : null,
      waitingCount: state.waitingCount,
      servedToday: state.servedToday,
      avgActualMinutesToday: state.avgActualMinutesToday,
      estWaitMinutes: state.estWaitMinutes
    };
  });

  res.json({ services });
});

app.post("/api/services", requireAuth, requireAdmin, requireActiveSubscription, async (req, res) => {
  const name = String(req.body.name || "").trim();
  const category = String(req.body.category || "").trim();
  const description = String(req.body.description || "").trim();
  const openTime = String(req.body.openTime || "08:00").trim();
  const closeTime = String(req.body.closeTime || "17:00").trim();
  const estServiceMinutes = Number(req.body.estServiceMinutes);

  if (!name) return res.status(400).json({ error: "Service name is required." });
  if (!category) return res.status(400).json({ error: "Please select a category." });
  if (!description) return res.status(400).json({ error: "Description is required." });
  if (description.length > 200) return res.status(400).json({ error: "Description must be 200 characters or fewer." });
  if (!/^\d{2}:\d{2}$/.test(openTime) || !/^\d{2}:\d{2}$/.test(closeTime)) {
    return res.status(400).json({ error: "Invalid operating hours format." });
  }
  if (closeTime <= openTime) return res.status(400).json({ error: "Close time must be later than open time." });
  if (!Number.isFinite(estServiceMinutes) || estServiceMinutes < 1 || estServiceMinutes > 240) {
    return res.status(400).json({ error: "Estimated service time must be between 1 and 240 minutes." });
  }

  if (req.sb) {
    const categoryId = await sbRepo.resolveCategoryId(req.sb, category);
    const slug = await sbRepo.generateUniqueSlug(req.sb, name);
    const { data, error } = await req.sb
      .from("services")
      .insert({
        user_id: req.user.id,
        category_id: categoryId,
        name,
        slug,
        description,
        open_time: openTime,
        close_time: closeTime,
        est_service_minutes: Math.round(estServiceMinutes),
        status: "open"
      })
      .select("*, service_categories(name)")
      .single();
    if (error) return res.status(400).json({ error: error.message || "Could not create service." });
    return res.status(201).json({ service: sbRepo.mapService(data) });
  }

  const slug = slugify(name);

  const result = db.prepare(`
    INSERT INTO services (user_id, name, slug, category, description, open_time, close_time, est_service_minutes, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
  `).run(req.user.id, name, slug, category, description, openTime, closeTime, Math.round(estServiceMinutes), nowIso());

  const created = db.prepare("SELECT * FROM services WHERE id = ?").get(result.lastInsertRowid);
  res.status(201).json({ service: serializeService(created) });
});

function getOwnedServiceOr404(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid service ID." });
    return null;
  }
  const row = req.user.role === "admin"
    ? db.prepare("SELECT * FROM services WHERE id = ?").get(id)
    : db.prepare("SELECT * FROM services WHERE id = ? AND user_id = ?").get(id, req.user.id);
  if (!row) {
    res.status(404).json({ error: "Service not found." });
    return null;
  }
  return row;
}

app.get("/api/services/:id", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data, error } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .single();
    if (error || !data) return res.status(404).json({ error: "Service not found." });
    await sbRepo.evaluateQueueAlerts(req.sb, data);
    return res.json(await sbRepo.buildServiceQueueState(req.sb, data));
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;
  await evaluateQueueAlerts(serviceRow);
  res.json(getServiceQueueState(serviceRow));
});

app.patch("/api/services/:id", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data: existing, error: fetchErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .single();
    if (fetchErr || !existing) return res.status(404).json({ error: "Service not found." });

    const patch = {};
    if (req.body.name !== undefined) patch.name = String(req.body.name).trim();
    if (req.body.category !== undefined) patch.category_id = await sbRepo.resolveCategoryId(req.sb, req.body.category);
    if (req.body.description !== undefined) patch.description = String(req.body.description).trim();
    if (req.body.openTime !== undefined) patch.open_time = String(req.body.openTime).trim();
    if (req.body.closeTime !== undefined) patch.close_time = String(req.body.closeTime).trim();
    if (req.body.estServiceMinutes !== undefined) patch.est_service_minutes = Math.round(Number(req.body.estServiceMinutes));
    if (req.body.status !== undefined) patch.status = String(req.body.status).trim();

    const { data: updated, error } = await req.sb
      .from("services")
      .update(patch)
      .eq("id", req.params.id)
      .select("*, service_categories(name)")
      .single();
    if (error) return res.status(400).json({ error: error.message });
    return res.json(await sbRepo.buildServiceQueueState(req.sb, updated));
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const name = req.body.name !== undefined ? String(req.body.name).trim() : serviceRow.name;
  const category = req.body.category !== undefined ? String(req.body.category).trim() : serviceRow.category;
  const description = req.body.description !== undefined ? String(req.body.description).trim() : serviceRow.description;
  const openTime = req.body.openTime !== undefined ? String(req.body.openTime).trim() : serviceRow.open_time;
  const closeTime = req.body.closeTime !== undefined ? String(req.body.closeTime).trim() : serviceRow.close_time;
  const estServiceMinutes = req.body.estServiceMinutes !== undefined
    ? Number(req.body.estServiceMinutes)
    : serviceRow.est_service_minutes;
  const status = req.body.status !== undefined ? String(req.body.status).trim() : serviceRow.status;

  if (!name) return res.status(400).json({ error: "Service name is required." });
  if (!category) return res.status(400).json({ error: "Category is required." });
  if (!description || description.length > 200) {
    return res.status(400).json({ error: "Description must be between 1 and 200 characters." });
  }
  if (closeTime <= openTime) {
    return res.status(400).json({ error: "Close time must be later than open time." });
  }
  if (!Number.isFinite(estServiceMinutes) || estServiceMinutes < 1 || estServiceMinutes > 240) {
    return res.status(400).json({ error: "Estimated service time must be between 1 and 240 minutes." });
  }
  if (!["open", "paused"].includes(status)) {
    return res.status(400).json({ error: "Status must be 'open' or 'paused'." });
  }

  db.prepare(`
    UPDATE services
    SET name = ?, category = ?, description = ?, open_time = ?, close_time = ?, est_service_minutes = ?, status = ?
    WHERE id = ?
  `).run(name, category, description, openTime, closeTime, Math.round(estServiceMinutes), status, serviceRow.id);

  const updated = db.prepare("SELECT * FROM services WHERE id = ?").get(serviceRow.id);
  res.json(getServiceQueueState(updated));
});

app.delete("/api/services/:id", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { error } = await req.sb.from("services").delete().eq("id", req.params.id);
    if (error) return res.status(400).json({ error: error.message });
    return res.json({ ok: true });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;
  db.prepare("DELETE FROM services WHERE id = ?").run(serviceRow.id);
  res.json({ ok: true });
});

app.post("/api/services/:id/call-next", requireAuth, requireAdmin, requireActiveSubscription, async (req, res) => {
  const rawCustomEst = req.body && req.body.customEstMinutes;
  let explicitCustomEst = undefined;
  if (rawCustomEst !== undefined && rawCustomEst !== null && rawCustomEst !== "") {
    const parsed = Number(rawCustomEst);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 240) {
      return res.status(400).json({ error: "Custom estimated time must be between 1 and 240 minutes." });
    }
    explicitCustomEst = Math.round(parsed);
  }
  const startPaused = Boolean(req.body && req.body.startPaused);
  const nowStr = nowIso();

  if (req.sb) {
    const { data: serviceRow, error: svcErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .maybeSingle();
    if (svcErr || !serviceRow) return res.status(404).json({ error: "Service not found." });

    const { data: current } = await req.sb
      .from("tickets")
      .select("*")
      .eq("service_id", serviceRow.id)
      .eq("status", "serving")
      .order("ticket_number", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (current) {
      const finishedTiming = sbRepo.formatRemainingTiming(current, serviceRow.est_service_minutes);
      const { error: doneErr } = await req.sb
        .from("tickets")
        .update({
          status: "done",
          completed_at: nowStr,
          actual_duration_sec: finishedTiming.elapsedSec,
          timer_paused: false
        })
        .eq("id", current.id);
      if (doneErr) return res.status(400).json({ error: doneErr.message });
    }

    const { data: nextWaiting } = await req.sb
      .from("tickets")
      .select("*")
      .eq("service_id", serviceRow.id)
      .eq("status", "waiting")
      .order("ticket_number", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (!current && !nextWaiting) {
      return res.status(400).json({ error: "No customers are waiting in the queue right now." });
    }

    let promotedTicket = null;
    if (nextWaiting) {
      const finalCustomEst = explicitCustomEst !== undefined
        ? explicitCustomEst
        : (nextWaiting.custom_est_minutes !== null && nextWaiting.custom_est_minutes !== undefined
          ? nextWaiting.custom_est_minutes
          : null);

      const { data: updatedNext, error: nextErr } = await req.sb
        .from("tickets")
        .update({
          status: "serving",
          called_at: nowStr,
          started_at: nowStr,
          custom_est_minutes: finalCustomEst,
          extra_minutes: 0,
          timer_paused: startPaused,
          paused_elapsed_sec: 0
        })
        .eq("id", nextWaiting.id)
        .select("*")
        .single();
      if (nextErr) return res.status(400).json({ error: nextErr.message });
      promotedTicket = updatedNext;
    }

    const alertsTriggered = [];
    if (promotedTicket) {
      const turnAlert = await sbRepo.sendAlert(
        req.sb,
        serviceRow,
        promotedTicket,
        `Capywait: Hi ${promotedTicket.customer_name}! IT IS YOUR TURN (Ticket #${promotedTicket.ticket_number}) at ${serviceRow.name}. Please proceed to the counter now.`,
        { alertType: "your_turn" }
      );
      if (turnAlert) alertsTriggered.push(turnAlert);
    }

    const queueAlerts = await sbRepo.evaluateQueueAlerts(req.sb, serviceRow);
    alertsTriggered.push(...queueAlerts);

    const state = await sbRepo.buildServiceQueueState(req.sb, serviceRow);
    return res.json({
      ...state,
      promoted: sbRepo.mapTicket(promotedTicket),
      alertsTriggered,
      smsTriggered: alertsTriggered[0] || null
    });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const { hadCurrent, promotedTicket } = db.transaction(() => {
    const current = db.prepare(`
      SELECT * FROM tickets
      WHERE service_id = ? AND status = 'serving'
      ORDER BY ticket_number ASC
      LIMIT 1
    `).get(serviceRow.id);

    if (current) {
      const finishedTiming = computeServingTiming(current, serviceRow.est_service_minutes);
      db.prepare(`
        UPDATE tickets
        SET status = 'done', completed_at = ?, actual_duration_sec = ?, timer_paused = 0
        WHERE id = ?
      `).run(nowStr, finishedTiming.elapsedSec, current.id);
    }

    const nextWaiting = db.prepare(`
      SELECT * FROM tickets
      WHERE service_id = ? AND status = 'waiting'
      ORDER BY ticket_number ASC
      LIMIT 1
    `).get(serviceRow.id);

    if (nextWaiting) {
      const finalCustomEst = explicitCustomEst !== undefined
        ? explicitCustomEst
        : (nextWaiting.custom_est_minutes !== null && nextWaiting.custom_est_minutes !== undefined
          ? nextWaiting.custom_est_minutes
          : null);

      db.prepare(`
        UPDATE tickets
        SET status = 'serving',
            called_at = ?,
            started_at = ?,
            custom_est_minutes = ?,
            extra_minutes = 0,
            timer_paused = ?,
            paused_elapsed_sec = 0
        WHERE id = ?
      `).run(nowStr, nowStr, finalCustomEst, startPaused ? 1 : 0, nextWaiting.id);
    }

    return {
      hadCurrent: Boolean(current),
      promotedTicket: nextWaiting
        ? db.prepare("SELECT * FROM tickets WHERE id = ?").get(nextWaiting.id)
        : null
    };
  })();

  if (!hadCurrent && !promotedTicket) {
    return res.status(400).json({ error: "No customers are waiting in the queue right now." });
  }

  const alertsTriggered = [];

  if (promotedTicket) {
    const turnAlert = await sendSmsAlert(
      serviceRow.id,
      promotedTicket.id,
      promotedTicket.phone,
      `Capywait: Hi ${promotedTicket.customer_name}! IT IS YOUR TURN (Ticket #${promotedTicket.ticket_number}) at ${serviceRow.name}. Please proceed to the counter now.`,
      { alertType: "your_turn" }
    );
    if (turnAlert) alertsTriggered.push(turnAlert);
  }

  const queueAlerts = await evaluateQueueAlerts(serviceRow);
  alertsTriggered.push(...queueAlerts);

  const state = getServiceQueueState(serviceRow);
  res.json({
    ...state,
    promoted: serializeTicket(promotedTicket),
    alertsTriggered,
    smsTriggered: alertsTriggered[0] || null
  });
});

app.patch("/api/services/:id/current-time", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data: serviceRow, error: svcErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .maybeSingle();
    if (svcErr || !serviceRow) return res.status(404).json({ error: "Service not found." });

    const { data: current } = await req.sb
      .from("tickets")
      .select("*")
      .eq("service_id", serviceRow.id)
      .eq("status", "serving")
      .order("ticket_number", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (!current) {
      return res.status(400).json({ error: "No customer is currently being served." });
    }

    const timingBefore = sbRepo.formatRemainingTiming(current, serviceRow.est_service_minutes);
    let customEst = current.custom_est_minutes;
    let extraMin = Number(current.extra_minutes) || 0;
    let timerPaused = Boolean(current.timer_paused);
    let pausedElapsedSec = Number(current.paused_elapsed_sec) || 0;
    let startedAt = current.started_at || current.called_at || nowIso();

    if (req.body.customEstMinutes !== undefined) {
      if (req.body.customEstMinutes === null || req.body.customEstMinutes === "" || req.body.customEstMinutes === "default") {
        customEst = null;
        extraMin = 0;
      } else {
        const val = Number(req.body.customEstMinutes);
        if (!Number.isFinite(val) || val < 1 || val > 240) {
          return res.status(400).json({ error: "Estimated minutes must be between 1 and 240." });
        }
        customEst = Math.round(val);
        extraMin = 0;
      }
    }

    if (req.body.deltaMinutes !== undefined) {
      const delta = Number(req.body.deltaMinutes);
      if (!Number.isFinite(delta) || Math.abs(delta) > 120) {
        return res.status(400).json({ error: "Invalid time adjustment." });
      }
      const baseMin = (customEst !== null && customEst !== undefined)
        ? Number(customEst)
        : Number(serviceRow.est_service_minutes);
      const nextTarget = Math.max(1, Math.min(240, baseMin + extraMin + Math.round(delta)));
      extraMin = nextTarget - baseMin;
    }

    if (req.body.paused !== undefined) {
      const wantPaused = Boolean(req.body.paused);
      if (wantPaused && !timerPaused) {
        pausedElapsedSec = timingBefore.elapsedSec;
        timerPaused = true;
      } else if (!wantPaused && timerPaused) {
        timerPaused = false;
        startedAt = nowIso();
      }
    }

    const { error: updErr } = await req.sb
      .from("tickets")
      .update({
        custom_est_minutes: customEst,
        extra_minutes: extraMin,
        timer_paused: timerPaused,
        paused_elapsed_sec: pausedElapsedSec,
        started_at: startedAt
      })
      .eq("id", current.id);
    if (updErr) return res.status(400).json({ error: updErr.message });

    const alertsTriggered = await sbRepo.evaluateQueueAlerts(req.sb, serviceRow);
    return res.json({
      ...(await sbRepo.buildServiceQueueState(req.sb, serviceRow)),
      alertsTriggered
    });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const current = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  if (!current) {
    return res.status(400).json({ error: "No customer is currently being served." });
  }

  const timingBefore = computeServingTiming(current, serviceRow.est_service_minutes);
  let customEst = current.custom_est_minutes;
  let extraMin = Number(current.extra_minutes) || 0;
  let timerPaused = Number(current.timer_paused) ? 1 : 0;
  let pausedElapsedSec = Number(current.paused_elapsed_sec) || 0;
  let startedAt = current.started_at || current.called_at || nowIso();

  // 1) Set exact minutes (or reset to service default)
  if (req.body.customEstMinutes !== undefined) {
    if (req.body.customEstMinutes === null || req.body.customEstMinutes === "" || req.body.customEstMinutes === "default") {
      customEst = null;
      extraMin = 0;
    } else {
      const val = Number(req.body.customEstMinutes);
      if (!Number.isFinite(val) || val < 1 || val > 240) {
        return res.status(400).json({ error: "Estimated minutes must be between 1 and 240." });
      }
      customEst = Math.round(val);
      extraMin = 0;
    }
  }

  // 2) Live delta adjustment (+5m / -5m / +10m)
  if (req.body.deltaMinutes !== undefined) {
    const delta = Number(req.body.deltaMinutes);
    if (!Number.isFinite(delta) || Math.abs(delta) > 120) {
      return res.status(400).json({ error: "Invalid time adjustment." });
    }
    const baseMin = (customEst !== null && customEst !== undefined)
      ? Number(customEst)
      : Number(serviceRow.est_service_minutes);
    const nextTarget = Math.max(1, Math.min(240, baseMin + extraMin + Math.round(delta)));
    extraMin = nextTarget - baseMin;
  }

  // 3) Pause / Resume without losing elapsed seconds
  if (req.body.paused !== undefined) {
    const wantPaused = Boolean(req.body.paused);
    if (wantPaused && !timerPaused) {
      pausedElapsedSec = timingBefore.elapsedSec;
      timerPaused = 1;
    } else if (!wantPaused && timerPaused) {
      timerPaused = 0;
      startedAt = nowIso();
    }
  }

  db.prepare(`
    UPDATE tickets
    SET custom_est_minutes = ?,
        extra_minutes = ?,
        timer_paused = ?,
        paused_elapsed_sec = ?,
        started_at = ?
    WHERE id = ?
  `).run(customEst, extraMin, timerPaused, pausedElapsedSec, startedAt, current.id);

  // Immediately re-evaluate waiting alerts (e.g., five_min_warning when time shortened)
  const alertsTriggered = await evaluateQueueAlerts(serviceRow);

  res.json({
    ...getServiceQueueState(serviceRow),
    alertsTriggered
  });
});

app.post("/api/services/:id/walkin", requireAuth, requireAdmin, requireActiveSubscription, async (req, res) => {
  const customerName = String(req.body.customerName || req.body.name || "").trim();
  const rawPhone = String(req.body.mobileNumber ?? req.body.phone ?? "").trim();
  const rawCustomEst = req.body.customEstMinutes;

  if (customerName.length < 2) {
    return res.status(400).json({ error: "Please enter the walk-in customer's name." });
  }
  if (rawPhone && !validatePhone(rawPhone)) {
    return res.status(400).json({ error: "Enter a valid mobile number (e.g. 0917 123 4567) or leave it blank." });
  }

  let customEst = null;
  if (rawCustomEst !== undefined && rawCustomEst !== null && rawCustomEst !== "") {
    const parsed = Number(rawCustomEst);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 240) {
      return res.status(400).json({ error: "Custom estimated time must be between 1 and 240 minutes." });
    }
    customEst = Math.round(parsed);
  }

  if (req.sb) {
    const { data: serviceRow, error: svcErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .maybeSingle();
    if (svcErr || !serviceRow) return res.status(404).json({ error: "Service not found." });

    const { data: created, error: rpcErr } = await req.sb.rpc("join_service_queue", {
      p_service_id: serviceRow.id,
      p_customer_name: customerName,
      p_phone: rawPhone,
      p_source: "walkin",
      p_custom_est_minutes: customEst
    });
    if (rpcErr || !created) {
      return res.status(400).json({ error: rpcErr?.message || "Could not add walk-in customer." });
    }

    // Keep walk-in tickets detached from the admin's personal client ticket list
    await req.sb.from("tickets").update({ user_id: null }).eq("id", created.id);

    const alertsTriggered = await sbRepo.evaluateQueueAlerts(req.sb, serviceRow);
    const { data: refreshed } = await req.sb.from("tickets").select("*").eq("id", created.id).maybeSingle();

    return res.status(201).json({
      ticket: sbRepo.mapTicket(refreshed || created),
      alertsTriggered,
      ...(await sbRepo.buildServiceQueueState(req.sb, serviceRow))
    });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const nowStr = nowIso();
  const createdTicket = db.transaction(() => {
    const maxRow = db.prepare(`
      SELECT COALESCE(MAX(ticket_number), 0) AS maxNum
      FROM tickets
      WHERE service_id = ?
    `).get(serviceRow.id);

    const nextNum = maxRow.maxNum + 1;
    const result = db.prepare(`
      INSERT INTO tickets (
        service_id, ticket_number, customer_name, phone, status, sms_alert_sent,
        created_at, custom_est_minutes, extra_minutes, timer_paused, paused_elapsed_sec, source
      )
      VALUES (?, ?, ?, ?, 'waiting', 0, ?, ?, 0, 0, 0, 'walkin')
    `).run(serviceRow.id, nextNum, customerName, rawPhone, nowStr, customEst);

    return db.prepare("SELECT * FROM tickets WHERE id = ?").get(result.lastInsertRowid);
  })();

  const alertsTriggered = await evaluateQueueAlerts(serviceRow);
  const refreshed = db.prepare("SELECT * FROM tickets WHERE id = ?").get(createdTicket.id);

  res.status(201).json({
    ticket: serializeTicket(refreshed),
    alertsTriggered,
    ...getServiceQueueState(serviceRow)
  });
});

app.post("/api/services/:id/mark-done", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data: serviceRow, error: svcErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .maybeSingle();
    if (svcErr || !serviceRow) return res.status(404).json({ error: "Service not found." });

    const { data: current } = await req.sb
      .from("tickets")
      .select("*")
      .eq("service_id", serviceRow.id)
      .eq("status", "serving")
      .order("ticket_number", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (!current) {
      return res.status(400).json({ error: "No customer is currently being served." });
    }

    const finishedTiming = sbRepo.formatRemainingTiming(current, serviceRow.est_service_minutes);
    const { error: updErr } = await req.sb
      .from("tickets")
      .update({
        status: "done",
        completed_at: nowIso(),
        actual_duration_sec: finishedTiming.elapsedSec,
        timer_paused: false
      })
      .eq("id", current.id);
    if (updErr) return res.status(400).json({ error: updErr.message });

    const alertsTriggered = await sbRepo.evaluateQueueAlerts(req.sb, serviceRow);
    return res.json({
      ...(await sbRepo.buildServiceQueueState(req.sb, serviceRow)),
      alertsTriggered
    });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const current = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  if (!current) {
    return res.status(400).json({ error: "No customer is currently being served." });
  }

  const finishedTiming = computeServingTiming(current, serviceRow.est_service_minutes);

  db.prepare(`
    UPDATE tickets
    SET status = 'done', completed_at = ?, actual_duration_sec = ?, timer_paused = 0
    WHERE id = ?
  `).run(nowIso(), finishedTiming.elapsedSec, current.id);

  const alertsTriggered = await evaluateQueueAlerts(serviceRow);
  res.json({
    ...getServiceQueueState(serviceRow),
    alertsTriggered
  });
});

app.post("/api/services/:id/skip", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data: serviceRow, error: svcErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .maybeSingle();
    if (svcErr || !serviceRow) return res.status(404).json({ error: "Service not found." });

    const { data: current } = await req.sb
      .from("tickets")
      .select("*")
      .eq("service_id", serviceRow.id)
      .eq("status", "serving")
      .order("ticket_number", { ascending: true })
      .limit(1)
      .maybeSingle();

    if (!current) {
      return res.status(400).json({ error: "No customer is currently being served." });
    }

    const { error: updErr } = await req.sb
      .from("tickets")
      .update({
        status: "skipped",
        completed_at: nowIso(),
        timer_paused: false
      })
      .eq("id", current.id);
    if (updErr) return res.status(400).json({ error: updErr.message });

    const alertsTriggered = await sbRepo.evaluateQueueAlerts(req.sb, serviceRow);
    return res.json({
      ...(await sbRepo.buildServiceQueueState(req.sb, serviceRow)),
      alertsTriggered
    });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const current = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  if (!current) {
    return res.status(400).json({ error: "No customer is currently being served." });
  }

  db.prepare(`
    UPDATE tickets
    SET status = 'skipped', completed_at = ?, timer_paused = 0
    WHERE id = ?
  `).run(nowIso(), current.id);

  const alertsTriggered = await evaluateQueueAlerts(serviceRow);
  res.json({
    ...getServiceQueueState(serviceRow),
    alertsTriggered
  });
});

app.post("/api/services/:id/notify-next", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data: serviceRow, error: svcErr } = await req.sb
      .from("services")
      .select("*, service_categories(name)")
      .eq("id", req.params.id)
      .maybeSingle();
    if (svcErr || !serviceRow) return res.status(404).json({ error: "Service not found." });

    const [waitingRes, servingRes] = await Promise.all([
      req.sb
        .from("tickets")
        .select("*")
        .eq("service_id", serviceRow.id)
        .eq("status", "waiting")
        .order("ticket_number", { ascending: true })
        .limit(1)
        .maybeSingle(),
      req.sb
        .from("tickets")
        .select("*")
        .eq("service_id", serviceRow.id)
        .eq("status", "serving")
        .order("ticket_number", { ascending: true })
        .limit(1)
        .maybeSingle()
    ]);

    const nextWaiting = waitingRes.data;
    if (!nextWaiting) {
      return res.status(400).json({ error: "No customers are waiting in line to notify." });
    }

    const nowServingRow = servingRes.data;
    const timing = sbRepo.formatRemainingTiming(nowServingRow, serviceRow.est_service_minutes);
    const estWait = nowServingRow ? Math.min(timing.remainingCurrentMin, 5) : 1;
    const message = `Capywait: Hi ${nextWaiting.customer_name}! You are NEXT (about ${estWait} min left) at ${serviceRow.name} (Ticket #${nextWaiting.ticket_number}). Please head to the counter soon!`;

    const alert = await sbRepo.sendAlert(
      req.sb,
      serviceRow,
      nextWaiting,
      message,
      { alertType: "manual_ping", allowDuplicate: true }
    );

    return res.json({
      ok: true,
      notifiedTicket: sbRepo.mapTicket(nextWaiting),
      alert,
      ...(await sbRepo.buildServiceQueueState(req.sb, serviceRow))
    });
  }

  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

  const nextWaiting = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'waiting'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  if (!nextWaiting) {
    return res.status(400).json({ error: "No customers are waiting in line to notify." });
  }

  const nowServingRow = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  const timing = computeServingTiming(nowServingRow, serviceRow.est_service_minutes);
  const estWait = nowServingRow ? Math.min(timing.remainingCurrentMin, 5) : 1;

  const message = `Capywait: Hi ${nextWaiting.customer_name}! You are NEXT (about ${estWait} min left) at ${serviceRow.name} (Ticket #${nextWaiting.ticket_number}). Please head to the counter soon!`;

  const alert = await sendSmsAlert(
    serviceRow.id,
    nextWaiting.id,
    nextWaiting.phone,
    message,
    { alertType: "manual_ping", allowDuplicate: true }
  );

  res.json({
    ok: true,
    notifiedTicket: serializeTicket(nextWaiting),
    alert,
    ...getServiceQueueState(serviceRow)
  });
});

// =========================================================================
// History (Authenticated)
// =========================================================================

app.get("/api/history", requireAuth, requireAdmin, async (req, res) => {
  const rawServiceId = req.query.serviceId ? String(req.query.serviceId).trim() : "";
  const status = String(req.query.status || "").trim();
  const search = String(req.query.search || "").trim().toLowerCase();

  if (req.sb) {
    let query = req.sb
      .from("tickets")
      .select("*, services(name, est_service_minutes), sms_logs(id, message, alert_type, delivery_status, error_detail, provider, created_at)")
      .order("created_at", { ascending: false })
      .limit(500);

    if (rawServiceId) {
      query = query.eq("service_id", rawServiceId);
    }
    if (status && status !== "all") {
      query = query.eq("status", status);
    }

    const { data, error } = await query;
    if (error) return res.status(400).json({ error: error.message });

    const history = (data || [])
      .filter((row) => {
        if (!search) return true;
        const svcName = String(row.services?.name || "").toLowerCase();
        return (
          String(row.customer_name || "").toLowerCase().includes(search) ||
          String(row.phone || "").toLowerCase().includes(search) ||
          String(row.ticket_number || "").toLowerCase().includes(search) ||
          svcName.includes(search)
        );
      })
      .map((row) => {
        let waitMinutes = null;
        const startRef = row.called_at || row.started_at;
        if (row.created_at && startRef) {
          const diffMs = parseTimestampMs(startRef) - parseTimestampMs(row.created_at);
          if (Number.isFinite(diffMs) && diffMs >= 0) {
            waitMinutes = Math.round(diffMs / 60000);
          }
        }
        const actualDurationSec = row.actual_duration_sec !== null && row.actual_duration_sec !== undefined
          ? Number(row.actual_duration_sec)
          : null;

        const logs = Array.isArray(row.sms_logs) ? [...row.sms_logs] : [];
        logs.sort((a, b) => (parseTimestampMs(b.created_at) || 0) - (parseTimestampMs(a.created_at) || 0));
        const latestLog = logs[0] || null;

        return {
          id: row.id,
          serviceId: row.service_id,
          serviceName: row.services?.name || "Service",
          ticketNumber: Number(row.ticket_number),
          customerName: row.customer_name,
          phone: row.phone || "",
          source: row.source || "qr",
          status: row.status,
          smsAlertSent: Boolean(row.sms_alert_sent),
          smsAlertType: latestLog?.alert_type || null,
          smsDeliveryStatus: latestLog?.delivery_status || (row.sms_alert_sent ? "demo" : null),
          smsErrorDetail: latestLog?.error_detail || null,
          smsProvider: latestLog?.provider || null,
          smsMessage: latestLog?.message || null,
          smsSentAt: latestLog?.created_at || null,
          waitMinutes,
          actualDurationSec,
          actualDurationMin: actualDurationSec !== null ? Math.max(1, Math.round(actualDurationSec / 60)) : null,
          createdAt: row.created_at,
          calledAt: row.called_at,
          startedAt: row.started_at || row.called_at,
          completedAt: row.completed_at
        };
      });

    return res.json({ history });
  }

  const serviceId = rawServiceId ? Number(rawServiceId) : null;

  let sql = `
    SELECT t.*, s.name AS service_name, s.est_service_minutes,
           (SELECT l.message FROM sms_logs l WHERE l.ticket_id = t.id ORDER BY l.id DESC LIMIT 1) AS sms_message,
           (SELECT l.alert_type FROM sms_logs l WHERE l.ticket_id = t.id ORDER BY l.id DESC LIMIT 1) AS sms_alert_type,
           (SELECT l.delivery_status FROM sms_logs l WHERE l.ticket_id = t.id ORDER BY l.id DESC LIMIT 1) AS sms_delivery_status,
           (SELECT l.error_detail FROM sms_logs l WHERE l.ticket_id = t.id ORDER BY l.id DESC LIMIT 1) AS sms_error_detail,
           (SELECT l.provider FROM sms_logs l WHERE l.ticket_id = t.id ORDER BY l.id DESC LIMIT 1) AS sms_provider,
           (SELECT l.created_at FROM sms_logs l WHERE l.ticket_id = t.id ORDER BY l.id DESC LIMIT 1) AS sms_sent_at
    FROM tickets t
    JOIN services s ON s.id = t.service_id
    WHERE 1=1
  `;
  const params = [];
  if (req.user.role !== "admin") {
    sql += " AND s.user_id = ?";
    params.push(req.user.id);
  }

  if (serviceId && Number.isInteger(serviceId)) {
    sql += " AND t.service_id = ?";
    params.push(serviceId);
  }
  if (status && status !== "all") {
    sql += " AND t.status = ?";
    params.push(status);
  }
  if (search) {
    sql += " AND (LOWER(t.customer_name) LIKE ? OR LOWER(t.phone) LIKE ? OR CAST(t.ticket_number AS TEXT) LIKE ? OR LOWER(s.name) LIKE ?)";
    const pattern = `%${search}%`;
    params.push(pattern, pattern, pattern, pattern);
  }

  sql += " ORDER BY t.id DESC LIMIT 500";

  const rows = db.prepare(sql).all(...params);
  const history = rows.map((row) => {
    let waitMinutes = null;
    const startRef = row.called_at || row.started_at;
    if (row.created_at && startRef) {
      const diffMs = parseTimestampMs(startRef) - parseTimestampMs(row.created_at);
      if (Number.isFinite(diffMs) && diffMs >= 0) {
        waitMinutes = Math.round(diffMs / 60000);
      }
    }
    const actualDurationSec = row.actual_duration_sec !== null && row.actual_duration_sec !== undefined
      ? Number(row.actual_duration_sec)
      : null;

    return {
      id: row.id,
      serviceId: row.service_id,
      serviceName: row.service_name,
      ticketNumber: row.ticket_number,
      customerName: row.customer_name,
      phone: row.phone || "",
      source: row.source || "qr",
      status: row.status,
      smsAlertSent: Boolean(row.sms_alert_sent),
      smsAlertType: row.sms_alert_type || null,
      smsDeliveryStatus: row.sms_delivery_status || (row.sms_alert_sent ? "demo" : null),
      smsErrorDetail: row.sms_error_detail || null,
      smsProvider: row.sms_provider || null,
      smsMessage: row.sms_message || null,
      smsSentAt: row.sms_sent_at || null,
      waitMinutes,
      actualDurationSec,
      actualDurationMin: actualDurationSec !== null ? Math.max(1, Math.round(actualDurationSec / 60)) : null,
      createdAt: row.created_at,
      calledAt: row.called_at,
      startedAt: row.started_at || row.called_at,
      completedAt: row.completed_at
    };
  });

  res.json({ history });
});

// =========================================================================
// SaaS Billing & Subscription Endpoints (Authenticated)
// =========================================================================

app.get("/api/billing", requireAuth, async (req, res) => {
  if (req.sb) {
    const [profRes, payRes] = await Promise.all([
      req.sb.from("profiles").select("*").eq("id", req.user.id).single(),
      req.sb
        .from("payments")
        .select("id, user_id, plan_id, amount_php, payment_method, reference_no, status, created_at")
        .eq("user_id", req.user.id)
        .order("created_at", { ascending: false })
        .limit(50)
    ]);

    if (profRes.error) return res.status(400).json({ error: profRes.error.message });

    const payments = (payRes.data || []).map((p) => ({
      id: p.id,
      plan: p.plan_id,
      amountPhp: Number(p.amount_php),
      paymentMethod: p.payment_method,
      referenceNo: p.reference_no,
      status: p.status,
      createdAt: p.created_at
    }));

    return res.json({
      subscription: getSubscriptionInfo(profRes.data),
      plans: BILLING_PLANS,
      payments
    });
  }

  const userRow = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  const payments = db.prepare(`
    SELECT id, user_id, plan, amount_php, payment_method, reference_no, status, created_at
    FROM payments
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT 50
  `).all(req.user.id).map((p) => ({
    id: p.id,
    plan: p.plan,
    amountPhp: p.amount_php,
    paymentMethod: p.payment_method,
    referenceNo: p.reference_no,
    status: p.status,
    createdAt: p.created_at
  }));

  res.json({
    subscription: getSubscriptionInfo(userRow),
    plans: BILLING_PLANS,
    payments
  });
});

app.post("/api/billing/subscribe", requireAuth, async (req, res) => {
  const plan = String(req.body.plan || "").trim().toLowerCase();
  const paymentMethod = String(req.body.paymentMethod || "").trim();
  const allowedMethods = new Set(["GCash", "Maya", "Card"]);

  if (plan !== "monthly" && plan !== "yearly") {
    return res.status(400).json({ error: "Plan must be 'monthly' or 'yearly'." });
  }
  if (!allowedMethods.has(paymentMethod)) {
    return res.status(400).json({ error: "Payment method must be GCash, Maya, or Card." });
  }

  const amountPhp = plan === "yearly" ? 2990 : 299;
  const durationDays = plan === "yearly" ? 365 : 30;
  const now = new Date();
  const year = now.getFullYear();
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  const referenceNo = `CAPY-${year}-${suffix}`;
  const createdAt = nowIso();
  const subscriptionEndsAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString();

  if (req.sb) {
    const { data: payRow, error: payErr } = await req.sb
      .from("payments")
      .insert({
        user_id: req.user.id,
        plan_id: plan,
        amount_php: amountPhp,
        payment_method: paymentMethod,
        reference_no: referenceNo,
        status: "paid"
      })
      .select("*")
      .single();

    if (payErr) return res.status(400).json({ error: payErr.message || "Could not record payment." });

    const { data: updatedProf, error: profErr } = await req.sb
      .from("profiles")
      .update({
        subscription_plan: plan,
        subscription_ends_at: subscriptionEndsAt
      })
      .eq("id", req.user.id)
      .select("*")
      .single();

    if (profErr) return res.status(400).json({ error: profErr.message || "Payment recorded, but profile update failed." });

    return res.status(201).json({
      subscription: getSubscriptionInfo(updatedProf),
      payment: {
        id: payRow.id,
        plan: payRow.plan_id,
        amountPhp: Number(payRow.amount_php),
        paymentMethod: payRow.payment_method,
        referenceNo: payRow.reference_no,
        status: payRow.status,
        createdAt: payRow.created_at
      }
    });
  }

  /*
  // =========================================================================
  // PAYMONGO CHECKOUT API HOOK (Philippines Live Payments — GCash / Maya / Card)
  // Docs: https://developers.paymongo.com/reference/create-a-checkout
  // When ready for production, set process.env.PAYMONGO_SECRET_KEY and create
  // a Checkout Session before marking the payment paid via PayMongo webhook:
  //
  // if (process.env.PAYMONGO_SECRET_KEY) {
  //   const auth = Buffer.from(`${process.env.PAYMONGO_SECRET_KEY}:`).toString("base64");
  //   const checkoutRes = await fetch("https://api.paymongo.com/v1/checkout_sessions", {
  //     method: "POST",
  //     headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
  //     body: JSON.stringify({
  //       data: {
  //         attributes: {
  //           line_items: [{ currency: "PHP", amount: amountPhp * 100, name: `Capywait Pro (${plan})`, quantity: 1 }],
  //           payment_method_types: ["gcash", "paymaya", "card"],
  //           reference_number: referenceNo,
  //           success_url: `${req.protocol}://${req.get("host")}/billing.html?paid=1`,
  //           cancel_url: `${req.protocol}://${req.get("host")}/billing.html?cancelled=1`
  //         }
  //       }
  //     })
  //   });
  //   const session = await checkoutRes.json();
  //   return res.json({ checkoutUrl: session.data.attributes.checkout_url, referenceNo });
  // }
  // =========================================================================
  */

  const paymentRow = db.transaction(() => {
    const payRes = db.prepare(`
      INSERT INTO payments (user_id, plan, amount_php, payment_method, reference_no, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'paid', ?)
    `).run(req.user.id, plan, amountPhp, paymentMethod, referenceNo, createdAt);

    db.prepare(`
      UPDATE users
      SET subscription_plan = ?, subscription_ends_at = ?
      WHERE id = ?
    `).run(plan, subscriptionEndsAt, req.user.id);

    return db.prepare("SELECT * FROM payments WHERE id = ?").get(payRes.lastInsertRowid);
  })();

  const updatedUser = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);

  res.status(201).json({
    subscription: getSubscriptionInfo(updatedUser),
    payment: {
      id: paymentRow.id,
      plan: paymentRow.plan,
      amountPhp: paymentRow.amount_php,
      paymentMethod: paymentRow.payment_method,
      referenceNo: paymentRow.reference_no,
      status: paymentRow.status,
      createdAt: paymentRow.created_at
    }
  });
});

app.post("/api/billing/demo-state", requireAuth, async (req, res) => {
  const mode = String(req.body.mode || "").trim().toLowerCase();
  const allowed = new Set(["fresh_trial", "expired_trial", "pro_monthly", "pro_yearly"]);
  if (!allowed.has(mode)) {
    return res.status(400).json({ error: "Invalid demo mode. Use fresh_trial, expired_trial, pro_monthly, or pro_yearly." });
  }

  if (req.sb) {
    let patch = {};
    if (mode === "fresh_trial") {
      patch = { subscription_plan: "trial", trial_ends_at: addHoursIso(24), subscription_ends_at: null };
    } else if (mode === "expired_trial") {
      patch = { subscription_plan: "trial", trial_ends_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(), subscription_ends_at: null };
    } else if (mode === "pro_monthly") {
      patch = { subscription_plan: "monthly", subscription_ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() };
    } else if (mode === "pro_yearly") {
      patch = { subscription_plan: "yearly", subscription_ends_at: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString() };
    }

    const { data: updatedProf, error } = await req.sb
      .from("profiles")
      .update(patch)
      .eq("id", req.user.id)
      .select("*")
      .single();
    if (error) return res.status(400).json({ error: error.message });
    return res.json({ subscription: getSubscriptionInfo(updatedProf) });
  }

  if (mode === "fresh_trial") {
    db.prepare(`
      UPDATE users
      SET subscription_plan = 'trial', trial_ends_at = ?, subscription_ends_at = NULL
      WHERE id = ?
    `).run(addHoursIso(24), req.user.id);
  } else if (mode === "expired_trial") {
    db.prepare(`
      UPDATE users
      SET subscription_plan = 'trial', trial_ends_at = ?, subscription_ends_at = NULL
      WHERE id = ?
    `).run(new Date(Date.now() - 60 * 60 * 1000).toISOString(), req.user.id);
  } else if (mode === "pro_monthly") {
    db.prepare(`
      UPDATE users
      SET subscription_plan = 'monthly', subscription_ends_at = ?
      WHERE id = ?
    `).run(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(), req.user.id);
  } else if (mode === "pro_yearly") {
    db.prepare(`
      UPDATE users
      SET subscription_plan = 'yearly', subscription_ends_at = ?
      WHERE id = ?
    `).run(new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(), req.user.id);
  }

  const updatedUser = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ subscription: getSubscriptionInfo(updatedUser) });
});

// =========================================================================
// Help & Support Endpoints (Public OR Authenticated)
// =========================================================================

const ALLOWED_SUPPORT_CATEGORIES = new Set([
  "Technical Issue",
  "Billing & Subscription",
  "SMS Alerts",
  "Feature Request",
  "General Inquiry"
]);

app.post("/api/support", async (req, res) => {
  const session = await resolveSession(req);
  const name = String(req.body.name || (session ? session.user.fullName : "")).trim();
  const email = String(req.body.email || (session ? session.user.email : "")).trim().toLowerCase();
  const category = String(req.body.category || "General Inquiry").trim();
  const subject = String(req.body.subject || "").trim();
  const message = String(req.body.message || "").trim();

  if (name.length < 2) {
    return res.status(400).json({ error: "Please enter your name." });
  }
  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (!ALLOWED_SUPPORT_CATEGORIES.has(category)) {
    return res.status(400).json({ error: "Please choose a valid support category." });
  }
  if (subject.length < 3 || subject.length > 150) {
    return res.status(400).json({ error: "Subject must be between 3 and 150 characters." });
  }
  if (message.length < 5 || message.length > 1000) {
    return res.status(400).json({ error: "Message must be between 5 and 1000 characters." });
  }

  // Live Supabase PostgreSQL insert (respecting RLS for authenticated or guest submissions)
  if (isSupabaseConfigured()) {
    const sb = (session && session.sb) ? session.sb : createAnonClient();
    const ticketCode = sbRepo.generateSupportCode();
    const { data, error } = await sb
      .from("support_tickets")
      .insert({
        ticket_code: ticketCode,
        user_id: session ? session.user.id : null,
        name,
        email,
        category,
        subject,
        message,
        status: "open"
      })
      .select("*")
      .single();

    if (error) {
      return res.status(400).json({ error: error.message || "Could not submit support request." });
    }
    return res.status(201).json({
      ticket: {
        id: data.id,
        ticketCode: data.ticket_code,
        userId: data.user_id,
        name: data.name,
        email: data.email,
        category: data.category,
        subject: data.subject,
        message: data.message,
        status: data.status,
        createdAt: data.created_at
      }
    });
  }

  const createdAt = nowIso();

  const created = db.transaction(() => {
    const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS maxId FROM support_tickets").get();
    const ticketCode = `SUP-${1001 + maxRow.maxId}`;
    const result = db.prepare(`
      INSERT INTO support_tickets (ticket_code, user_id, name, email, category, subject, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(ticketCode, session ? session.user.id : null, name, email, category, subject, message, createdAt);

    return db.prepare("SELECT * FROM support_tickets WHERE id = ?").get(result.lastInsertRowid);
  })();

  res.status(201).json({
    ticket: {
      id: created.id,
      ticketCode: created.ticket_code,
      userId: created.user_id,
      name: created.name,
      email: created.email,
      category: created.category,
      subject: created.subject,
      message: created.message,
      status: created.status,
      createdAt: created.created_at
    }
  });
});

app.get("/api/support/mine", requireAuth, async (req, res) => {
  if (req.sb) {
    const { data, error } = await req.sb
      .from("support_tickets")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false })
      .limit(50);

    if (error) return res.status(400).json({ error: error.message });
    return res.json({
      tickets: (data || []).map((row) => ({
        id: row.id,
        ticketCode: row.ticket_code,
        name: row.name,
        email: row.email,
        category: row.category,
        subject: row.subject,
        message: row.message,
        status: row.status,
        createdAt: row.created_at
      }))
    });
  }

  const rows = db.prepare(`
    SELECT * FROM support_tickets
    WHERE user_id = ? OR LOWER(email) = ?
    ORDER BY id DESC
    LIMIT 50
  `).all(req.user.id, req.user.email.toLowerCase());

  res.json({
    tickets: rows.map((row) => ({
      id: row.id,
      ticketCode: row.ticket_code,
      name: row.name,
      email: row.email,
      category: row.category,
      subject: row.subject,
      message: row.message,
      status: row.status,
      createdAt: row.created_at
    }))
  });
});

// Admin-Only Support Management Endpoints
app.get("/api/support/all", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data, error } = await req.sb
      .from("support_tickets")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return res.status(400).json({ error: error.message });
    return res.json({
      tickets: (data || []).map((row) => ({
        id: row.id,
        ticketCode: row.ticket_code,
        userId: row.user_id,
        name: row.name,
        email: row.email,
        category: row.category,
        subject: row.subject,
        message: row.message,
        status: row.status,
        createdAt: row.created_at
      }))
    });
  }

  const rows = db.prepare("SELECT * FROM support_tickets ORDER BY id DESC LIMIT 100").all();
  res.json({
    tickets: rows.map((row) => ({
      id: row.id,
      ticketCode: row.ticket_code,
      userId: row.user_id,
      name: row.name,
      email: row.email,
      category: row.category,
      subject: row.subject,
      message: row.message,
      status: row.status,
      createdAt: row.created_at
    }))
  });
});

app.patch("/api/support/:id/status", requireAuth, requireAdmin, async (req, res) => {
  const status = String(req.body.status || "").trim();
  if (!["open", "in_progress", "resolved"].includes(status)) {
    return res.status(400).json({ error: "Status must be 'open', 'in_progress', or 'resolved'." });
  }

  if (req.sb) {
    const { data, error } = await req.sb
      .from("support_tickets")
      .update({ status })
      .eq("id", req.params.id)
      .select("*")
      .single();
    if (error) return res.status(400).json({ error: error.message });
    return res.json({
      ticket: {
        id: data.id,
        ticketCode: data.ticket_code,
        status: data.status,
        subject: data.subject
      }
    });
  }

  const id = Number(req.params.id);
  const existing = db.prepare("SELECT * FROM support_tickets WHERE id = ?").get(id);
  if (!existing) return res.status(404).json({ error: "Support ticket not found." });

  db.prepare("UPDATE support_tickets SET status = ? WHERE id = ?").run(status, id);
  const updated = db.prepare("SELECT * FROM support_tickets WHERE id = ?").get(id);
  res.json({
    ticket: {
      id: updated.id,
      ticketCode: updated.ticket_code,
      status: updated.status,
      subject: updated.subject
    }
  });
});

app.delete("/api/support/:id", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { error } = await req.sb.from("support_tickets").delete().eq("id", req.params.id);
    if (error) return res.status(400).json({ error: error.message });
    return res.json({ ok: true });
  }

  const id = Number(req.params.id);
  db.prepare("DELETE FROM support_tickets WHERE id = ?").run(id);
  res.json({ ok: true });
});

// =========================================================================
// Client Portal Endpoints (Authenticated Client — Own Records Only)
// =========================================================================

app.get("/api/client/overview", requireAuth, async (req, res) => {
  if (req.sb) {
    const [svcRes, myTicketsRes, mySupportRes] = await Promise.all([
      req.sb.from("services").select("*, service_categories(name)").eq("status", "open").order("name", { ascending: true }),
      req.sb.from("tickets").select("*, services(name, slug, est_service_minutes, open_time, close_time)").eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(30),
      req.sb.from("support_tickets").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(20)
    ]);

    if (svcRes.error) return res.status(400).json({ error: svcRes.error.message });
    if (myTicketsRes.error) return res.status(400).json({ error: myTicketsRes.error.message });

    const openServices = (svcRes.data || []).map((s) => sbRepo.mapService(s));
    const myTickets = (myTicketsRes.data || []).map((t) => ({
      ...sbRepo.mapTicket(t),
      serviceName: t.services?.name || "Service",
      serviceSlug: t.services?.slug || ""
    }));
    const mySupportTickets = (mySupportRes.data || []).map((r) => ({
      id: r.id,
      ticketCode: r.ticket_code,
      category: r.category,
      subject: r.subject,
      status: r.status,
      createdAt: r.created_at
    }));

    return res.json({ openServices, myTickets, mySupportTickets });
  }

  const openRows = db.prepare("SELECT * FROM services WHERE status = 'open' ORDER BY name ASC").all();
  const openServices = openRows.map((row) => {
    const st = getServiceQueueState(row);
    return {
      ...st.service,
      nowServingNumber: st.nowServing ? st.nowServing.ticketNumber : null,
      waitingCount: st.waitingCount,
      estWaitMinutes: st.estWaitMinutes
    };
  });

  const ticketRows = db.prepare(`
    SELECT t.*, s.name AS service_name, s.slug AS service_slug, s.est_service_minutes
    FROM tickets t
    JOIN services s ON s.id = t.service_id
    WHERE t.user_id = ?
    ORDER BY t.id DESC
    LIMIT 30
  `).all(req.user.id);

  const myTickets = ticketRows.map((row) => ({
    ...serializeTicket(row),
    serviceName: row.service_name,
    serviceSlug: row.service_slug
  }));

  const supRows = db.prepare(`
    SELECT * FROM support_tickets
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT 20
  `).all(req.user.id);

  res.json({
    openServices,
    myTickets,
    mySupportTickets: supRows.map((r) => ({
      id: r.id,
      ticketCode: r.ticket_code,
      category: r.category,
      subject: r.subject,
      status: r.status,
      createdAt: r.created_at
    }))
  });
});

app.post("/api/client/join", requireAuth, async (req, res) => {
  const serviceId = req.body.serviceId;
  const phone = String(req.body.phone || "").trim();
  const customerName = String(req.body.customerName || req.user.fullName || "").trim();

  if (!serviceId) return res.status(400).json({ error: "Please select a service." });
  if (!validatePhone(phone)) return res.status(400).json({ error: "Enter a valid mobile number (e.g. 0917 123 4567)." });

  if (req.sb) {
    const { data, error } = await req.sb.rpc("join_service_queue", {
      p_service_id: serviceId,
      p_customer_name: customerName,
      p_phone: phone,
      p_source: "qr",
      p_custom_est_minutes: null
    });
    if (error) return res.status(400).json({ error: error.message || "Could not join queue." });
    return res.status(201).json({ ticket: sbRepo.mapTicket(data) });
  }

  const svc = db.prepare("SELECT * FROM services WHERE id = ?").get(Number(serviceId));
  if (!svc) return res.status(404).json({ error: "Service not found." });
  if (svc.status !== "open") return res.status(409).json({ error: "This queue is currently paused." });

  const created = db.transaction(() => {
    const maxRow = db.prepare("SELECT COALESCE(MAX(ticket_number), 0) AS maxNum FROM tickets WHERE service_id = ?").get(svc.id);
    const nextNum = maxRow.maxNum + 1;
    const r = db.prepare(`
      INSERT INTO tickets (
        service_id, user_id, ticket_number, customer_name, phone, status, sms_alert_sent,
        created_at, custom_est_minutes, extra_minutes, timer_paused, paused_elapsed_sec, source
      )
      VALUES (?, ?, ?, ?, ?, 'waiting', 0, ?, NULL, 0, 0, 0, 'qr')
    `).run(svc.id, req.user.id, nextNum, customerName, phone, nowIso());
    return db.prepare("SELECT * FROM tickets WHERE id = ?").get(r.lastInsertRowid);
  })();

  await evaluateQueueAlerts(svc);
  res.status(201).json({ ticket: serializeTicket(created), serviceSlug: svc.slug });
});

app.post("/api/client/tickets/:id/leave", requireAuth, async (req, res) => {
  if (req.sb) {
    const { data, error } = await req.sb
      .from("tickets")
      .update({ status: "cancelled", completed_at: nowIso() })
      .eq("id", req.params.id)
      .eq("user_id", req.user.id)
      .eq("status", "waiting")
      .select("*")
      .single();

    if (error || !data) {
      return res.status(400).json({ error: error?.message || "Could not cancel ticket (must be your own waiting ticket)." });
    }
    return res.json({ ticket: sbRepo.mapTicket(data) });
  }

  const id = Number(req.params.id);
  const ticket = db.prepare("SELECT * FROM tickets WHERE id = ? AND user_id = ?").get(id, req.user.id);
  if (!ticket) return res.status(404).json({ error: "Ticket not found in your account." });
  if (ticket.status !== "waiting") return res.status(400).json({ error: "Only waiting tickets can be cancelled." });

  db.prepare("UPDATE tickets SET status = 'cancelled', completed_at = ? WHERE id = ?").run(nowIso(), id);
  const updated = db.prepare("SELECT * FROM tickets WHERE id = ?").get(id);
  res.json({ ticket: serializeTicket(updated) });
});

// =========================================================================
// Admin User & Role Management Endpoints (Admin Only)
// =========================================================================

app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
  if (req.sb) {
    const { data, error } = await req.sb
      .from("profiles")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) return res.status(400).json({ error: error.message });
    return res.json({ users: (data || []).map((p) => sbRepo.mapProfile(p, getSubscriptionInfo)) });
  }

  const rows = db.prepare("SELECT * FROM users ORDER BY id ASC").all();
  res.json({ users: rows.map(sanitizeUser) });
});

app.patch("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
  const role = req.body.role !== undefined ? String(req.body.role).trim() : undefined;
  const status = req.body.status !== undefined ? String(req.body.status).trim() : undefined;

  if (role !== undefined && !["admin", "client"].includes(role)) {
    return res.status(400).json({ error: "Role must be 'admin' or 'client'." });
  }
  if (status !== undefined && !["active", "inactive"].includes(status)) {
    return res.status(400).json({ error: "Status must be 'active' or 'inactive'." });
  }
  if (String(req.params.id) === String(req.user.id) && (role === "client" || status === "inactive")) {
    return res.status(400).json({ error: "You cannot demote or deactivate your own admin account." });
  }

  if (req.sb) {
    const patch = {};
    if (role !== undefined) patch.role = role;
    if (status !== undefined) patch.status = status;
    const { data, error } = await req.sb
      .from("profiles")
      .update(patch)
      .eq("id", req.params.id)
      .select("*")
      .single();
    if (error) return res.status(400).json({ error: error.message });
    return res.json({ user: sbRepo.mapProfile(data, getSubscriptionInfo) });
  }

  const targetId = Number(req.params.id);
  const target = db.prepare("SELECT * FROM users WHERE id = ?").get(targetId);
  if (!target) return res.status(404).json({ error: "User not found." });

  db.prepare("UPDATE users SET role = ?, status = ? WHERE id = ?").run(
    role || target.role,
    status || target.status || "active",
    targetId
  );
  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(targetId);
  res.json({ user: sanitizeUser(updated) });
});

// =========================================================================
// Public Customer Endpoints (Zero-Login)
// =========================================================================

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function buildPublicServiceFromRpc(rpcData) {
  const svc = rpcData.service;
  const estMin = Number(svc.est_service_minutes) || 15;
  const nowServing = rpcData.now_serving || null;
  const timing = sbRepo.formatRemainingTiming(nowServing, estMin);
  const waitingCount = Number(rpcData.waiting_count) || 0;
  const estWaitMinutes = nowServing
    ? timing.remainingCurrentMin + waitingCount * estMin
    : waitingCount * estMin;

  return {
    service: {
      id: svc.id,
      name: svc.name,
      slug: svc.slug,
      category: svc.category || "Other",
      description: svc.description || "",
      openTime: String(svc.open_time || "08:00").slice(0, 5),
      closeTime: String(svc.close_time || "17:00").slice(0, 5),
      estServiceMinutes: estMin,
      status: svc.status || "open"
    },
    nowServingNumber: nowServing ? Number(nowServing.ticket_number) : null,
    currentServingStartedAt: timing.startedAt,
    currentIsOvertime: Boolean(nowServing && timing.isOvertime),
    remainingCurrentMin: timing.remainingCurrentMin,
    waitingCount,
    estWaitMinutes,
    smsMode: sbRepo.buildSmsModeObject(rpcData.sms_provider, rpcData.sms_enabled, rpcData.sms_has_key)
  };
}

function buildPublicTicketFromRpc(rpcData) {
  const ticketRow = rpcData.ticket;
  const svc = rpcData.service;
  const estMin = Number(svc.est_service_minutes) || 15;
  const nowServing = rpcData.now_serving || null;
  const timing = sbRepo.formatRemainingTiming(nowServing, estMin);
  const waitingAhead = Number(rpcData.waiting_ahead) || 0;

  let aheadOfYou = 0;
  let estWaitMinutes = 0;
  if (ticketRow.status === "waiting") {
    aheadOfYou = waitingAhead + (nowServing ? 1 : 0);
    estWaitMinutes = (nowServing ? timing.remainingCurrentMin : 0) + waitingAhead * estMin;
  }

  return {
    ticket: sbRepo.mapTicket(ticketRow),
    service: {
      id: svc.id,
      name: svc.name,
      slug: svc.slug,
      category: svc.category || "Other",
      openTime: String(svc.open_time || "08:00").slice(0, 5),
      closeTime: String(svc.close_time || "17:00").slice(0, 5),
      estServiceMinutes: estMin,
      status: svc.status || "open"
    },
    nowServingNumber: nowServing ? Number(nowServing.ticket_number) : null,
    currentServingStartedAt: timing.startedAt,
    currentTargetMinutes: timing.targetMin,
    currentTimerPaused: timing.isPaused,
    currentIsOvertime: Boolean(nowServing && timing.isOvertime),
    remainingCurrentMin: timing.remainingCurrentMin,
    aheadOfYou,
    estWaitMinutes,
    smsAlertSent: Boolean(ticketRow.sms_alert_sent),
    smsMode: sbRepo.buildSmsModeObject(rpcData.sms_provider, rpcData.sms_enabled, rpcData.sms_has_key),
    latestAlerts: Array.isArray(rpcData.latest_alerts) ? rpcData.latest_alerts : []
  };
}

app.get("/api/public/services/:slug", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();

  if (isSupabaseConfigured()) {
    const anon = createAnonClient();
    const { data: rpcData, error: rpcErr } = await anon.rpc("get_public_service_status", { p_slug: slug });

    if (!rpcErr) {
      if (!rpcData) {
        return res.status(404).json({ error: "Service not found. Check your QR code or link." });
      }
      return res.json(buildPublicServiceFromRpc(rpcData));
    }

    // Graceful fallback if get_public_service_status RPC has not been applied to Supabase yet
    console.warn("[Public Service RPC] Falling back to direct query:", rpcErr.message);
    const { data: svc, error: svcErr } = await anon
      .from("services")
      .select("*, service_categories(name)")
      .eq("slug", slug)
      .maybeSingle();

    if (svcErr || !svc) {
      return res.status(404).json({ error: "Service not found. Check your QR code or link." });
    }
    const mapped = sbRepo.mapService(svc);
    return res.json({
      service: mapped,
      nowServingNumber: null,
      currentServingStartedAt: null,
      currentIsOvertime: false,
      remainingCurrentMin: 0,
      waitingCount: 0,
      estWaitMinutes: 0,
      smsMode: sbRepo.buildSmsModeObject("demo", true, false)
    });
  }

  const serviceRow = db.prepare("SELECT * FROM services WHERE slug = ?").get(slug);
  if (!serviceRow) {
    return res.status(404).json({ error: "Service not found. Check your QR code or link." });
  }

  const state = getServiceQueueState(serviceRow);
  res.json({
    service: {
      id: serviceRow.id,
      name: serviceRow.name,
      slug: serviceRow.slug,
      category: serviceRow.category,
      description: serviceRow.description,
      openTime: serviceRow.open_time,
      closeTime: serviceRow.close_time,
      estServiceMinutes: serviceRow.est_service_minutes,
      status: serviceRow.status
    },
    nowServingNumber: state.nowServing ? state.nowServing.ticketNumber : null,
    currentServingStartedAt: state.currentServingStartedAt,
    currentIsOvertime: state.isOvertime,
    remainingCurrentMin: state.remainingCurrentMin,
    waitingCount: state.waitingCount,
    estWaitMinutes: state.estWaitMinutes,
    smsMode: state.smsMode
  });
});

app.post("/api/public/services/:slug/join", async (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();
  const customerName = String(req.body.customerName || req.body.name || "").trim();
  const phone = String(req.body.phone || req.body.mobile || "").trim();

  if (!customerName || customerName.length < 2) {
    return res.status(400).json({ error: "Please enter your name." });
  }
  if (!validatePhone(phone)) {
    return res.status(400).json({ error: "Enter a valid mobile number (e.g. 0917 123 4567)." });
  }

  if (isSupabaseConfigured()) {
    const session = await resolveSession(req);
    const sbClient = (session && session.sb) ? session.sb : createAnonClient();

    const { data: svc, error: svcErr } = await sbClient
      .from("services")
      .select("*, service_categories(name)")
      .eq("slug", slug)
      .maybeSingle();

    if (svcErr || !svc) {
      return res.status(404).json({ error: "Service not found." });
    }
    if (svc.status !== "open") {
      return res.status(409).json({ error: "This queue is currently paused and not accepting new tickets." });
    }

    const { data: created, error: joinErr } = await sbClient.rpc("join_service_queue", {
      p_service_id: svc.id,
      p_customer_name: customerName,
      p_phone: phone,
      p_source: "qr",
      p_custom_est_minutes: null
    });

    if (joinErr || !created) {
      return res.status(400).json({ error: joinErr?.message || "Could not join queue." });
    }

    const { data: liveData } = await sbClient.rpc("get_public_ticket_status", { p_ticket_id: created.id });
    if (liveData) {
      return res.status(201).json(buildPublicTicketFromRpc(liveData));
    }

    // Fallback payload if get_public_ticket_status RPC is not yet installed
    return res.status(201).json({
      ticket: sbRepo.mapTicket(created),
      service: sbRepo.mapService(svc),
      nowServingNumber: null,
      currentServingStartedAt: null,
      currentTargetMinutes: Number(svc.est_service_minutes) || 15,
      currentTimerPaused: false,
      currentIsOvertime: false,
      remainingCurrentMin: 0,
      aheadOfYou: 0,
      estWaitMinutes: 0,
      smsAlertSent: false,
      smsMode: sbRepo.buildSmsModeObject("demo", true, false),
      latestAlerts: []
    });
  }

  const serviceRow = db.prepare("SELECT * FROM services WHERE slug = ?").get(slug);
  if (!serviceRow) {
    return res.status(404).json({ error: "Service not found." });
  }
  if (serviceRow.status !== "open") {
    return res.status(409).json({ error: "This queue is currently paused and not accepting new tickets." });
  }

  const nowStr = nowIso();

  const createdTicket = db.transaction(() => {
    const maxRow = db.prepare(`
      SELECT COALESCE(MAX(ticket_number), 0) AS maxNum
      FROM tickets
      WHERE service_id = ?
    `).get(serviceRow.id);

    const nextNum = maxRow.maxNum + 1;
    const result = db.prepare(`
      INSERT INTO tickets (
        service_id, ticket_number, customer_name, phone, status, sms_alert_sent,
        created_at, custom_est_minutes, extra_minutes, timer_paused, paused_elapsed_sec, source
      )
      VALUES (?, ?, ?, ?, 'waiting', 0, ?, NULL, 0, 0, 0, 'qr')
    `).run(serviceRow.id, nextNum, customerName, phone, nowStr);

    return db.prepare("SELECT * FROM tickets WHERE id = ?").get(result.lastInsertRowid);
  })();

  await evaluateQueueAlerts(serviceRow);
  const refreshedTicket = db.prepare("SELECT * FROM tickets WHERE id = ?").get(createdTicket.id);
  const liveInfo = buildPublicTicketPayload(refreshedTicket, serviceRow);
  res.status(201).json(liveInfo);
});

function buildPublicTicketPayload(ticketRow, serviceRow) {
  const nowServingRow = db.prepare(`
    SELECT * FROM tickets
    WHERE service_id = ? AND status = 'serving'
    ORDER BY ticket_number ASC
    LIMIT 1
  `).get(serviceRow.id);

  const timing = computeServingTiming(nowServingRow, serviceRow.est_service_minutes);
  const smsMode = getSmsModeForService(serviceRow.id);

  let aheadOfYou = 0;
  let estWaitMinutes = 0;

  if (ticketRow.status === "waiting") {
    const waitingAhead = db.prepare(`
      SELECT COUNT(*) AS count FROM tickets
      WHERE service_id = ? AND status = 'waiting' AND ticket_number < ?
    `).get(serviceRow.id, ticketRow.ticket_number).count;

    const idx = waitingAhead;
    aheadOfYou = idx + (nowServingRow ? 1 : 0);
    estWaitMinutes = (nowServingRow ? timing.remainingCurrentMin : 0) + (idx * serviceRow.est_service_minutes);
  }

  const latestAlerts = getLatestTicketAlerts(ticketRow.id);

  return {
    ticket: serializeTicket(ticketRow),
    service: {
      id: serviceRow.id,
      name: serviceRow.name,
      slug: serviceRow.slug,
      category: serviceRow.category,
      openTime: serviceRow.open_time,
      closeTime: serviceRow.close_time,
      estServiceMinutes: serviceRow.est_service_minutes,
      status: serviceRow.status
    },
    nowServingNumber: nowServingRow ? nowServingRow.ticket_number : null,
    currentServingStartedAt: timing.startedAt,
    currentTargetMinutes: timing.targetMin,
    currentTimerPaused: timing.isPaused,
    currentIsOvertime: Boolean(nowServingRow && timing.isOvertime),
    remainingCurrentMin: timing.remainingCurrentMin,
    aheadOfYou,
    estWaitMinutes,
    smsAlertSent: Boolean(ticketRow.sms_alert_sent),
    smsMode,
    latestAlerts
  };
}

app.get("/api/public/tickets/:ticketId", async (req, res) => {
  if (isSupabaseConfigured()) {
    const rawId = String(req.params.ticketId || "").trim();
    if (!UUID_REGEX.test(rawId)) {
      return res.status(400).json({ error: "Invalid ticket ID." });
    }
    const anon = createAnonClient();
    const { data, error } = await anon.rpc("get_public_ticket_status", { p_ticket_id: rawId });
    if (error) {
      return res.status(500).json({ error: error.message || "Could not fetch ticket status. Ensure latest Supabase SQL migration is applied." });
    }
    if (!data) {
      return res.status(404).json({ error: "Ticket not found." });
    }
    return res.json(buildPublicTicketFromRpc(data));
  }

  const ticketId = Number(req.params.ticketId);
  if (!Number.isInteger(ticketId)) {
    return res.status(400).json({ error: "Invalid ticket ID." });
  }

  const ticketRow = db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId);
  if (!ticketRow) {
    return res.status(404).json({ error: "Ticket not found." });
  }

  const serviceRow = db.prepare("SELECT * FROM services WHERE id = ?").get(ticketRow.service_id);
  if (!serviceRow) {
    return res.status(404).json({ error: "Associated service no longer exists." });
  }

  if (ticketRow.status === "waiting") {
    await evaluateQueueAlerts(serviceRow);
  }

  const refreshed = db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId);
  res.json(buildPublicTicketPayload(refreshed, serviceRow));
});

app.post("/api/public/tickets/:ticketId/leave", async (req, res) => {
  if (isSupabaseConfigured()) {
    const rawId = String(req.params.ticketId || "").trim();
    if (!UUID_REGEX.test(rawId)) {
      return res.status(400).json({ error: "Invalid ticket ID." });
    }
    const anon = createAnonClient();
    const { error: leaveErr } = await anon.rpc("leave_public_ticket", { p_ticket_id: rawId });
    if (leaveErr) {
      return res.status(400).json({ error: leaveErr.message || "Could not leave queue." });
    }
    const { data: liveData } = await anon.rpc("get_public_ticket_status", { p_ticket_id: rawId });
    if (!liveData) {
      return res.status(404).json({ error: "Ticket not found." });
    }
    return res.json(buildPublicTicketFromRpc(liveData));
  }

  const ticketId = Number(req.params.ticketId);
  if (!Number.isInteger(ticketId)) {
    return res.status(400).json({ error: "Invalid ticket ID." });
  }

  const ticketRow = db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketId);
  if (!ticketRow) {
    return res.status(404).json({ error: "Ticket not found." });
  }

  if (ticketRow.status !== "waiting") {
    return res.status(400).json({ error: `Cannot leave queue when ticket is already ${ticketRow.status}.` });
  }

  db.prepare(`
    UPDATE tickets
    SET status = 'cancelled', completed_at = ?
    WHERE id = ?
  `).run(nowIso(), ticketRow.id);

  const serviceRow = db.prepare("SELECT * FROM services WHERE id = ?").get(ticketRow.service_id);
  if (serviceRow) {
    await evaluateQueueAlerts(serviceRow);
  }
  const updated = db.prepare("SELECT * FROM tickets WHERE id = ?").get(ticketRow.id);

  res.json(buildPublicTicketPayload(updated, serviceRow));
});

// =========================================================================
// Lightweight 15-Second Background Alert Monitor (SQLite local fallback)
// =========================================================================

const alertMonitorTimer = setInterval(async () => {
  if (isSupabaseConfigured()) return;
  try {
    const activeServices = db.prepare(`
      SELECT DISTINCT s.*
      FROM services s
      JOIN tickets t ON t.service_id = s.id
      WHERE t.status = 'waiting'
    `).all();

    for (const svc of activeServices) {
      await evaluateQueueAlerts(svc);
    }
  } catch (err) {
    console.error("[Capywait Alert Monitor] Error:", err.message);
  }
}, 15000);
alertMonitorTimer.unref();

// =========================================================================
// Static Frontend Serving (public/ only)
// =========================================================================

app.use(express.static(path.join(__dirname, "public")));

app.get("/", async (req, res) => {
  const session = await resolveSession(req);
  if (session) {
    return res.redirect(session.user.role === "admin" ? "/dashboard.html" : "/client.html");
  }
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.use("/api", (req, res) => {
  res.status(404).json({ error: "API route not found." });
});

app.use((err, req, res, _next) => {
  console.error("[Capywait Server Error]:", err);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

app.listen(PORT, "0.0.0.0", () => {
  const lanIp = detectLanIp();
  console.log("");
  console.log("Capywait server is running:");
  console.log(`  Local:              http://localhost:${PORT}`);
  if (lanIp) {
    console.log(`  Phone (Same Wi-Fi): http://${lanIp}:${PORT}`);
  } else {
    console.log("  Phone (Same Wi-Fi): (No local Wi-Fi/LAN IPv4 address detected)");
  }
  console.log("");
});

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
  const plan = ["trial", "monthly", "yearly"].includes(row.subscription_plan)
    ? row.subscription_plan
    : "trial";

  const expiresAt = (plan === "monthly" || plan === "yearly")
    ? row.subscription_ends_at
    : row.trial_ends_at;

  const expiresMs = parseTimestampMs(expiresAt);
  const nowMs = Date.now();
  const isActive = Number.isFinite(expiresMs) && expiresMs > nowMs;
  const isExpired = !isActive;
  const remainingMs = isActive ? Math.max(0, expiresMs - nowMs) : 0;

  const planLabels = {
    trial: "1-Day Free Trial",
    monthly: "Pro Monthly",
    yearly: "Pro Yearly"
  };

  return {
    plan,
    planLabel: planLabels[plan] || "1-Day Free Trial",
    isActive,
    isExpired,
    expiresAt: expiresAt || null,
    trialEndsAt: row.trial_ends_at || null,
    subscriptionEndsAt: row.subscription_ends_at || null,
    remainingMs
  };
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    role: row.role,
    serviceDepartment: row.service_department,
    memberSince: row.member_since,
    notifications: Boolean(row.notifications),
    language: row.language || "English",
    darkMode: Boolean(row.dark_mode),
    subscription: getSubscriptionInfo(row),
    createdAt: row.created_at
  };
}

function requireActiveSubscription(req, res, next) {
  const subscription = getSubscriptionInfo(req.userRow);
  if (!subscription || subscription.isExpired) {
    return res.status(402).json({
      error: "Your 1-day free trial has ended. Upgrade to a Monthly or Yearly plan to continue running queues.",
      code: "SUBSCRIPTION_REQUIRED",
      subscription
    });
  }
  next();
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

function requireAuth(req, res, next) {
  const userRow = getSessionUser(req);
  if (!userRow) {
    return res.status(401).json({ error: "Authentication required." });
  }
  req.userRow = userRow;
  req.user = sanitizeUser(userRow);
  next();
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
  res.status(200).json({ ok: true });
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
// Server-side Auth Guard for Protected Admin Pages
// =========================================================================
const PROTECTED_PAGES = new Set([
  "/dashboard.html",
  "/create-service.html",
  "/services.html",
  "/history.html",
  "/billing.html",
  "/profile.html",
  "/settings.html"
]);

app.use((req, res, next) => {
  if (req.method === "GET" && PROTECTED_PAGES.has(req.path)) {
    const user = getSessionUser(req);
    if (!user) {
      return res.redirect("/index.html");
    }
  }
  next();
});

// =========================================================================
// Auth Endpoints
// =========================================================================

app.post("/api/auth/register", (req, res) => {
  const fullName = String(req.body.fullName || req.body.name || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const role = String(req.body.role || "Owner").trim() || "Owner";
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
      full_name, email, password_hash, role, service_department, member_since,
      subscription_plan, trial_ends_at, subscription_ends_at, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, 'trial', ?, NULL, ?)
  `).run(fullName, email, passwordHash, role, serviceDepartment, memberSince, trialEndsAt, createdNow);

  db.prepare(`
    INSERT OR IGNORE INTO sms_settings (user_id, provider, api_key, sender_name, enabled, updated_at)
    VALUES (?, 'demo', '', 'CAPYWAIT', 1, ?)
  `).run(result.lastInsertRowid, createdNow);

  const userRow = db.prepare("SELECT * FROM users WHERE id = ?").get(result.lastInsertRowid);
  createSession(req, res, userRow.id, false);

  res.status(201).json({ user: sanitizeUser(userRow) });
});

app.post("/api/auth/login", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const remember = Boolean(req.body.remember);

  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters." });
  }

  const userRow = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!userRow || !bcrypt.compareSync(password, userRow.password_hash)) {
    return res.status(401).json({ error: "Incorrect email or password." });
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
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/"
  });
  res.json({ ok: true });
});

app.post("/api/auth/forgot-password", (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const step = req.body.step || "";
  const code = String(req.body.code || "").trim();
  const newPassword = String(req.body.newPassword || req.body.password || "");

  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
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

app.get("/api/auth/me", (req, res) => {
  const userRow = getSessionUser(req);
  if (!userRow) {
    return res.status(401).json({ error: "Not authenticated." });
  }
  res.json({ user: sanitizeUser(userRow) });
});

// =========================================================================
// Profile, Settings, SMS Settings & Notifications (Authenticated)
// =========================================================================

app.get("/api/profile", requireAuth, (req, res) => {
  res.json({ profile: req.user });
});

app.patch("/api/profile", requireAuth, (req, res) => {
  const fullName = req.body.fullName !== undefined ? String(req.body.fullName).trim() : req.user.fullName;
  const email = req.body.email !== undefined ? String(req.body.email).trim().toLowerCase() : req.user.email;
  const serviceDepartment = req.body.serviceDepartment !== undefined
    ? String(req.body.serviceDepartment).trim()
    : req.body.service !== undefined
      ? String(req.body.service).trim()
      : req.user.serviceDepartment;
  const role = req.body.role !== undefined ? String(req.body.role).trim() : req.user.role;

  if (!fullName) {
    return res.status(400).json({ error: "Full name cannot be empty." });
  }
  if (!validateEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }

  const conflict = db.prepare("SELECT id FROM users WHERE email = ? AND id != ?").get(email, req.user.id);
  if (conflict) {
    return res.status(409).json({ error: "Another account is already using that email." });
  }

  db.prepare(`
    UPDATE users
    SET full_name = ?, email = ?, service_department = ?, role = ?
    WHERE id = ?
  `).run(fullName, email, serviceDepartment, role || "Owner", req.user.id);

  const updated = db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id);
  res.json({ profile: sanitizeUser(updated), user: sanitizeUser(updated) });
});

app.post("/api/profile/password", requireAuth, (req, res) => {
  const currentPassword = String(req.body.currentPassword || "");
  const newPassword = String(req.body.newPassword || "");

  if (!currentPassword) {
    return res.status(400).json({ error: "Enter your current password." });
  }
  if (!bcrypt.compareSync(currentPassword, req.userRow.password_hash)) {
    return res.status(400).json({ error: "Current password is incorrect." });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: "New password must be at least 6 characters." });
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

app.patch("/api/settings", requireAuth, (req, res) => {
  const notifications = req.body.notifications !== undefined
    ? (req.body.notifications ? 1 : 0)
    : (req.user.notifications ? 1 : 0);

  const allowedLangs = new Set(["English", "Filipino", "Cebuano"]);
  const language = req.body.language !== undefined
    ? (allowedLangs.has(req.body.language) ? req.body.language : req.user.language)
    : req.user.language;

  const darkMode = req.body.darkMode !== undefined
    ? (req.body.darkMode ? 1 : 0)
    : (req.user.darkMode ? 1 : 0);

  db.prepare(`
    UPDATE users
    SET notifications = ?, language = ?, dark_mode = ?
    WHERE id = ?
  `).run(notifications, language, darkMode, req.user.id);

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

app.get("/api/sms-settings", requireAuth, (req, res) => {
  res.json(getSanitizedSmsSettings(req.user.id));
});

app.patch("/api/sms-settings", requireAuth, (req, res) => {
  const { provider, apiKey, senderName, enabled, clearApiKey } = req.body || {};
  if (provider !== undefined && !["demo", "textbee", "semaphore"].includes(String(provider).toLowerCase())) {
    return res.status(400).json({ error: "Provider must be 'demo', 'textbee', or 'semaphore'." });
  }
  const updated = saveSmsSettings(req.user.id, { provider, apiKey, senderName, enabled, clearApiKey });
  res.json(updated);
});

app.post("/api/sms-settings/test", requireAuth, async (req, res) => {
  const phone = String(req.body.phone || "").trim();
  if (!phone) {
    return res.status(400).json({ error: "Enter a mobile number to receive the test SMS." });
  }
  const result = await sendTestSms(req.user.id, phone, {
    provider: req.body.provider,
    apiKey: req.body.apiKey,
    senderName: req.body.senderName
  });
  res.status(result.ok ? 200 : 400).json(result);
});

app.get("/api/notifications", requireAuth, (req, res) => {
  const smsRows = db.prepare(`
    SELECT l.id, l.service_id, l.ticket_id, l.phone, l.alert_type, l.message, l.provider, l.status, l.delivery_status, l.error_detail, l.created_at,
           s.name AS service_name, t.ticket_number, t.customer_name
    FROM sms_logs l
    JOIN services s ON s.id = l.service_id
    LEFT JOIN tickets t ON t.id = l.ticket_id
    WHERE s.user_id = ?
    ORDER BY l.id DESC
    LIMIT 15
  `).all(req.user.id);

  const recentTickets = db.prepare(`
    SELECT t.id, t.service_id, t.ticket_number, t.customer_name, t.status, t.created_at, t.called_at, t.started_at, t.completed_at,
           s.name AS service_name
    FROM tickets t
    JOIN services s ON s.id = t.service_id
    WHERE s.user_id = ? AND t.status IN ('waiting', 'serving', 'skipped', 'cancelled')
    ORDER BY t.id DESC
    LIMIT 10
  `).all(req.user.id);

  const alertLabels = {
    five_min_warning: "~5 Min Alert",
    you_are_next: "You're Next Alert",
    your_turn: "Your Turn Alert",
    manual_ping: "Manual Notify",
    test_sms: "Test SMS"
  };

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

app.get("/api/services", requireAuth, (req, res) => {
  const rows = db.prepare(`
    SELECT * FROM services
    WHERE user_id = ?
    ORDER BY id ASC
  `).all(req.user.id);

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

app.post("/api/services", requireAuth, requireActiveSubscription, (req, res) => {
  const name = String(req.body.name || "").trim();
  const category = String(req.body.category || "").trim();
  const description = String(req.body.description || "").trim();
  const openTime = String(req.body.openTime || "08:00").trim();
  const closeTime = String(req.body.closeTime || "17:00").trim();
  const estServiceMinutes = Number(req.body.estServiceMinutes);

  if (!name) {
    return res.status(400).json({ error: "Service name is required." });
  }
  if (!category) {
    return res.status(400).json({ error: "Please select a category." });
  }
  if (!description) {
    return res.status(400).json({ error: "Description is required." });
  }
  if (description.length > 200) {
    return res.status(400).json({ error: "Description must be 200 characters or fewer." });
  }
  if (!/^\d{2}:\d{2}$/.test(openTime) || !/^\d{2}:\d{2}$/.test(closeTime)) {
    return res.status(400).json({ error: "Invalid operating hours format." });
  }
  if (closeTime <= openTime) {
    return res.status(400).json({ error: "Close time must be later than open time." });
  }
  if (!Number.isFinite(estServiceMinutes) || estServiceMinutes < 1 || estServiceMinutes > 240) {
    return res.status(400).json({ error: "Estimated service time must be between 1 and 240 minutes." });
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
  const row = db.prepare("SELECT * FROM services WHERE id = ? AND user_id = ?").get(id, req.user.id);
  if (!row) {
    res.status(404).json({ error: "Service not found." });
    return null;
  }
  return row;
}

app.get("/api/services/:id", requireAuth, async (req, res) => {
  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;
  await evaluateQueueAlerts(serviceRow);
  res.json(getServiceQueueState(serviceRow));
});

app.patch("/api/services/:id", requireAuth, (req, res) => {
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

app.delete("/api/services/:id", requireAuth, (req, res) => {
  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;
  db.prepare("DELETE FROM services WHERE id = ?").run(serviceRow.id);
  res.json({ ok: true });
});

app.post("/api/services/:id/call-next", requireAuth, requireActiveSubscription, async (req, res) => {
  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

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

app.patch("/api/services/:id/current-time", requireAuth, async (req, res) => {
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

app.post("/api/services/:id/walkin", requireAuth, requireActiveSubscription, async (req, res) => {
  const serviceRow = getOwnedServiceOr404(req, res);
  if (!serviceRow) return;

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

app.post("/api/services/:id/mark-done", requireAuth, async (req, res) => {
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

app.post("/api/services/:id/skip", requireAuth, async (req, res) => {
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

app.post("/api/services/:id/notify-next", requireAuth, async (req, res) => {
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

app.get("/api/history", requireAuth, (req, res) => {
  const serviceId = req.query.serviceId ? Number(req.query.serviceId) : null;
  const status = String(req.query.status || "").trim();
  const search = String(req.query.search || "").trim().toLowerCase();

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
    WHERE s.user_id = ?
  `;
  const params = [req.user.id];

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

app.get("/api/billing", requireAuth, (req, res) => {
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

app.post("/api/billing/subscribe", requireAuth, (req, res) => {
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

app.post("/api/billing/demo-state", requireAuth, (req, res) => {
  const mode = String(req.body.mode || "").trim().toLowerCase();
  const allowed = new Set(["fresh_trial", "expired_trial", "pro_monthly", "pro_yearly"]);
  if (!allowed.has(mode)) {
    return res.status(400).json({ error: "Invalid demo mode. Use fresh_trial, expired_trial, pro_monthly, or pro_yearly." });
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

app.post("/api/support", (req, res) => {
  const sessionUser = getSessionUser(req);
  const name = String(req.body.name || (sessionUser ? sessionUser.full_name : "")).trim();
  const email = String(req.body.email || (sessionUser ? sessionUser.email : "")).trim().toLowerCase();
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

  const createdAt = nowIso();

  const created = db.transaction(() => {
    const maxRow = db.prepare("SELECT COALESCE(MAX(id), 0) AS maxId FROM support_tickets").get();
    const ticketCode = `SUP-${1001 + maxRow.maxId}`;
    const result = db.prepare(`
      INSERT INTO support_tickets (ticket_code, user_id, name, email, category, subject, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(ticketCode, sessionUser ? sessionUser.id : null, name, email, category, subject, message, createdAt);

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

app.get("/api/support/mine", requireAuth, (req, res) => {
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

// =========================================================================
// Public Customer Endpoints (Zero-Login)
// =========================================================================

app.get("/api/public/services/:slug", (req, res) => {
  const slug = String(req.params.slug || "").trim().toLowerCase();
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
  const serviceRow = db.prepare("SELECT * FROM services WHERE slug = ?").get(slug);
  if (!serviceRow) {
    return res.status(404).json({ error: "Service not found." });
  }
  if (serviceRow.status !== "open") {
    return res.status(409).json({ error: "This queue is currently paused and not accepting new tickets." });
  }

  const customerName = String(req.body.customerName || req.body.name || "").trim();
  const phone = String(req.body.phone || req.body.mobile || "").trim();

  if (!customerName || customerName.length < 2) {
    return res.status(400).json({ error: "Please enter your name." });
  }
  if (!validatePhone(phone)) {
    return res.status(400).json({ error: "Enter a valid mobile number (e.g. 0917 123 4567)." });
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
// Lightweight 15-Second Background Alert Monitor
// =========================================================================

const alertMonitorTimer = setInterval(async () => {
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

app.get("/", (req, res) => {
  const user = getSessionUser(req);
  if (user) {
    return res.redirect("/dashboard.html");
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

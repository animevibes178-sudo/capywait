require("dotenv").config();
const { db, nowIso } = require("./db");

/**
 * Strip emojis, curly quotes, and non-GSM-7 characters so SMS carriers
 * transmit every alert as a single 160-character GSM-7 segment.
 */
function toGsm7Ascii(text) {
  return String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalize Philippine mobile numbers cleanly to E.164 (+639XXXXXXXXX).
 * Preserves valid international numbers starting with +.
 */
function normalizePhPhone(phone) {
  const raw = String(phone || "").trim();
  if (!raw) return "";
  const cleaned = raw.replace(/[\s\-()]/g, "");
  const digits = cleaned.replace(/[^0-9]/g, "");

  if (/^09\d{9}$/.test(digits)) {
    return `+63${digits.slice(1)}`;
  }
  if (/^639\d{9}$/.test(digits)) {
    return `+${digits}`;
  }
  if (/^9\d{9}$/.test(digits)) {
    return `+63${digits}`;
  }
  if (/^\+[1-9]\d{9,14}$/.test(cleaned)) {
    return cleaned;
  }
  return cleaned || raw;
}

function maskApiKey(key) {
  const k = String(key || "").trim();
  if (!k) return "";
  if (k.length <= 4) return "••••";
  return `••••••••${k.slice(-4)}`;
}

function getEnvFallbackConfig() {
  const envProvider = String(process.env.SMS_PROVIDER || "demo").trim().toLowerCase();
  let apiKey = "";
  if (envProvider === "textbee") apiKey = String(process.env.TEXTBEE_API_KEY || "").trim();
  if (envProvider === "semaphore") apiKey = String(process.env.SEMAPHORE_API_KEY || "").trim();
  return {
    provider: ["demo", "textbee", "semaphore"].includes(envProvider) ? envProvider : "demo",
    apiKey,
    senderName: String(process.env.SEMAPHORE_SENDER_NAME || "CAPYWAIT").trim() || "CAPYWAIT",
    enabled: true,
    fromEnv: Boolean(envProvider !== "demo" && apiKey)
  };
}

function getRawSmsConfigForUser(userId) {
  const row = userId
    ? db.prepare("SELECT * FROM sms_settings WHERE user_id = ?").get(userId)
    : db.prepare("SELECT * FROM sms_settings ORDER BY id ASC LIMIT 1").get();

  const envCfg = getEnvFallbackConfig();

  if (!row) {
    return {
      provider: envCfg.provider,
      apiKey: envCfg.apiKey,
      senderName: envCfg.senderName,
      enabled: envCfg.enabled,
      usingEnvFallback: envCfg.fromEnv
    };
  }

  const dbProvider = ["demo", "textbee", "semaphore"].includes(row.provider) ? row.provider : "demo";
  const dbKey = String(row.api_key || "").trim();

  // Fall back to .env only if DB is still on demo with empty key and .env has a configured live provider
  if (dbProvider === "demo" && !dbKey && envCfg.fromEnv) {
    return {
      provider: envCfg.provider,
      apiKey: envCfg.apiKey,
      senderName: envCfg.senderName,
      enabled: Boolean(row.enabled),
      usingEnvFallback: true
    };
  }

  // Or if DB picked textbee/semaphore without a DB key, fall back to matching .env key if set
  let effectiveKey = dbKey;
  if (!effectiveKey && dbProvider === "textbee") {
    effectiveKey = String(process.env.TEXTBEE_API_KEY || "").trim();
  } else if (!effectiveKey && dbProvider === "semaphore") {
    effectiveKey = String(process.env.SEMAPHORE_API_KEY || "").trim();
  }

  return {
    provider: dbProvider,
    apiKey: effectiveKey,
    senderName: String(row.sender_name || "CAPYWAIT").trim() || "CAPYWAIT",
    enabled: Boolean(row.enabled),
    usingEnvFallback: Boolean(!dbKey && effectiveKey)
  };
}

function getSanitizedSmsSettings(userId) {
  const cfg = getRawSmsConfigForUser(userId);
  return {
    provider: cfg.provider,
    hasApiKey: Boolean(cfg.apiKey),
    maskedApiKey: maskApiKey(cfg.apiKey),
    senderName: cfg.senderName,
    enabled: cfg.enabled,
    usingEnvFallback: cfg.usingEnvFallback,
    isRealSms: Boolean(cfg.enabled && cfg.provider !== "demo" && cfg.apiKey)
  };
}

function getSmsModeForService(serviceId) {
  const svc = db.prepare("SELECT user_id FROM services WHERE id = ?").get(serviceId);
  const cfg = getRawSmsConfigForUser(svc ? svc.user_id : null);
  const isRealSms = Boolean(cfg.enabled && cfg.provider !== "demo" && cfg.apiKey);
  const labelMap = {
    demo: "Demo Mode",
    textbee: isRealSms ? "TextBee Live" : "TextBee (No Key)",
    semaphore: isRealSms ? "Semaphore Live" : "Semaphore (No Key)"
  };
  return {
    provider: isRealSms ? cfg.provider : "demo",
    configuredProvider: cfg.provider,
    isRealSms,
    label: labelMap[cfg.provider] || "Demo Mode"
  };
}

function saveSmsSettings(userId, patch = {}) {
  const existing = db.prepare("SELECT * FROM sms_settings WHERE user_id = ?").get(userId);
  const allowed = new Set(["demo", "textbee", "semaphore"]);

  const provider = patch.provider !== undefined && allowed.has(String(patch.provider).trim().toLowerCase())
    ? String(patch.provider).trim().toLowerCase()
    : (existing ? existing.provider : "demo");

  let apiKey = existing ? existing.api_key : "";
  if (patch.clearApiKey) {
    apiKey = "";
  } else if (patch.apiKey !== undefined && String(patch.apiKey).trim() !== "") {
    apiKey = String(patch.apiKey).trim();
  }

  const senderName = patch.senderName !== undefined
    ? (String(patch.senderName).trim().slice(0, 11) || "CAPYWAIT")
    : (existing ? existing.sender_name : "CAPYWAIT");

  const enabled = patch.enabled !== undefined
    ? (patch.enabled ? 1 : 0)
    : (existing ? existing.enabled : 1);

  const updatedAt = nowIso();

  if (existing) {
    db.prepare(`
      UPDATE sms_settings
      SET provider = ?, api_key = ?, sender_name = ?, enabled = ?, updated_at = ?
      WHERE user_id = ?
    `).run(provider, apiKey, senderName, enabled, updatedAt, userId);
  } else {
    db.prepare(`
      INSERT INTO sms_settings (user_id, provider, api_key, sender_name, enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(userId, provider, apiKey, senderName, enabled, updatedAt);
  }

  return getSanitizedSmsSettings(userId);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function dispatchExternalSms({ provider, apiKey, senderName, normalizedPhone, cleanMessage }) {
  if (provider === "textbee") {
    if (!apiKey) {
      return { deliveryStatus: "failed", errorDetail: "TextBee API key is missing." };
    }
    const attemptSend = async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const res = await fetch("https://api.textbee.dev/api/v1/gateway/send-sms", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey
          },
          body: JSON.stringify({
            recipients: [normalizedPhone],
            message: cleanMessage
          }),
          signal: controller.signal
        });
        const bodyText = await res.text().catch(() => "");
        return { ok: res.ok, status: res.status, bodyText };
      } finally {
        clearTimeout(timeout);
      }
    };

    try {
      let result = await attemptSend();
      // Retry 429 once after 2 seconds
      if (result.status === 429) {
        await sleep(2000);
        result = await attemptSend();
      }
      if (result.ok) {
        return { deliveryStatus: "sent", errorDetail: null };
      }
      if (result.status === 401 || result.status === 403) {
        return { deliveryStatus: "failed", errorDetail: "TextBee rejected the API key (HTTP 401/403). Check your key in Settings." };
      }
      if (result.status === 400) {
        return { deliveryStatus: "failed", errorDetail: `TextBee rejected request (HTTP 400): ${result.bodyText.slice(0, 160) || "Check phone format or linked device."}` };
      }
      if (result.status === 429) {
        return { deliveryStatus: "failed", errorDetail: "TextBee rate limit exceeded (HTTP 429). Try again in a moment." };
      }
      return { deliveryStatus: "failed", errorDetail: `TextBee error (HTTP ${result.status}): ${result.bodyText.slice(0, 160)}` };
    } catch (err) {
      return { deliveryStatus: "failed", errorDetail: `TextBee connection error: ${err.message}` };
    }
  }

  if (provider === "semaphore") {
    if (!apiKey) {
      return { deliveryStatus: "failed", errorDetail: "Semaphore API key is missing." };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const payload = {
        apikey: apiKey,
        number: normalizedPhone,
        message: cleanMessage
      };
      if (senderName) payload.sendername = senderName;

      const res = await fetch("https://api.semaphore.co/api/v4/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const bodyText = await res.text().catch(() => "");
      if (res.ok) {
        return { deliveryStatus: "sent", errorDetail: null };
      }
      return { deliveryStatus: "failed", errorDetail: `Semaphore error (HTTP ${res.status}): ${bodyText.slice(0, 160)}` };
    } catch (err) {
      return { deliveryStatus: "failed", errorDetail: `Semaphore connection error: ${err.message}` };
    } finally {
      clearTimeout(timeout);
    }
  }

  return { deliveryStatus: "demo", errorDetail: null };
}

function hasAlertBeenSent(ticketId, alertType) {
  if (!ticketId || !alertType) return false;
  const row = db.prepare(`
    SELECT 1 FROM sms_logs
    WHERE ticket_id = ? AND alert_type = ?
    LIMIT 1
  `).get(ticketId, alertType);
  return Boolean(row);
}

/**
 * Send and persist an alert for a ticket.
 * Never throws or crashes queue flow if external SMS gateway is offline.
 */
async function sendSmsAlert(serviceId, ticketId, phone, message, options = {}) {
  const alertType = options.alertType || "general";
  const allowDuplicate = Boolean(options.allowDuplicate);

  if (!allowDuplicate && ticketId && hasAlertBeenSent(ticketId, alertType)) {
    return null;
  }

  const cleanMessage = toGsm7Ascii(message);
  const normalizedPhone = normalizePhPhone(phone);

  const svc = db.prepare("SELECT user_id FROM services WHERE id = ?").get(serviceId);
  const cfg = getRawSmsConfigForUser(svc ? svc.user_id : null);

  let providerUsed = "demo";
  let deliveryStatus = "demo";
  let errorDetail = null;

  if (cfg.enabled && cfg.provider !== "demo" && cfg.apiKey && normalizedPhone) {
    providerUsed = cfg.provider;
    const outcome = await dispatchExternalSms({
      provider: cfg.provider,
      apiKey: cfg.apiKey,
      senderName: cfg.senderName,
      normalizedPhone,
      cleanMessage
    });
    deliveryStatus = outcome.deliveryStatus;
    errorDetail = outcome.errorDetail;
  } else if (cfg.enabled && cfg.provider !== "demo" && !normalizedPhone) {
    providerUsed = "demo";
    deliveryStatus = "demo";
    errorDetail = "Walk-in ticket has no mobile number; skipped external SMS.";
  }

  const legacyStatus = deliveryStatus === "failed" ? "failed" : "sent";
  const createdAt = nowIso();

  const result = db.prepare(`
    INSERT INTO sms_logs (service_id, ticket_id, phone, alert_type, message, provider, status, delivery_status, error_detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    serviceId,
    ticketId || null,
    normalizedPhone || "Walk-in",
    alertType,
    cleanMessage,
    providerUsed,
    legacyStatus,
    deliveryStatus,
    errorDetail,
    createdAt
  );

  if (ticketId) {
    db.prepare("UPDATE tickets SET sms_alert_sent = 1 WHERE id = ?").run(ticketId);
  }

  console.log(`[Capywait SMS][${providerUsed}][${deliveryStatus}][${alertType}] -> ${normalizedPhone || "walk-in"}: ${cleanMessage}${errorDetail ? ` (${errorDetail})` : ""}`);

  return {
    id: Number(result.lastInsertRowid),
    serviceId,
    ticketId,
    phone: normalizedPhone || "Walk-in",
    alertType,
    message: cleanMessage,
    provider: providerUsed,
    status: legacyStatus,
    deliveryStatus,
    errorDetail,
    createdAt
  };
}

/**
 * Send a direct test SMS from Settings without altering any queue ticket.
 */
async function sendTestSms(userId, phone, configOverride = {}) {
  const normalizedPhone = normalizePhPhone(phone);
  if (!normalizedPhone || normalizedPhone.replace(/[^0-9]/g, "").length < 10) {
    return {
      ok: false,
      provider: "demo",
      deliveryStatus: "failed",
      phone: normalizedPhone,
      errorDetail: "Enter a valid mobile number (e.g. 0917 123 4567)."
    };
  }

  const savedCfg = getRawSmsConfigForUser(userId);
  const provider = configOverride.provider || savedCfg.provider;
  const apiKey = (configOverride.apiKey && String(configOverride.apiKey).trim())
    ? String(configOverride.apiKey).trim()
    : savedCfg.apiKey;
  const senderName = configOverride.senderName !== undefined
    ? String(configOverride.senderName).trim()
    : savedCfg.senderName;

  const cleanMessage = toGsm7Ascii("Capywait Test SMS: Your real SMS gateway is connected and ready to alert waiting customers!");

  if (provider === "demo") {
    return {
      ok: true,
      provider: "demo",
      deliveryStatus: "demo",
      phone: normalizedPhone,
      message: cleanMessage,
      errorDetail: null,
      note: "Demo Mode active (simulated in-app only). Switch to TextBee or Semaphore to send real carrier SMS."
    };
  }

  const outcome = await dispatchExternalSms({
    provider,
    apiKey,
    senderName,
    normalizedPhone,
    cleanMessage
  });

  // Also log test SMS to first owned service if available for visibility in Notifications
  const firstSvc = db.prepare("SELECT id FROM services WHERE user_id = ? ORDER BY id ASC LIMIT 1").get(userId);
  if (firstSvc) {
    db.prepare(`
      INSERT INTO sms_logs (service_id, ticket_id, phone, alert_type, message, provider, status, delivery_status, error_detail, created_at)
      VALUES (?, NULL, ?, 'test_sms', ?, ?, ?, ?, ?, ?)
    `).run(
      firstSvc.id,
      normalizedPhone,
      cleanMessage,
      provider,
      outcome.deliveryStatus === "failed" ? "failed" : "sent",
      outcome.deliveryStatus,
      outcome.errorDetail,
      nowIso()
    );
  }

  return {
    ok: outcome.deliveryStatus === "sent",
    provider,
    deliveryStatus: outcome.deliveryStatus,
    phone: normalizedPhone,
    message: cleanMessage,
    errorDetail: outcome.errorDetail
  };
}

module.exports = {
  toGsm7Ascii,
  normalizePhPhone,
  maskApiKey,
  hasAlertBeenSent,
  getSanitizedSmsSettings,
  getSmsModeForService,
  saveSmsSettings,
  dispatchExternalSms,
  sendSmsAlert,
  sendTestSms
};

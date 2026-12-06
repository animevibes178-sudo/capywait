const crypto = require("crypto");
const { createAnonClient, createUserClient } = require("./supabase-client");
const { toGsm7Ascii, normalizePhPhone, maskApiKey, dispatchExternalSms } = require("./sms");

function formatRemainingTiming(nowServing, estServiceMinutes) {
  if (!nowServing) {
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
  const baseMin = nowServing.custom_est_minutes !== null && nowServing.custom_est_minutes !== undefined
    ? Number(nowServing.custom_est_minutes)
    : Number(estServiceMinutes);
  const extraMin = Number(nowServing.extra_minutes) || 0;
  const targetMin = Math.max(1, baseMin + extraMin);
  const isPaused = Boolean(nowServing.timer_paused);
  const pausedElapsedSec = Math.max(0, Number(nowServing.paused_elapsed_sec) || 0);
  const startedAt = nowServing.started_at || nowServing.called_at || nowServing.created_at;

  let elapsedSec = pausedElapsedSec;
  if (!isPaused && startedAt) {
    const ms = Date.parse(startedAt);
    if (Number.isFinite(ms)) {
      elapsedSec = pausedElapsedSec + Math.max(0, Math.floor((Date.now() - ms) / 1000));
    }
  }

  const remainingSec = targetMin * 60 - elapsedSec;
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

function mapProfile(row, getSubscriptionInfo) {
  if (!row) return null;
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    role: row.role || "client",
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

function mapService(row) {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    slug: row.slug,
    category: row.service_categories?.name || row.category || "Other",
    categoryId: row.category_id,
    description: row.description,
    openTime: String(row.open_time || "08:00").slice(0, 5),
    closeTime: String(row.close_time || "17:00").slice(0, 5),
    estServiceMinutes: Number(row.est_service_minutes) || 15,
    status: row.status || "open",
    createdAt: row.created_at
  };
}

function mapTicket(row) {
  if (!row) return null;
  return {
    id: row.id,
    serviceId: row.service_id,
    userId: row.user_id || null,
    ticketNumber: Number(row.ticket_number),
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

function buildSmsModeObject(provider, enabled, hasKey) {
  const p = ["demo", "textbee", "semaphore"].includes(provider) ? provider : "demo";
  const isRealSms = Boolean(enabled && p !== "demo" && hasKey);
  const labelMap = {
    demo: "Demo Mode",
    textbee: isRealSms ? "TextBee Live" : "TextBee (No Key)",
    semaphore: isRealSms ? "Semaphore Live" : "Semaphore (No Key)"
  };
  return {
    provider: isRealSms ? p : "demo",
    configuredProvider: p,
    isRealSms,
    label: labelMap[p] || "Demo Mode"
  };
}

async function getProfileByToken(accessToken) {
  const sb = createUserClient(accessToken);
  if (!sb) {
    return {
      ok: false,
      reason: "not_configured",
      error: "Supabase is not configured on this server."
    };
  }

  // 1) Verify the JWT directly with Supabase Auth
  const { data: userData, error: authErr } = await sb.auth.getUser(accessToken);
  if (authErr || !userData?.user) {
    const detail = authErr?.message || "Invalid or expired Supabase session.";
    console.error("[Supabase Auth] getUser failed:", detail);
    return {
      ok: false,
      reason: "invalid_session",
      error: detail
    };
  }

  const authUser = userData.user;

  // 2) Fetch the matching profile row from public.profiles
  let { data: profile, error: profErr } = await sb
    .from("profiles")
    .select("*")
    .eq("id", authUser.id)
    .maybeSingle();

  if (profErr) {
    console.error(
      `[Supabase Profile] Error fetching public.profiles for ${authUser.email} (${authUser.id}):`,
      profErr.code,
      profErr.message,
      profErr.details || ""
    );
    return {
      ok: false,
      reason: "profile_error",
      authUser,
      error: `Failed to load profile from public.profiles (${profErr.code || "DB_ERROR"}): ${profErr.message}`
    };
  }

  // 3) Auto-create missing profile row if user was created before trigger ran
  if (!profile) {
    console.warn(`[Supabase Profile] Missing public.profiles row for ${authUser.email} (${authUser.id}). Attempting auto-create...`);
    const fallbackFullName = String(
      authUser.user_metadata?.full_name ||
      authUser.user_metadata?.name ||
      (authUser.email ? authUser.email.split("@")[0] : "User")
    ).trim();
    const memberSince = new Date().toLocaleDateString("en-US", { month: "long", year: "numeric" });
    const trialEndsAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const { data: inserted, error: insertErr } = await sb
      .from("profiles")
      .insert({
        id: authUser.id,
        full_name: fallbackFullName,
        email: String(authUser.email || "").toLowerCase(),
        role: "client",
        status: "active",
        member_since: memberSince,
        subscription_plan: "trial",
        trial_ends_at: trialEndsAt
      })
      .select("*")
      .maybeSingle();

    if (!insertErr && inserted) {
      profile = inserted;
    } else {
      console.warn(
        `[Supabase Profile] Could not auto-create public.profiles row for ${authUser.email}:`,
        insertErr?.message || "Unknown RLS/insert error"
      );
      const inferredRole = authUser.user_metadata?.role === "admin" ? "admin" : "client";
      profile = {
        id: authUser.id,
        full_name: fallbackFullName,
        email: String(authUser.email || "").toLowerCase(),
        role: inferredRole,
        status: "active",
        service_department: "",
        member_since: memberSince,
        notifications: true,
        language: "English",
        dark_mode: false,
        subscription_plan: "trial",
        trial_ends_at: trialEndsAt,
        subscription_ends_at: null,
        created_at: authUser.created_at || new Date().toISOString()
      };
    }
  }

  return { ok: true, sb, authUser, profile };
}

async function resolveCategoryId(sb, categoryName) {
  const clean = String(categoryName || "Other").trim();
  const { data } = await sb
    .from("service_categories")
    .select("id")
    .eq("name", clean)
    .maybeSingle();
  if (data?.id) return data.id;

  const { data: fallback } = await sb
    .from("service_categories")
    .select("id")
    .eq("name", "Other")
    .maybeSingle();
  return fallback?.id || null;
}

async function getRawSmsSettings(sb, userId) {
  const { data: row } = await sb
    .from("sms_settings")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  const envProvider = String(process.env.SMS_PROVIDER || "demo").trim().toLowerCase();
  const envKey = envProvider === "textbee"
    ? String(process.env.TEXTBEE_API_KEY || "").trim()
    : envProvider === "semaphore"
      ? String(process.env.SEMAPHORE_API_KEY || "").trim()
      : "";

  if (!row) {
    return {
      provider: ["demo", "textbee", "semaphore"].includes(envProvider) ? envProvider : "demo",
      apiKey: envKey,
      senderName: String(process.env.SEMAPHORE_SENDER_NAME || "CAPYWAIT").trim() || "CAPYWAIT",
      enabled: true,
      usingEnvFallback: Boolean(envProvider !== "demo" && envKey)
    };
  }

  const dbProvider = ["demo", "textbee", "semaphore"].includes(row.provider) ? row.provider : "demo";
  const dbKey = String(row.api_key || "").trim();
  let effectiveKey = dbKey;
  if (!effectiveKey && dbProvider === "textbee") effectiveKey = String(process.env.TEXTBEE_API_KEY || "").trim();
  if (!effectiveKey && dbProvider === "semaphore") effectiveKey = String(process.env.SEMAPHORE_API_KEY || "").trim();

  return {
    provider: dbProvider,
    apiKey: effectiveKey,
    senderName: String(row.sender_name || "CAPYWAIT").trim() || "CAPYWAIT",
    enabled: Boolean(row.enabled),
    usingEnvFallback: Boolean(!dbKey && effectiveKey)
  };
}

async function getSanitizedSmsSettings(sb, userId) {
  const cfg = await getRawSmsSettings(sb, userId);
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

async function saveSmsSettings(sb, userId, patch = {}) {
  const { data: existing } = await sb
    .from("sms_settings")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  const allowed = new Set(["demo", "textbee", "semaphore"]);
  const provider = patch.provider !== undefined && allowed.has(String(patch.provider).trim().toLowerCase())
    ? String(patch.provider).trim().toLowerCase()
    : (existing ? existing.provider : "demo");

  let apiKey = existing ? existing.api_key : "";
  if (patch.clearApiKey) apiKey = "";
  else if (patch.apiKey !== undefined && String(patch.apiKey).trim() !== "") {
    apiKey = String(patch.apiKey).trim();
  }

  const senderName = patch.senderName !== undefined
    ? (String(patch.senderName).trim().slice(0, 11) || "CAPYWAIT")
    : (existing ? existing.sender_name : "CAPYWAIT");

  const enabled = patch.enabled !== undefined
    ? Boolean(patch.enabled)
    : (existing ? Boolean(existing.enabled) : true);

  const { error } = await sb
    .from("sms_settings")
    .upsert({
      user_id: userId,
      provider,
      api_key: apiKey,
      sender_name: senderName,
      enabled,
      updated_at: new Date().toISOString()
    }, { onConflict: "user_id" });

  if (error) throw new Error(error.message || "Could not save SMS settings.");
  return getSanitizedSmsSettings(sb, userId);
}

async function sendAlert(sb, serviceRow, ticketRow, message, options = {}) {
  const alertType = options.alertType || "general";
  const allowDuplicate = Boolean(options.allowDuplicate);

  if (!allowDuplicate && ticketRow?.id) {
    const { data: existing } = await sb
      .from("sms_logs")
      .select("id")
      .eq("ticket_id", ticketRow.id)
      .eq("alert_type", alertType)
      .limit(1);
    if (existing && existing.length > 0) return null;
  }

  const cleanMessage = toGsm7Ascii(message);
  const normalizedPhone = normalizePhPhone(ticketRow?.phone || "");
  const cfg = await getRawSmsSettings(sb, serviceRow.user_id);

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
    errorDetail = "Walk-in ticket has no mobile number; skipped external SMS.";
  }

  const { data: inserted, error } = await sb
    .from("sms_logs")
    .insert({
      service_id: serviceRow.id,
      ticket_id: ticketRow?.id || null,
      phone: normalizedPhone || "Walk-in",
      alert_type: alertType,
      message: cleanMessage,
      provider: providerUsed,
      delivery_status: deliveryStatus,
      error_detail: errorDetail
    })
    .select("*")
    .single();

  if (error) {
    console.warn("[Supabase SMS Log] Insert warning:", error.message);
    return null;
  }

  if (ticketRow?.id) {
    await sb.from("tickets").update({ sms_alert_sent: true }).eq("id", ticketRow.id);
  }

  return {
    id: inserted.id,
    serviceId: inserted.service_id,
    ticketId: inserted.ticket_id,
    phone: inserted.phone,
    alertType: inserted.alert_type,
    message: inserted.message,
    provider: inserted.provider,
    deliveryStatus: inserted.delivery_status,
    errorDetail: inserted.error_detail,
    createdAt: inserted.created_at
  };
}

async function evaluateQueueAlerts(sb, serviceRow) {
  const { data: tickets } = await sb
    .from("tickets")
    .select("*")
    .eq("service_id", serviceRow.id)
    .in("status", ["serving", "waiting"])
    .order("ticket_number", { ascending: true });

  const all = tickets || [];
  const nowServing = all.find((t) => t.status === "serving") || null;
  const waiting = all.filter((t) => t.status === "waiting");
  if (!waiting.length) return [];

  const estMin = Number(serviceRow.est_service_minutes) || 15;
  const timing = formatRemainingTiming(nowServing, estMin);
  const triggered = [];

  for (let idx = 0; idx < waiting.length; idx++) {
    const t = waiting[idx];
    const estWait = (nowServing ? timing.remainingCurrentMin : 0) + idx * estMin;

    if (idx === 0) {
      const a = await sendAlert(
        sb,
        serviceRow,
        t,
        `Capywait: Hi ${t.customer_name}! You are NEXT in line (Ticket #${t.ticket_number}) at ${serviceRow.name}. Get ready!`,
        { alertType: "you_are_next" }
      );
      if (a) triggered.push(a);
    }

    if (estWait <= 5) {
      const a = await sendAlert(
        sb,
        serviceRow,
        t,
        `Capywait: Hi ${t.customer_name}! About ${Math.max(1, estWait)} min(s) left - you are almost up at ${serviceRow.name} (Ticket #${t.ticket_number}). Please head back to the counter.`,
        { alertType: "five_min_warning" }
      );
      if (a) triggered.push(a);
    }
  }

  return triggered;
}

async function buildServiceQueueState(sb, svcRow) {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const [ticketsRes, smsCfg] = await Promise.all([
    sb
      .from("tickets")
      .select("*")
      .eq("service_id", svcRow.id)
      .order("ticket_number", { ascending: true }),
    getRawSmsSettings(sb, svcRow.user_id)
  ]);

  const all = ticketsRes.data || [];
  const nowServing = all.find((t) => t.status === "serving") || null;
  const waiting = all.filter((t) => t.status === "waiting");
  const doneToday = all.filter((t) => {
    if (t.status !== "done") return false;
    const ts = Date.parse(t.completed_at || t.created_at);
    return Number.isFinite(ts) && ts >= todayStart.getTime();
  });

  const durations = doneToday
    .map((t) => t.actual_duration_sec)
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));

  const avgActualMinutesToday = durations.length
    ? Math.max(1, Math.round(durations.reduce((a, b) => a + Number(b), 0) / durations.length / 60))
    : null;

  const estMin = Number(svcRow.est_service_minutes) || 15;
  const timing = formatRemainingTiming(nowServing, estMin);
  const waitingCount = waiting.length;
  const estWaitMinutes = nowServing
    ? timing.remainingCurrentMin + waitingCount * estMin
    : waitingCount * estMin;

  return {
    service: mapService(svcRow),
    nowServing: mapTicket(nowServing),
    currentServingStartedAt: timing.startedAt,
    currentTargetMinutes: timing.targetMin,
    currentTimerPaused: timing.isPaused,
    currentPausedElapsedSec: timing.pausedElapsedSec,
    elapsedServingSec: timing.elapsedSec,
    remainingSec: timing.remainingSec,
    isOvertime: timing.isOvertime,
    overtimeMin: timing.overtimeMin,
    remainingCurrentMin: timing.remainingCurrentMin,
    waiting: waiting.map((row, idx) => ({
      ...mapTicket(row),
      queueIndex: idx,
      aheadOfYou: idx + (nowServing ? 1 : 0),
      estWaitMinutes: (nowServing ? timing.remainingCurrentMin : 0) + idx * estMin
    })),
    waitingCount,
    servedToday: doneToday.length,
    avgActualMinutesToday,
    estWaitMinutes,
    smsMode: buildSmsModeObject(smsCfg.provider, smsCfg.enabled, Boolean(smsCfg.apiKey))
  };
}

async function generateUniqueSlug(sb, name) {
  const base = String(name || "service")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "service";

  let candidate = base;
  let n = 2;
  while (true) {
    const { data } = await sb.from("services").select("id").eq("slug", candidate).maybeSingle();
    if (!data) return candidate;
    candidate = `${base}-${n}`;
    n += 1;
  }
}

function generateSupportCode() {
  return `SUP-${crypto.randomInt(1000, 99999)}`;
}

module.exports = {
  createAnonClient,
  createUserClient,
  formatRemainingTiming,
  mapProfile,
  mapService,
  mapTicket,
  buildSmsModeObject,
  getProfileByToken,
  resolveCategoryId,
  getRawSmsSettings,
  getSanitizedSmsSettings,
  saveSmsSettings,
  sendAlert,
  evaluateQueueAlerts,
  buildServiceQueueState,
  generateUniqueSlug,
  generateSupportCode
};

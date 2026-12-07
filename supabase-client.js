require("dotenv").config();
const { createClient } = require("@supabase/supabase-js");

function cleanEnvValue(raw) {
  return String(raw || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .trim();
}

function getSupabaseEnv() {
  const url = cleanEnvValue(process.env.SUPABASE_URL).replace(/\/+$/, "");
  const anonKey = cleanEnvValue(process.env.SUPABASE_ANON_KEY);
  return {
    url,
    anonKey,
    enabled: Boolean(url && anonKey && /^https?:\/\//i.test(url))
  };
}

function isSupabaseConfigured() {
  return getSupabaseEnv().enabled;
}

/**
 * Create a public anon Supabase client (never uses service_role).
 */
function createAnonClient() {
  const { url, anonKey, enabled } = getSupabaseEnv();
  if (!enabled) return null;
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}

/**
 * Create a user-scoped Supabase client carrying the authenticated user's JWT
 * so PostgreSQL Row-Level Security (RLS) policies are strictly enforced on every query.
 */
function createUserClient(accessToken) {
  const { url, anonKey, enabled } = getSupabaseEnv();
  if (!enabled || !accessToken) return null;
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    }
  });
}

function getSupabaseServiceKey() {
  return cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY);
}

/**
 * Create a server-side-only Supabase Admin client using SUPABASE_SERVICE_ROLE_KEY.
 * NEVER expose this client or key to browser/frontend code.
 */
function createServiceRoleClient() {
  const { url } = getSupabaseEnv();
  const serviceKey = getSupabaseServiceKey();
  if (!url || !serviceKey || !/^https?:\/\//i.test(url)) return null;
  return createClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  });
}

module.exports = {
  getSupabaseEnv,
  isSupabaseConfigured,
  createAnonClient,
  createUserClient,
  createServiceRoleClient
};

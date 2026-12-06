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

module.exports = {
  getSupabaseEnv,
  isSupabaseConfigured,
  createAnonClient,
  createUserClient
};

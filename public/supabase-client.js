/* ==========================================================================
   Capywait — Browser Supabase Auth & Live Client Helper
   Uses ONLY public SUPABASE_URL & SUPABASE_ANON_KEY from GET /api/config.
   Never loads or exposes any service_role key on the client.
   ========================================================================== */

(function () {
  let configPromise = null;
  let supabaseClient = null;
  let supabaseEnabled = false;

  async function init() {
    if (configPromise) return configPromise;
    configPromise = (async () => {
      try {
        const res = await fetch("/api/config", { credentials: "same-origin" });
        const cfg = await res.json().catch(() => ({}));
        supabaseEnabled = Boolean(cfg.supabaseEnabled && cfg.supabaseUrl && cfg.supabaseAnonKey);

        if (supabaseEnabled && window.supabase && typeof window.supabase.createClient === "function") {
          supabaseClient = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
            auth: {
              persistSession: true,
              autoRefreshToken: true,
              detectSessionInUrl: true
            }
          });
        }
      } catch (err) {
        console.warn("[CapySupabase] Could not load Supabase config, using server session mode:", err);
        supabaseEnabled = false;
      }
      return { enabled: supabaseEnabled, client: supabaseClient };
    })();
    return configPromise;
  }

  async function getAccessToken() {
    await init();
    if (!supabaseClient) return null;
    try {
      const { data } = await supabaseClient.auth.getSession();
      return data?.session?.access_token || null;
    } catch (_) {
      return null;
    }
  }

  async function syncBackendSession(accessToken, remember = true) {
    if (!accessToken) return null;
    const res = await fetch("/api/auth/supabase-session", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`
      },
      body: JSON.stringify({ accessToken, remember })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Failed to sync session.");
    }
    return data.user;
  }

  async function signIn(email, password, remember = true) {
    await init();
    if (!supabaseClient) return null;

    const { data, error } = await supabaseClient.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message || "Incorrect email or password.");

    const token = data.session?.access_token;
    if (!token) throw new Error("Sign in succeeded, please confirm your email address.");

    // Fetch role & profile from public.profiles (maybeSingle avoids 406 on missing row)
    const { data: profile, error: profErr } = await supabaseClient
      .from("profiles")
      .select("*")
      .eq("id", data.user.id)
      .maybeSingle();

    if (profErr) {
      console.warn("[CapySupabase] Profile fetch warning:", profErr.message);
    }

    const syncedUser = await syncBackendSession(token, remember);
    return { user: syncedUser || profile, session: data.session };
  }

  async function signUp(fullName, email, password) {
    await init();
    if (!supabaseClient) return null;

    const { data, error } = await supabaseClient.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName }
      }
    });
    if (error) throw new Error(error.message || "Could not create account.");

    if (data.session?.access_token) {
      const syncedUser = await syncBackendSession(data.session.access_token);
      return { user: syncedUser, needsEmailConfirmation: false };
    }
    return { user: null, needsEmailConfirmation: true };
  }

  async function signOut() {
    await init();
    if (supabaseClient) {
      try {
        await supabaseClient.auth.signOut();
      } catch (_) {}
    }
  }

  window.CapySupabase = {
    init,
    isEnabled: () => supabaseEnabled,
    getClient: () => supabaseClient,
    getAccessToken,
    syncBackendSession,
    signIn,
    signUp,
    signOut
  };
})();

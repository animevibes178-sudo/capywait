/* ==========================================================================
   Capywait — Shared Frontend Utilities, Auth Guard, Sidebar, Theme & i18n
   ========================================================================== */

(function () {
  const THEME_KEY = "capywaitTheme";
  const LANG_KEY = "capywaitLanguage";

  // Apply stored theme immediately to prevent light/dark flash
  const savedTheme = localStorage.getItem(THEME_KEY);
  if (savedTheme === "dark") {
    document.documentElement.setAttribute("data-theme", "dark");
  }

  const TRANSLATIONS = {
    English: {
      nav_home: "Home",
      nav_create: "Create Service",
      nav_services: "My Services",
      nav_history: "History",
      nav_billing: "Billing & Plans",
      nav_support: "Help & Support",
      nav_profile: "Profile",
      nav_settings: "Settings",
      nav_about: "About",
      sign_out: "Sign Out",
      notifications: "Notifications",
      no_notifications: "No notifications yet.",
      dashboard_title: "Dashboard",
      create_title: "Create a Service",
      services_title: "My Services",
      history_title: "Queue History",
      billing_title: "Billing & Plans",
      support_title: "Help & Support",
      profile_title: "Profile",
      settings_title: "Settings",
      about_title: "About Capywait"
    },
    Filipino: {
      nav_home: "Tahanan",
      nav_create: "Gumawa ng Serbisyo",
      nav_services: "Aking Serbisyo",
      nav_history: "Kasaysayan",
      nav_billing: "Billing at Plano",
      nav_support: "Tulong at Suporta",
      nav_profile: "Profile",
      nav_settings: "Mga Setting",
      nav_about: "Tungkol",
      sign_out: "Mag-sign Out",
      notifications: "Mga Abiso",
      no_notifications: "Wala pang mga abiso.",
      dashboard_title: "Dashboard",
      create_title: "Gumawa ng Serbisyo",
      services_title: "Aking mga Serbisyo",
      history_title: "Kasaysayan ng Pila",
      billing_title: "Billing at mga Plano",
      support_title: "Tulong at Suporta",
      profile_title: "Aking Profile",
      settings_title: "Mga Setting",
      about_title: "Tungkol sa Capywait"
    },
    Cebuano: {
      nav_home: "Balay",
      nav_create: "Himo og Serbisyo",
      nav_services: "Akong Serbisyo",
      nav_history: "Kasaysayan",
      nav_billing: "Billing ug Plano",
      nav_support: "Tabang ug Suporta",
      nav_profile: "Profile",
      nav_settings: "Mga Setting",
      nav_about: "Mahitungod",
      sign_out: "Sign Out",
      notifications: "Mga Pahibalo",
      no_notifications: "Wala pay pahibalo.",
      dashboard_title: "Dashboard",
      create_title: "Himo og Serbisyo",
      services_title: "Akong mga Serbisyo",
      history_title: "Kasaysayan sa Linya",
      billing_title: "Billing ug mga Plano",
      support_title: "Tabang ug Suporta",
      profile_title: "Akong Profile",
      settings_title: "Mga Setting",
      about_title: "Mahitungod sa Capywait"
    }
  };

  function getLang() {
    return localStorage.getItem(LANG_KEY) || "English";
  }

  function t(key) {
    const lang = getLang();
    const dict = TRANSLATIONS[lang] || TRANSLATIONS.English;
    return dict[key] || TRANSLATIONS.English[key] || key;
  }

  function setTheme(isDark) {
    if (isDark) {
      document.documentElement.setAttribute("data-theme", "dark");
      localStorage.setItem(THEME_KEY, "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
      localStorage.setItem(THEME_KEY, "light");
    }
  }

  function setLanguage(lang) {
    if (TRANSLATIONS[lang]) {
      localStorage.setItem(LANG_KEY, lang);
    }
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function brandSvg(className = "gear-logo") {
    return `
      <svg class="${className}" viewBox="0 0 48 48" aria-hidden="true">
        <path d="M20 3h8l1.4 5.2a17 17 0 0 1 3.3 1.4l4.7-2.6 5.7 5.7-2.6 4.7a17 17 0 0 1 1.4 3.3L47 22v8l-5.2 1.4a17 17 0 0 1-1.4 3.3l2.6 4.7-5.7 5.7-4.7-2.6a17 17 0 0 1-3.3 1.4L28 49h-8l-1.4-5.2a17 17 0 0 1-3.3-1.4l-4.7 2.6-5.7-5.7 2.6-4.7a17 17 0 0 1-1.4-3.3L1 30v-8l5.2-1.4a17 17 0 0 1 1.4-3.3L5 12.6l5.7-5.7 4.7 2.6a17 17 0 0 1 3.3-1.4L20 3Z" transform="translate(0 -2) scale(.98)" fill="currentColor"/>
        <circle cx="24" cy="24" r="13" fill="#fff"/>
        <path d="M24 16v8l5 3" fill="none" stroke="currentColor" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    `;
  }

  function showPaywallModal(message) {
    if (document.getElementById("capy-paywall-modal")) return;
    const overlay = document.createElement("div");
    overlay.id = "capy-paywall-modal";
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" style="max-width:440px;">
        <div class="modal-header">
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="badge badge-danger" style="padding:4px 10px;">Trial Expired</span>
            <h3 style="margin:0;">Upgrade to Pro</h3>
          </div>
          <button type="button" class="modal-close" aria-label="Close">×</button>
        </div>
        <p style="margin:0 0 14px;color:var(--text-muted);font-size:13.5px;line-height:1.55;">
          ${escapeHtml(message || "Your 1-day free trial has ended. Upgrade to a Monthly (₱299/mo) or Yearly (₱2,990/yr) plan to continue running queues.")}
        </p>
        <div style="padding:12px 14px;border-radius:14px;background:var(--blue-soft);border:1px solid var(--blue-border);font-size:12px;color:var(--text);line-height:1.5;">
          <strong>Includes:</strong> Unlimited queues, QR & PDF standees, Hybrid timers, Walk-ins, Real SMS Gateway (TextBee & Semaphore), and CSV history.
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-action="close">Maybe Later</button>
          <a href="/billing.html" class="btn btn-primary">Upgrade to Pro →</a>
        </div>
      </div>
    `;

    const close = () => overlay.remove();
    overlay.querySelector(".modal-close").addEventListener("click", close);
    overlay.querySelector('[data-action="close"]').addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.body.appendChild(overlay);
  }

  async function api(url, options = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...(options.headers || {})
    };

    if (window.CapySupabase && typeof window.CapySupabase.getAccessToken === "function") {
      const token = await window.CapySupabase.getAccessToken();
      if (token && !headers.Authorization) {
        headers.Authorization = `Bearer ${token}`;
      }
    }

    const config = {
      credentials: "same-origin",
      headers,
      ...options
    };
    if (config.body && typeof config.body !== "string") {
      config.body = JSON.stringify(config.body);
    }

    const response = await fetch(url, config);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (response.status === 402 && data.code === "SUBSCRIPTION_REQUIRED") {
        showPaywallModal(data.error);
      }
      const err = new Error(data.error || `Request failed (${response.status})`);
      err.status = response.status;
      err.code = data.code;
      err.data = data;
      throw err;
    }
    return data;
  }

  function ensureToastContainer() {
    let el = document.getElementById("capy-toasts");
    if (!el) {
      el = document.createElement("div");
      el.id = "capy-toasts";
      el.className = "toast-container";
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    return el;
  }

  function toast(message, type = "info") {
    const container = ensureToastContainer();
    const item = document.createElement("div");
    item.className = `toast ${type}`;
    const icon = type === "success" ? "✓" : type === "error" ? "!" : "i";
    item.innerHTML = `<span style="font-weight:900">${icon}</span><span>${escapeHtml(message)}</span>`;
    container.appendChild(item);
    setTimeout(() => {
      item.style.opacity = "0";
      item.style.transition = "opacity 220ms ease";
      setTimeout(() => item.remove(), 230);
    }, 3200);
  }

  function confirmModal({ title = "Confirm Action", message = "Are you sure?", confirmText = "Confirm", cancelText = "Cancel", danger = false }) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.className = "modal-overlay";
      overlay.innerHTML = `
        <div class="modal-card" role="dialog" aria-modal="true">
          <div class="modal-header">
            <h3>${escapeHtml(title)}</h3>
            <button type="button" class="modal-close" aria-label="Close">×</button>
          </div>
          <p style="margin:0;color:var(--text-muted);font-size:13.5px;line-height:1.55;">${escapeHtml(message)}</p>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary" data-action="cancel">${escapeHtml(cancelText)}</button>
            <button type="button" class="btn ${danger ? "btn-danger" : "btn-primary"}" data-action="confirm">${escapeHtml(confirmText)}</button>
          </div>
        </div>
      `;

      function cleanup(val) {
        overlay.remove();
        resolve(val);
      }

      overlay.querySelector(".modal-close").addEventListener("click", () => cleanup(false));
      overlay.querySelector('[data-action="cancel"]').addEventListener("click", () => cleanup(false));
      overlay.querySelector('[data-action="confirm"]').addEventListener("click", () => cleanup(true));
      overlay.addEventListener("click", (e) => {
        if (e.target === overlay) cleanup(false);
      });

      document.body.appendChild(overlay);
    });
  }

  function formatTime12h(time24) {
    if (!time24 || !time24.includes(":")) return time24 || "";
    const [hStr, mStr] = time24.split(":");
    let h = Number(hStr);
    const suffix = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${mStr} ${suffix}`;
  }

  function formatWait(mins, approx = false) {
    const n = Math.max(0, Math.round(Number(mins) || 0));
    if (n === 0) return "0 min";
    const prefix = approx ? "~" : "";
    if (n < 60) return `${prefix}${n} min`;
    const hrs = Math.floor(n / 60);
    const rem = n % 60;
    return rem ? `${prefix}${hrs}h ${rem}m` : `${prefix}${hrs}h`;
  }

  function parseIsoDate(ts) {
    if (!ts) return null;
    const str = String(ts).trim();
    const normalized = str.includes("T") ? str : str.replace(" ", "T");
    const d = new Date(normalized);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function formatDateTime(ts) {
    const d = parseIsoDate(ts);
    if (!d) return ts || "—";
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear()
      && d.getMonth() === now.getMonth()
      && d.getDate() === now.getDate();

    const timePart = d.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true
    });

    if (sameDay) return timePart;

    const datePart = d.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric"
    });
    return `${datePart}, ${timePart}`;
  }

  function formatFullDateTime(ts) {
    const d = parseIsoDate(ts);
    if (!d) return "—";
    return d.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true
    });
  }

  function formatRemainingTime(ms) {
    const val = Math.max(0, Number(ms) || 0);
    if (val === 0) return "Expired";
    const totalMin = Math.ceil(val / 60000);
    if (totalMin < 60) return `${totalMin}m left`;
    const totalHr = Math.floor(totalMin / 60);
    if (totalHr < 48) {
      const remMin = totalMin % 60;
      return totalHr >= 10 || remMin === 0 ? `${totalHr}h left` : `${totalHr}h ${remMin}m left`;
    }
    const days = Math.ceil(totalHr / 24);
    return `${days}d left`;
  }

  // Exact 9 authenticated sidebar items in required order (no duplicates)
  const SIDEBAR_ITEMS = [
    {
      id: "home",
      href: "/dashboard.html",
      labelKey: "nav_home",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h5v-6h4v6h5V9.5"/></svg>`
    },
    {
      id: "create-service",
      href: "/create-service.html",
      labelKey: "nav_create",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg>`
    },
    {
      id: "services",
      href: "/services.html",
      labelKey: "nav_services",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/></svg>`
    },
    {
      id: "history",
      href: "/history.html",
      labelKey: "nav_history",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`
    },
    {
      id: "billing",
      href: "/billing.html",
      labelKey: "nav_billing",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 10h20"/><path d="M6 15h4"/></svg>`
    },
    {
      id: "support",
      href: "/support.html",
      labelKey: "nav_support",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2.2-2.3 3.7"/><path d="M12 17.5h.01"/></svg>`
    },
    {
      id: "profile",
      href: "/profile.html",
      labelKey: "nav_profile",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/></svg>`
    },
    {
      id: "settings",
      href: "/settings.html",
      labelKey: "nav_settings",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>`
    },
    {
      id: "about",
      href: "/about.html",
      labelKey: "nav_about",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>`
    }
  ];

  const CLIENT_SIDEBAR_ITEMS = [
    {
      id: "client-home",
      href: "/client.html",
      labelKey: "nav_home",
      fallbackLabel: "My Queue",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h5v-6h4v6h5V9.5"/></svg>`
    },
    {
      id: "support",
      href: "/support.html",
      labelKey: "nav_support",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 0 1 4.8.8c0 1.7-2.3 2.2-2.3 3.7"/><path d="M12 17.5h.01"/></svg>`
    },
    {
      id: "profile",
      href: "/profile.html",
      labelKey: "nav_profile",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/></svg>`
    },
    {
      id: "settings",
      href: "/settings.html",
      labelKey: "nav_settings",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>`
    },
    {
      id: "about",
      href: "/about.html",
      labelKey: "nav_about",
      icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>`
    }
  ];

  async function initAuthLayout({ activePage, titleKey, fallbackTitle = "Capywait", allowGuest = false, requireAdminPage = false } = {}) {
    let user = null;
    try {
      const data = await api("/api/auth/me");
      user = data.user;
    } catch (err) {
      if (!allowGuest) {
        window.location.replace("/index.html");
        return null;
      }
      return null;
    }

    if (requireAdminPage && user.role !== "admin") {
      window.location.replace("/client.html");
      return null;
    }

    setTheme(user.darkMode);
    setLanguage(user.language || "English");

    const isAdmin = user.role === "admin";
    const navItems = isAdmin ? SIDEBAR_ITEMS : CLIENT_SIDEBAR_ITEMS;
    const homeHref = isAdmin ? "/dashboard.html" : "/client.html";

    const sidebarMount = document.getElementById("sidebar-mount");
    const headerMount = document.getElementById("header-mount");

    if (sidebarMount) {
      sidebarMount.innerHTML = `
        <div class="sidebar-backdrop" id="sidebar-backdrop"></div>
        <aside class="sidebar" id="app-sidebar" aria-label="Main sidebar">
          <div class="sidebar-brand">
            <a class="wordmark" href="${homeHref}">
              ${brandSvg("gear-logo")}
              <span><span class="nav-capy">Capy</span><span class="blue">wait</span></span>
            </a>
            <button type="button" class="sidebar-close" id="sidebar-close" aria-label="Close navigation">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
          <nav class="sidebar-nav">
            ${navItems.map((item) => `
              <a class="sidebar-link ${item.id === activePage ? "active" : ""}" href="${item.href}" data-i18n="${item.labelKey}">
                ${item.icon}
                <span>${escapeHtml(item.fallbackLabel || t(item.labelKey))}</span>
              </a>
            `).join("")}
          </nav>
          <img class="sidebar-mascot" src="/mascot.png" alt="Capywait mascot" onerror="this.style.display='none'">
        </aside>
      `;
    }

    if (headerMount) {
      const heading = titleKey ? t(titleKey) : fallbackTitle;
      const rolePill = isAdmin
        ? `<span class="badge badge-blue" style="font-size:10.5px;padding:4px 9px;">Admin</span>`
        : `<span class="badge badge-open" style="font-size:10.5px;padding:4px 9px;">Client</span>`;

      headerMount.innerHTML = `
        <header class="app-header">
          <div class="header-left">
            <button type="button" class="menu-toggle" id="menu-toggle" aria-label="Open menu">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
            </button>
            <h1 class="header-title" id="header-page-title">${escapeHtml(heading)}</h1>
            ${rolePill}
          </div>
          <div class="header-right">
            ${isAdmin ? `
            <div class="notif-wrap">
              <button type="button" class="icon-btn" id="notif-bell" aria-label="${escapeHtml(t("notifications"))}">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
                <span class="notif-dot" id="notif-dot" hidden></span>
              </button>
              <div class="notif-dropdown" id="notif-dropdown" hidden>
                <div class="notif-header">
                  <span>${escapeHtml(t("notifications"))}</span>
                  <button type="button" class="btn btn-secondary btn-sm" id="notif-refresh">Refresh</button>
                </div>
                <div class="notif-list" id="notif-list">
                  <div class="notif-empty">Loading...</div>
                </div>
              </div>
            </div>` : ""}
            <a href="/profile.html" class="user-chip" id="header-user-chip">
              <img src="/mascot.png" alt="Avatar">
              <span id="header-user-name">${escapeHtml(user.fullName)}</span>
            </a>
            <button type="button" class="logout-btn" id="header-logout">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
              <span>${escapeHtml(t("sign_out"))}</span>
            </button>
          </div>
        </header>
      `;
    }

    wireShellInteractions(user);
    return user;
  }

  function wireShellInteractions(user) {
    const sidebar = document.getElementById("app-sidebar");
    const backdrop = document.getElementById("sidebar-backdrop");
    const openBtn = document.getElementById("menu-toggle");
    const closeBtn = document.getElementById("sidebar-close");

    function closeSidebar() {
      sidebar?.classList.remove("open");
      backdrop?.classList.remove("open");
    }

    openBtn?.addEventListener("click", () => {
      sidebar?.classList.add("open");
      backdrop?.classList.add("open");
    });
    closeBtn?.addEventListener("click", closeSidebar);
    backdrop?.addEventListener("click", closeSidebar);

    // Logout (clears both Supabase session & backend HttpOnly cookies)
    document.getElementById("header-logout")?.addEventListener("click", async () => {
      try {
        if (window.CapySupabase && typeof window.CapySupabase.signOut === "function") {
          await window.CapySupabase.signOut();
        }
        await api("/api/auth/logout", { method: "POST" });
      } finally {
        window.location.replace("/index.html");
      }
    });

    // Notification Bell
    const bell = document.getElementById("notif-bell");
    const dropdown = document.getElementById("notif-dropdown");
    const listEl = document.getElementById("notif-list");
    const dotEl = document.getElementById("notif-dot");
    const refreshBtn = document.getElementById("notif-refresh");

    async function loadNotifications() {
      if (!listEl) return;
      try {
        const { notifications } = await api("/api/notifications");
        if (dotEl) dotEl.hidden = !notifications.length || !user.notifications;
        if (!notifications.length) {
          listEl.innerHTML = `<div class="notif-empty">${escapeHtml(t("no_notifications"))}</div>`;
          return;
        }
        listEl.innerHTML = notifications.map((item) => `
          <div class="notif-item">
            <div class="notif-badge ${item.type === "sms" ? "sms" : "queue"}">
              ${item.type === "sms" ? "SMS" : "#"}
            </div>
            <div class="notif-body">
              <p class="notif-title">${escapeHtml(item.title)}</p>
              <p class="notif-detail">${escapeHtml(item.detail)}</p>
              <span class="notif-time">${escapeHtml(formatDateTime(item.createdAt))}</span>
            </div>
          </div>
        `).join("");
      } catch (err) {
        listEl.innerHTML = `<div class="notif-empty">Could not load notifications.</div>`;
      }
    }

    bell?.addEventListener("click", (e) => {
      e.stopPropagation();
      const willShow = dropdown.hidden;
      dropdown.hidden = !willShow;
      if (willShow) loadNotifications();
    });

    refreshBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      loadNotifications();
    });

    document.addEventListener("click", (e) => {
      if (dropdown && !dropdown.hidden && !dropdown.contains(e.target) && e.target !== bell) {
        dropdown.hidden = true;
      }
    });

    loadNotifications();
  }

  function refreshSidebarLabels() {
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      const span = el.querySelector("span");
      if (span) span.textContent = t(key);
      else el.textContent = t(key);
    });
  }

  window.CapyApp = {
    api,
    toast,
    confirmModal,
    showPaywallModal,
    escapeHtml,
    brandSvg,
    formatTime12h,
    formatWait,
    formatDateTime,
    formatFullDateTime,
    formatRemainingTime,
    setTheme,
    setLanguage,
    getLang,
    t,
    initAuthLayout,
    refreshSidebarLabels
  };
})();

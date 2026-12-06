const REMEMBERED_EMAIL_KEY = "capywaitRememberedEmail";

const form = document.querySelector("#auth-form");
const emailInput = document.querySelector("#email");
const passwordInput = document.querySelector("#password");
const rememberInput = document.querySelector("#remember-me");
const message = document.querySelector("#message");
const submitButton = document.querySelector("#submit-button");
const submitText = document.querySelector("#submit-text");
const demoLoginBtn = document.querySelector("#demo-login-btn");
const demoClientBtn = document.querySelector("#demo-client-btn");

function setMessage(text, success = false) {
  message.textContent = text;
  message.classList.toggle("visible", Boolean(text));
  message.classList.toggle("success", success);
}

function redirectByRole(user) {
  const target = user && user.role === "admin" ? "/dashboard.html" : "/client.html";
  window.location.href = target;
}

// Redirect if already signed in
(async () => {
  try {
    if (window.CapySupabase) await window.CapySupabase.init();
    const data = await window.CapyApp.api("/api/auth/me");
    if (data && data.user) {
      window.location.replace(data.user.role === "admin" ? "/dashboard.html" : "/client.html");
    }
  } catch (_) {}
})();

document.querySelector("#toggle-password").addEventListener("click", (event) => {
  const button = event.currentTarget;
  const isHidden = passwordInput.type === "password";
  passwordInput.type = isHidden ? "text" : "password";
  button.setAttribute("aria-label", isHidden ? "Hide password" : "Show password");
});

async function performLogin(email, password, remember) {
  setMessage("");
  submitButton.disabled = true;
  if (demoLoginBtn) demoLoginBtn.disabled = true;
  if (demoClientBtn) demoClientBtn.disabled = true;
  submitText.textContent = "Signing in...";

  try {
    let loggedInUser = null;

    if (window.CapySupabase) {
      await window.CapySupabase.init();
    }

    if (window.CapySupabase && window.CapySupabase.isEnabled()) {
      const result = await window.CapySupabase.signIn(email, password, remember);
      loggedInUser = result.user;
    } else {
      const data = await window.CapyApp.api("/api/auth/login", {
        method: "POST",
        body: { email, password, remember }
      });
      loggedInUser = data.user;
    }

    if (remember) {
      localStorage.setItem(REMEMBERED_EMAIL_KEY, email);
    } else {
      localStorage.removeItem(REMEMBERED_EMAIL_KEY);
    }

    if (loggedInUser) {
      window.CapyApp.setTheme(loggedInUser.darkMode);
      window.CapyApp.setLanguage(loggedInUser.language || "English");
    }

    setMessage(
      loggedInUser?.role === "admin"
        ? "Signed in as Admin! Opening dashboard..."
        : "Signed in as Client! Opening your queue portal...",
      true
    );
    redirectByRole(loggedInUser);
  } catch (err) {
    setMessage(err.message || "Incorrect email or password.");
    submitButton.disabled = false;
    if (demoLoginBtn) demoLoginBtn.disabled = false;
    if (demoClientBtn) demoClientBtn.disabled = false;
    submitText.textContent = "Log In";
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  setMessage("");

  const email = emailInput.value.trim().toLowerCase();
  const password = passwordInput.value;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setMessage("Enter a valid email address.");
    emailInput.focus();
    return;
  }

  if (password.length < 6) {
    setMessage("Password must be at least 6 characters.");
    passwordInput.focus();
    return;
  }

  performLogin(email, password, rememberInput.checked);
});

demoLoginBtn?.addEventListener("click", () => {
  emailInput.value = "admin@capywait.com";
  passwordInput.value = "password123";
  performLogin("admin@capywait.com", "password123", true);
});

demoClientBtn?.addEventListener("click", () => {
  emailInput.value = "client@capywait.com";
  passwordInput.value = "password123";
  performLogin("client@capywait.com", "password123", true);
});

rememberInput.addEventListener("change", () => {
  if (!rememberInput.checked) {
    localStorage.removeItem(REMEMBERED_EMAIL_KEY);
  }
});

const rememberedEmail = localStorage.getItem(REMEMBERED_EMAIL_KEY);
if (rememberedEmail) {
  emailInput.value = rememberedEmail;
  rememberInput.checked = true;
}

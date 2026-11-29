const REMEMBERED_EMAIL_KEY = "capywaitRememberedEmail";

const form = document.querySelector("#auth-form");
const emailInput = document.querySelector("#email");
const passwordInput = document.querySelector("#password");
const rememberInput = document.querySelector("#remember-me");
const message = document.querySelector("#message");
const submitButton = document.querySelector("#submit-button");
const submitText = document.querySelector("#submit-text");
const demoLoginBtn = document.querySelector("#demo-login-btn");

function setMessage(text, success = false) {
  message.textContent = text;
  message.classList.toggle("visible", Boolean(text));
  message.classList.toggle("success", success);
}

// Redirect if already signed in
(async () => {
  try {
    await window.CapyApp.api("/api/auth/me");
    window.location.replace("/dashboard.html");
  } catch (_) {
    // Not signed in; stay on login page
  }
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
  submitText.textContent = "Signing in...";

  try {
    const data = await window.CapyApp.api("/api/auth/login", {
      method: "POST",
      body: { email, password, remember }
    });

    if (remember) {
      localStorage.setItem(REMEMBERED_EMAIL_KEY, email);
    } else {
      localStorage.removeItem(REMEMBERED_EMAIL_KEY);
    }

    if (data.user) {
      window.CapyApp.setTheme(data.user.darkMode);
      window.CapyApp.setLanguage(data.user.language || "English");
    }

    setMessage("Signed in! Opening your dashboard...", true);
    window.location.href = "/dashboard.html";
  } catch (err) {
    setMessage(err.message || "Incorrect email or password.");
    submitButton.disabled = false;
    if (demoLoginBtn) demoLoginBtn.disabled = false;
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
  emailInput.value = "capywait@gmail.com";
  passwordInput.value = "password123";
  performLogin("capywait@gmail.com", "password123", true);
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

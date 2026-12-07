const form = document.querySelector("#signup-form");
const fullNameInput = document.querySelector("#full-name");
const emailInput = document.querySelector("#email");
const passwordInput = document.querySelector("#password");
const confirmInput = document.querySelector("#confirm-password");
const message = document.querySelector("#signup-message");
const submitBtn = document.querySelector("#signup-submit");

function setMessage(text, success = false) {
  message.textContent = text;
  message.classList.toggle("visible", Boolean(text));
  message.classList.toggle("success", success);
}

// Redirect if already signed in
(async () => {
  try {
    if (window.CapySupabase) await window.CapySupabase.init();
    const data = await window.CapyApp.api("/api/auth/me");
    if (data?.user) {
      window.location.replace(data.user.role === "admin" ? "/dashboard.html" : "/client.html");
    }
  } catch (_) {}
})();

document.querySelectorAll(".eye-button").forEach((button) => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.target);
    const showPassword = input.type === "password";
    input.type = showPassword ? "text" : "password";
    button.setAttribute("aria-label", showPassword ? "Hide password" : "Show password");
  });
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  setMessage("");

  const fullName = fullNameInput.value.trim();
  const email = emailInput.value.trim().toLowerCase();
  const password = passwordInput.value;
  const confirmPassword = confirmInput.value;

  if (!fullName) return setMessage("Enter your full name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return setMessage("Enter a valid email address.");
  if (password.length < 6) return setMessage("Password must be at least 6 characters.");
  if (password !== confirmPassword) return setMessage("Passwords do not match.");

  submitBtn.disabled = true;
  try {
    if (window.CapySupabase) await window.CapySupabase.init();

    // Always create the account via backend POST /api/auth/signup (instant email_confirm, no email rate limit)
    const created = await window.CapyApp.api("/api/auth/signup", {
      method: "POST",
      body: { full_name: fullName, fullName, email, password }
    });

    if (window.CapySupabase && window.CapySupabase.isEnabled()) {
      const result = await window.CapySupabase.signIn(email, password, true);
      const role = result?.user?.role || created?.user?.role || "client";
      const target = role === "admin" ? "/dashboard.html" : "/client.html";
      setMessage("Account created! Taking you to your portal...", true);
      window.setTimeout(() => { window.location.href = target; }, 700);
      return;
    }

    const target = created.user?.role === "admin" ? "/dashboard.html" : "/client.html";
    setMessage("Account created! Taking you to your portal...", true);
    window.setTimeout(() => { window.location.href = target; }, 700);
  } catch (err) {
    setMessage(err.message || "Could not create account.");
    submitBtn.disabled = false;
  }
});

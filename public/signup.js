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
    await window.CapyApp.api("/api/auth/me");
    window.location.replace("/dashboard.html");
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
    await window.CapyApp.api("/api/auth/register", {
      method: "POST",
      body: { fullName, email, password }
    });
    setMessage("Account created! Taking you to your dashboard...", true);
    window.setTimeout(() => {
      window.location.href = "/dashboard.html";
    }, 900);
  } catch (err) {
    setMessage(err.message || "Could not create account.");
    submitBtn.disabled = false;
  }
});

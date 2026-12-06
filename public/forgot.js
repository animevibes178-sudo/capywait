const emailInput = document.querySelector("#email");
const stepLabel = document.querySelector("#step-label");
const steps = [
  document.querySelector("#step-1"),
  document.querySelector("#step-2"),
  document.querySelector("#step-3")
];

let accountEmail = "";
let verifiedCode = "";

function showStep(number) {
  steps.forEach((step, index) => {
    step.hidden = index !== number - 1;
  });
  stepLabel.textContent = `Step ${number} of 3`;
}

function setMessage(element, text, success = false) {
  element.textContent = text;
  element.classList.toggle("visible", Boolean(text));
  element.classList.toggle("success", success);
}

async function requestResetCode(email) {
  const data = await window.CapyApp.api("/api/auth/forgot-password", {
    method: "POST",
    body: { email, step: "check" }
  });
  if (data.demoCode) {
    document.querySelector("#demo-code").textContent = `Demo verification code: ${data.demoCode}`;
  }
  return data;
}

document.querySelector("#email-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.querySelector("#message");
  setMessage(message, "");
  accountEmail = emailInput.value.trim().toLowerCase();

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(accountEmail)) {
    setMessage(message, "Enter a valid email address.");
    return;
  }

  try {
    const data = await requestResetCode(accountEmail);
    if (data && data.supabaseResetSent) {
      setMessage(message, data.message || "Password reset link sent! Check your email inbox.", true);
      return;
    }
    showStep(2);
  } catch (err) {
    setMessage(message, err.message || "No account found with that email.");
  }
});

document.querySelector("#code-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.querySelector("#code-message");
  setMessage(message, "");
  const code = document.querySelector("#code").value.trim();

  if (!code) {
    setMessage(message, "Enter the 6-digit verification code.");
    return;
  }

  try {
    await window.CapyApp.api("/api/auth/forgot-password", {
      method: "POST",
      body: { email: accountEmail, code, step: "verify" }
    });
    verifiedCode = code;
    showStep(3);
  } catch (err) {
    setMessage(message, err.message || "Incorrect code. Try again.");
  }
});

document.querySelector("#resend-code").addEventListener("click", async (event) => {
  event.preventDefault();
  const message = document.querySelector("#code-message");
  setMessage(message, "");
  try {
    await requestResetCode(accountEmail);
    document.querySelector("#code").value = "";
    setMessage(message, "New code generated.", true);
  } catch (err) {
    setMessage(message, err.message || "Could not resend code.");
  }
});

document.querySelectorAll(".eye-button").forEach((button) => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.target);
    const showPassword = input.type === "password";
    input.type = showPassword ? "text" : "password";
    button.setAttribute(
      "aria-label",
      `${showPassword ? "Hide" : "Show"} ${input.getAttribute("aria-label").replace(/^(Show|Hide) /, "")}`
    );
  });
});

document.querySelector("#reset-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = document.querySelector("#reset-message");
  const newPassword = document.querySelector("#new-password").value;
  const confirmPassword = document.querySelector("#confirm-password").value;
  setMessage(message, "");

  if (newPassword.length < 6) {
    return setMessage(message, "Password must be at least 6 characters.");
  }
  if (newPassword !== confirmPassword) {
    return setMessage(message, "Passwords do not match.");
  }

  try {
    await window.CapyApp.api("/api/auth/forgot-password", {
      method: "POST",
      body: { email: accountEmail, code: verifiedCode, newPassword }
    });
    setMessage(message, "Password updated! Taking you to Log In...", true);
    window.setTimeout(() => {
      window.location.href = "index.html";
    }, 1300);
  } catch (err) {
    setMessage(message, err.message || "Could not reset password.");
  }
});

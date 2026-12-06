# Capywait — Digital Customer Queue Management System

**"Skip the line, not the moment."**

Capywait is a full-stack digital queue management web application built with **Plain HTML, CSS, and Vanilla JavaScript** on the frontend and **Node.js, Express, and SQLite** on the backend.

## Key Features
- **Admin Live Queue Runner:** One-click `✓ Mark as Done`, `→ Call Next`, `🔔 Notify Next`, and `Skip / No-Show` controls with real-time 3-second polling.
- **Hybrid Manual + Default Service Timer:** Live 1-second timer supporting custom per-client minutes (`5m`–`45m` or custom), `+5m`/`-5m` nudges, pause/resume, overtime handling, and daily actual duration averages.
- **Zero-Login Customer Mobile View:** Customers scan a backend-generated QR code (`GET /api/qr`) or open a link, receive a persistent mobile ticket (`localStorage` + URL params), track live wait times, and receive Web Audio chimes, vibration, and slide-down alerts.
- **Printable A4 QR Standees:** One-click downloadable PDF standee poster (with printable fallback).
- **Walk-in Customer Entry:** Seamlessly add walk-in customers with or without a mobile number.
- **Automatic & Real SMS Alerts:** Automatic `You're Next`, `~5 Mins Left`, and `Your Turn` alerts in GSM-7 ASCII format. Works immediately in **Demo Mode** and supports optional real carrier SMS via **TextBee** (Android gateway) or **Semaphore (Philippines)** from `Settings → SMS Gateway`.
- **SaaS 1-Day Free Trial & Billing:** 24-hour free trial, Pro Monthly (`₱299/mo`) and Pro Yearly (`₱2,990/yr`) PHP plans with sandbox GCash / Maya / Card checkout and presentation demo controls.
- **Help & Support Portal:** Public and authenticated support ticket submission (`SUP-XXXX`), interactive FAQ accordion, and contact details.
- **Dark Mode & Multi-Language:** Full CSS-variable Dark Mode and `English`, `Filipino`, and `Cebuano` interface labels.

---

## Local Setup

### Prerequisites
- **Node.js `>= 20`** (`node -v`)

### Install & Run
```bash
npm install
npm start
```

The server starts on port `3000` (or `process.env.PORT`) and prints both URLs:
- **Local:** `http://localhost:3000`
- **Phone (Same Wi-Fi):** `http://<YOUR_LAN_IP>:3000`

### Demo Login (Local Mode)
On first startup, Capywait automatically seeds `./data/capywait.db` with both roles:
- **Admin Demo:** `capywait@gmail.com` / `password123` → opens `/dashboard.html`
- **Client Demo:** `client@capywait.com` / `password123` → opens `/client.html`
- **Customer Zero-Login QR Queue:** `http://localhost:3000/join.html?service=capywait-dental`

---

## Supabase PostgreSQL Setup (Defense / Production Mode)
1. Run [supabase/migrations/20261206000000_init_defense_schema.sql](supabase/migrations/20261206000000_init_defense_schema.sql) in your Supabase project's **SQL Editor** (or via Supabase CLI).
2. Add your project's public credentials to `.env` locally (see `.env.example`) or Render's **Environment Variables**:
   - `SUPABASE_URL=https://<your-project-ref>.supabase.co`
   - `SUPABASE_ANON_KEY=<your-anon-public-key>`
   *(Never expose `service_role` in client-side code.)*
3. Sign up an account in Capywait (creates a `'client'` row in `public.profiles` automatically via the `handle_new_user` trigger), then promote your admin account and run live DDL/DML/DQL defense queries from [supabase/defense_demo_queries.sql](supabase/defense_demo_queries.sql).

---

## Deploying to Render (Free Web Service)
1. Push this repository to GitHub.
2. Create a new **Web Service** on [Render](https://render.com) connected to your repo.
3. Configure:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`
4. Render automatically sets `PORT` and proxies HTTPS (`trust proxy` and `Secure` cookies are pre-configured).

const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");

const dataDir = path.join(__dirname, "data");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, "capywait.db");
const db = new Database(dbPath);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

function nowIso() {
  return new Date().toISOString();
}

function addHoursIso(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'client',
      status TEXT NOT NULL DEFAULT 'active',
      service_department TEXT NOT NULL DEFAULT '',
      member_since TEXT NOT NULL,
      notifications INTEGER NOT NULL DEFAULT 1,
      language TEXT NOT NULL DEFAULT 'English',
      dark_mode INTEGER NOT NULL DEFAULT 0,
      subscription_plan TEXT NOT NULL DEFAULT 'trial',
      trial_ends_at TEXT NULL,
      subscription_ends_at TEXT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      open_time TEXT NOT NULL DEFAULT '08:00',
      close_time TEXT NOT NULL DEFAULT '17:00',
      est_service_minutes INTEGER NOT NULL DEFAULT 15,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id INTEGER NOT NULL,
      user_id INTEGER NULL,
      ticket_number INTEGER NOT NULL,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'waiting',
      sms_alert_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      called_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      custom_est_minutes INTEGER NULL,
      extra_minutes INTEGER NOT NULL DEFAULT 0,
      timer_paused INTEGER NOT NULL DEFAULT 0,
      paused_elapsed_sec INTEGER NOT NULL DEFAULT 0,
      actual_duration_sec INTEGER NULL,
      source TEXT NOT NULL DEFAULT 'qr',
      FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
      UNIQUE(service_id, ticket_number)
    );

    CREATE TABLE IF NOT EXISTS sms_settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      provider TEXT NOT NULL DEFAULT 'demo',
      api_key TEXT NOT NULL DEFAULT '',
      sender_name TEXT NOT NULL DEFAULT 'CAPYWAIT',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sms_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id INTEGER NOT NULL,
      ticket_id INTEGER,
      phone TEXT NOT NULL,
      alert_type TEXT NOT NULL DEFAULT 'general',
      message TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'demo',
      status TEXT NOT NULL DEFAULT 'sent',
      delivery_status TEXT NOT NULL DEFAULT 'demo',
      error_detail TEXT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (service_id) REFERENCES services(id) ON DELETE CASCADE,
      FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      plan TEXT NOT NULL,
      amount_php INTEGER NOT NULL,
      payment_method TEXT NOT NULL,
      reference_no TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'paid',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS support_tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_code TEXT NOT NULL,
      user_id INTEGER NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      category TEXT NOT NULL,
      subject TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  // Safe incremental migrations for existing databases
  const userCols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
  if (!userCols.includes("status")) {
    db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  }
  if (!userCols.includes("subscription_plan")) {
    db.exec("ALTER TABLE users ADD COLUMN subscription_plan TEXT NOT NULL DEFAULT 'trial'");
  }
  if (!userCols.includes("trial_ends_at")) {
    db.exec("ALTER TABLE users ADD COLUMN trial_ends_at TEXT NULL");
  }
  if (!userCols.includes("subscription_ends_at")) {
    db.exec("ALTER TABLE users ADD COLUMN subscription_ends_at TEXT NULL");
  }

  // Normalize legacy roles into 'admin' / 'client' cleanly for role-based enforcement
  db.prepare("UPDATE users SET role = 'admin' WHERE email IN ('capywait@gmail.com', 'admin@capywait.com') AND role NOT IN ('admin', 'client')").run();
  db.prepare("UPDATE users SET role = 'admin' WHERE LOWER(role) IN ('owner', 'admin', 'student') AND id = 1").run();
  db.prepare("UPDATE users SET role = 'client' WHERE role NOT IN ('admin', 'client')").run();

  // Ensure existing local SQLite databases also have admin@capywait.com & client@capywait.com ready
  const existingUsers = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;
  if (existingUsers > 0) {
    const ensureDemoHash = bcrypt.hashSync("password123", 10);
    const ensureTrialEnd = addHoursIso(24);
    const ensureNow = nowIso();
    db.prepare(`
      INSERT OR IGNORE INTO users (
        full_name, email, password_hash, role, status, service_department, member_since,
        notifications, language, dark_mode, subscription_plan, trial_ends_at, subscription_ends_at, created_at
      )
      VALUES ('Capywait Admin', 'admin@capywait.com', ?, 'admin', 'active', 'Queue Administration', 'September 2025', 1, 'English', 0, 'trial', ?, NULL, ?)
    `).run(ensureDemoHash, ensureTrialEnd, ensureNow);
    db.prepare(`
      INSERT OR IGNORE INTO users (
        full_name, email, password_hash, role, status, service_department, member_since,
        notifications, language, dark_mode, subscription_plan, trial_ends_at, subscription_ends_at, created_at
      )
      VALUES ('Juan Dela Cruz', 'client@capywait.com', ?, 'client', 'active', 'Customer', 'September 2025', 1, 'English', 0, 'trial', ?, NULL, ?)
    `).run(ensureDemoHash, ensureTrialEnd, ensureNow);
  }

  // Ensure existing users without a trial_ends_at start with an active 24-hour trial
  const defaultTrialEnd = addHoursIso(24);
  db.prepare(`
    UPDATE users
    SET subscription_plan = COALESCE(NULLIF(subscription_plan, ''), 'trial'),
        trial_ends_at = ?
    WHERE trial_ends_at IS NULL AND subscription_ends_at IS NULL
  `).run(defaultTrialEnd);

  const ticketCols = db.prepare("PRAGMA table_info(tickets)").all().map((c) => c.name);
  if (!ticketCols.includes("user_id")) {
    db.exec("ALTER TABLE tickets ADD COLUMN user_id INTEGER NULL");
  }
  if (!ticketCols.includes("started_at")) {
    db.exec("ALTER TABLE tickets ADD COLUMN started_at TEXT");
    db.exec("UPDATE tickets SET started_at = called_at WHERE started_at IS NULL AND called_at IS NOT NULL");
  }
  if (!ticketCols.includes("custom_est_minutes")) {
    db.exec("ALTER TABLE tickets ADD COLUMN custom_est_minutes INTEGER NULL");
  }
  if (!ticketCols.includes("extra_minutes")) {
    db.exec("ALTER TABLE tickets ADD COLUMN extra_minutes INTEGER NOT NULL DEFAULT 0");
  }
  if (!ticketCols.includes("timer_paused")) {
    db.exec("ALTER TABLE tickets ADD COLUMN timer_paused INTEGER NOT NULL DEFAULT 0");
  }
  if (!ticketCols.includes("paused_elapsed_sec")) {
    db.exec("ALTER TABLE tickets ADD COLUMN paused_elapsed_sec INTEGER NOT NULL DEFAULT 0");
  }
  if (!ticketCols.includes("actual_duration_sec")) {
    db.exec("ALTER TABLE tickets ADD COLUMN actual_duration_sec INTEGER NULL");
  }
  if (!ticketCols.includes("source")) {
    db.exec("ALTER TABLE tickets ADD COLUMN source TEXT NOT NULL DEFAULT 'qr'");
  }

  const smsCols = db.prepare("PRAGMA table_info(sms_logs)").all().map((c) => c.name);
  if (!smsCols.includes("alert_type")) {
    db.exec("ALTER TABLE sms_logs ADD COLUMN alert_type TEXT NOT NULL DEFAULT 'general'");
  }
  if (!smsCols.includes("delivery_status")) {
    db.exec("ALTER TABLE sms_logs ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'demo'");
    db.exec("UPDATE sms_logs SET delivery_status = CASE WHEN provider = 'demo' OR provider = 'local-log' THEN 'demo' WHEN status = 'failed' THEN 'failed' ELSE 'sent' END");
  }
  if (!smsCols.includes("error_detail")) {
    db.exec("ALTER TABLE sms_logs ADD COLUMN error_detail TEXT NULL");
  }

  // Migrate any legacy SQLite local timestamps ("YYYY-MM-DD HH:MM:SS") to proper ISO 8601 UTC strings
  const toIsoIfLegacy = (val) => {
    if (!val) return val;
    const str = String(val).trim();
    if (str.includes("T") && str.endsWith("Z")) return str;
    const parsed = new Date(str.includes("T") ? str : str.replace(" ", "T"));
    return Number.isNaN(parsed.getTime()) ? str : parsed.toISOString();
  };

  const legacyTickets = db.prepare(`
    SELECT id, created_at, called_at, started_at, completed_at
    FROM tickets
    WHERE (created_at IS NOT NULL AND created_at NOT LIKE '%Z')
       OR (called_at IS NOT NULL AND called_at NOT LIKE '%Z')
       OR (started_at IS NOT NULL AND started_at NOT LIKE '%Z')
       OR (completed_at IS NOT NULL AND completed_at NOT LIKE '%Z')
  `).all();

  if (legacyTickets.length) {
    const updateTicketTs = db.prepare(`
      UPDATE tickets
      SET created_at = ?, called_at = ?, started_at = ?, completed_at = ?
      WHERE id = ?
    `);
    const migrateTx = db.transaction((rows) => {
      for (const r of rows) {
        const calledIso = toIsoIfLegacy(r.called_at);
        const startedIso = toIsoIfLegacy(r.started_at || r.called_at);
        updateTicketTs.run(
          toIsoIfLegacy(r.created_at),
          calledIso,
          startedIso,
          toIsoIfLegacy(r.completed_at),
          r.id
        );
      }
    });
    migrateTx(legacyTickets);
  }

  const legacySms = db.prepare(`
    SELECT id, created_at FROM sms_logs
    WHERE created_at IS NOT NULL AND created_at NOT LIKE '%Z'
  `).all();

  if (legacySms.length) {
    const updateSmsTs = db.prepare("UPDATE sms_logs SET created_at = ? WHERE id = ?");
    const migrateSmsTx = db.transaction((rows) => {
      for (const r of rows) {
        updateSmsTs.run(toIsoIfLegacy(r.created_at), r.id);
      }
    });
    migrateSmsTx(legacySms);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_services_user ON services(user_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_service_status ON tickets(service_id, status, ticket_number);
    CREATE INDEX IF NOT EXISTS idx_sms_logs_service ON sms_logs(service_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_sms_logs_ticket_type ON sms_logs(ticket_id, alert_type);
    CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_support_user ON support_tickets(user_id, created_at);
  `);
}

function seedDemoData() {
  const userCount = db.prepare("SELECT COUNT(*) AS count FROM users").get().count;
  if (userCount > 0) return;

  const seedTx = db.transaction(() => {
    const passwordHash = bcrypt.hashSync("password123", 10);
    const createdNow = nowIso();
    const trialEndsAt = addHoursIso(24);

    const userResult = db.prepare(`
      INSERT INTO users (
        full_name, email, password_hash, role, status, service_department, member_since,
        notifications, language, dark_mode, subscription_plan, trial_ends_at, subscription_ends_at, created_at
      )
      VALUES (?, ?, ?, ?, 'active', ?, ?, 1, 'English', 0, 'trial', ?, NULL, ?)
    `).run(
      "Capywait",
      "capywait@gmail.com",
      passwordHash,
      "admin",
      "Information Technology / 3rd Year",
      "September 2025",
      trialEndsAt,
      createdNow
    );

    const userId = userResult.lastInsertRowid;

    // Also seed admin@capywait.com & client@capywait.com so Quick Demo buttons work identically locally and on Supabase
    db.prepare(`
      INSERT OR IGNORE INTO users (
        full_name, email, password_hash, role, status, service_department, member_since,
        notifications, language, dark_mode, subscription_plan, trial_ends_at, subscription_ends_at, created_at
      )
      VALUES (?, ?, ?, 'admin', 'active', 'Queue Administration', 'September 2025', 1, 'English', 0, 'trial', ?, NULL, ?)
    `).run("Capywait Admin", "admin@capywait.com", passwordHash, trialEndsAt, createdNow);

    db.prepare(`
      INSERT OR IGNORE INTO users (
        full_name, email, password_hash, role, status, service_department, member_since,
        notifications, language, dark_mode, subscription_plan, trial_ends_at, subscription_ends_at, created_at
      )
      VALUES (?, ?, ?, 'client', 'active', 'Customer', 'September 2025', 1, 'English', 0, 'trial', ?, NULL, ?)
    `).run("Juan Dela Cruz", "client@capywait.com", passwordHash, trialEndsAt, createdNow);

    db.prepare(`
      INSERT OR IGNORE INTO sms_settings (user_id, provider, api_key, sender_name, enabled, updated_at)
      VALUES (?, 'demo', '', 'CAPYWAIT', 1, ?)
    `).run(userId, createdNow);

    const serviceResult = db.prepare(`
      INSERT INTO services (user_id, name, slug, category, description, open_time, close_time, est_service_minutes, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      userId,
      "Capywait Dental Consultation",
      "capywait-dental",
      "Dental & Medical",
      "Fast, friendly dental checkups and consultations.",
      "08:00",
      "17:00",
      15,
      "open",
      createdNow
    );

    const serviceId = serviceResult.lastInsertRowid;

    const doneCustomers = [
      ["Marco Villanueva", "0917 201 4411", "qr"],
      ["Camille Soriano", "0918 332 8821", "qr"],
      ["Rafael Aquino", "0919 415 2290", "walkin"],
      ["Tricia Mae Gomez", "0920 554 1134", "qr"],
      ["Paolo Mercado", "0917 612 9087", "qr"],
      ["Angelica Cruz", "0927 778 3402", "qr"],
      ["Miguel Torres", "0915 890 4512", "walkin"],
      ["Patricia Lim", "0916 234 7761", "qr"],
      ["Christian Navarro", "0917 981 3345", "qr"],
      ["Bianca Morales", "0928 451 6678", "qr"],
      ["Jerome Castro", "0998 312 4409", "qr"],
      ["Katrina Flores", "0917 509 8823", "walkin"],
      ["Dennis Ramos", "0919 672 1904", "qr"],
      ["Shiela Mae Ocampo", "0926 741 5530", "qr"],
      ["Carlo Fernandez", "0917 834 2218", "qr"],
      ["Nadine Pascual", "0918 923 6147", "qr"],
      ["Kevin Alonzo", "0915 119 7845", "qr"],
      ["Hannah Dizon", "0927 305 9921", "walkin"],
      ["Gabriel Tolentino", "0917 446 7310", "qr"],
      ["Louise Manalo", "0999 587 4012", "qr"],
      ["Vincent De Leon", "0916 698 2543", "qr"],
      ["Alyssa Pangilinan", "0917 725 6089", "qr"],
      ["Ramon Evangelista", "0918 814 3976", "qr"]
    ];

    const insertTicket = db.prepare(`
      INSERT INTO tickets (
        service_id, ticket_number, customer_name, phone, status, sms_alert_sent,
        created_at, called_at, started_at, completed_at,
        custom_est_minutes, extra_minutes, timer_paused, paused_elapsed_sec, actual_duration_sec, source
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertSms = db.prepare(`
      INSERT INTO sms_logs (service_id, ticket_id, phone, alert_type, message, provider, status, delivery_status, error_detail, created_at)
      VALUES (?, ?, ?, ?, ?, 'demo', 'sent', 'demo', NULL, ?)
    `);

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8, 5, 0);

    doneCustomers.forEach(([name, phone, source], idx) => {
      const ticketNumber = idx + 1;
      const durationMin = 12 + (idx % 5);
      const created = new Date(startOfToday.getTime() + idx * 14 * 60000);
      const called = new Date(created.getTime() + 10 * 60000);
      const completed = new Date(called.getTime() + durationMin * 60000);

      const safeCompleted = completed > now ? new Date(now.getTime() - (26 - idx) * 60000) : completed;
      const safeCalled = called > safeCompleted ? new Date(safeCompleted.getTime() - durationMin * 60000) : called;
      const safeCreated = created > safeCalled ? new Date(safeCalled.getTime() - 10 * 60000) : created;

      insertTicket.run(
        serviceId,
        ticketNumber,
        name,
        phone,
        "done",
        1,
        safeCreated.toISOString(),
        safeCalled.toISOString(),
        safeCalled.toISOString(),
        safeCompleted.toISOString(),
        null,
        0,
        0,
        0,
        durationMin * 60,
        source
      );
    });

    const t24Created = new Date(now.getTime() - 25 * 60000);
    const t24Started = new Date(now.getTime() - 3 * 60000);
    const t24Res = insertTicket.run(
      serviceId,
      24,
      "Juan Dela Cruz",
      "0917 123 4567",
      "serving",
      1,
      t24Created.toISOString(),
      t24Started.toISOString(),
      t24Started.toISOString(),
      null,
      null,
      0,
      0,
      0,
      null,
      "qr"
    );

    insertSms.run(
      serviceId,
      t24Res.lastInsertRowid,
      "+639171234567",
      "your_turn",
      "Capywait: Hi Juan Dela Cruz! IT IS YOUR TURN (Ticket #24) at Capywait Dental Consultation. Please proceed to the counter now.",
      t24Started.toISOString()
    );

    const waitingCustomers = [
      [25, "Maria Clara Santos", "0918 456 7890", 1, 20, "qr"],
      [26, "Jose Antonio Reyes", "0917 892 3412", 0, 15, "qr"],
      [27, "Ana Mae Bautista", "0927 654 1123", 0, 11, "walkin"],
      [28, "Mark Anthony Mendoza", "0919 348 9021", 0, 7, "qr"],
      [29, "Clarissa Mae Garcia", "0915 772 4489", 0, 3, "qr"]
    ];

    waitingCustomers.forEach(([num, name, phone, alerted, minsAgo, source]) => {
      const createdAt = new Date(now.getTime() - minsAgo * 60000).toISOString();
      const res = insertTicket.run(
        serviceId,
        num,
        name,
        phone,
        "waiting",
        alerted,
        createdAt,
        null,
        null,
        null,
        null,
        0,
        0,
        0,
        null,
        source
      );

      if (num === 25) {
        insertSms.run(
          serviceId,
          res.lastInsertRowid,
          "+639184567890",
          "you_are_next",
          "Capywait: Hi Maria Clara Santos! You are NEXT in line (Ticket #25) at Capywait Dental Consultation. Get ready!",
          t24Started.toISOString()
        );
      }
    });
  });

  seedTx();
}

initSchema();
seedDemoData();

module.exports = { db, nowIso, addHoursIso };

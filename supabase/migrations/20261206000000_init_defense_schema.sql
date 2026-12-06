-- ============================================================================
-- Capywait — Digital Customer Queue Management System
-- Normalized PostgreSQL (3NF) Schema + Role-Based Row-Level Security (RLS)
-- Migration: 20261206000000_init_defense_schema.sql
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. CORE USERS & ROLE TABLE (public.profiles)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.profiles (
  id                   UUID         PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name            VARCHAR(120) NOT NULL,
  email                VARCHAR(180) UNIQUE NOT NULL,
  role                 VARCHAR(20)  NOT NULL DEFAULT 'client'
                                    CHECK (role IN ('admin', 'client')),
  status               VARCHAR(20)  NOT NULL DEFAULT 'active'
                                    CHECK (status IN ('active', 'inactive')),
  service_department   VARCHAR(140) NOT NULL DEFAULT '',
  member_since         VARCHAR(40)  NOT NULL DEFAULT '',
  notifications        BOOLEAN      NOT NULL DEFAULT TRUE,
  language             VARCHAR(20)  NOT NULL DEFAULT 'English'
                                    CHECK (language IN ('English', 'Filipino', 'Cebuano')),
  dark_mode            BOOLEAN      NOT NULL DEFAULT FALSE,
  subscription_plan    VARCHAR(20)  NOT NULL DEFAULT 'trial'
                                    CHECK (subscription_plan IN ('trial', 'monthly', 'yearly')),
  trial_ends_at        TIMESTAMPTZ  DEFAULT (NOW() + INTERVAL '24 hours'),
  subscription_ends_at TIMESTAMPTZ,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_profiles_role   ON public.profiles (role);
CREATE INDEX IF NOT EXISTS idx_profiles_status ON public.profiles (status);
CREATE INDEX IF NOT EXISTS idx_profiles_email  ON public.profiles (email);

-- ============================================================================
-- 2. NORMALIZED LOOKUP TABLES (3NF)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.service_categories (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  name       VARCHAR(80) UNIQUE NOT NULL,
  icon       VARCHAR(16) NOT NULL DEFAULT '🎟️',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.subscription_plans (
  id            VARCHAR(20)   PRIMARY KEY CHECK (id IN ('trial', 'monthly', 'yearly')),
  name          VARCHAR(80)   NOT NULL,
  price_php     NUMERIC(10,2) NOT NULL CHECK (price_php >= 0),
  duration_days INTEGER       NOT NULL CHECK (duration_days > 0),
  description   TEXT          NOT NULL,
  is_popular    BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Seed normalized lookup records idempotently
INSERT INTO public.service_categories (name, icon) VALUES
  ('Dental & Medical',           '🦷'),
  ('Salon & Spa',                '💇'),
  ('School & Registrar',         '🎓'),
  ('Government & Public Office', '🏛️'),
  ('Food & Cafe',                '☕'),
  ('Banking & Finance',          '🏦'),
  ('Customer Support',           '🎧'),
  ('Repair & Auto',              '🔧'),
  ('Other',                      '🎟️')
ON CONFLICT (name) DO NOTHING;

INSERT INTO public.subscription_plans (id, name, price_php, duration_days, description, is_popular) VALUES
  ('trial',   '1-Day Free Trial', 0.00,    1,   '24 hours full access to all Capywait features.',          FALSE),
  ('monthly', 'Pro Monthly',      299.00,  30,  'Flexible monthly billing with unlimited queues and SMS.', TRUE),
  ('yearly',  'Pro Yearly',       2990.00, 365, '365 days full access — save 2 months (~17%).',            FALSE)
ON CONFLICT (id) DO NOTHING;

-- ============================================================================
-- 3. NORMALIZED DOMAIN TABLES (3NF)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.services (
  id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID         NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  category_id         UUID         NOT NULL REFERENCES public.service_categories(id) ON DELETE RESTRICT,
  name                VARCHAR(120) NOT NULL,
  slug                VARCHAR(100) UNIQUE NOT NULL,
  description         VARCHAR(200) NOT NULL,
  open_time           TIME         NOT NULL DEFAULT '08:00',
  close_time          TIME         NOT NULL DEFAULT '17:00',
  est_service_minutes INTEGER      NOT NULL DEFAULT 15
                                   CHECK (est_service_minutes BETWEEN 1 AND 240),
  status              VARCHAR(20)  NOT NULL DEFAULT 'open'
                                   CHECK (status IN ('open', 'paused')),
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_services_hours CHECK (close_time > open_time)
);

CREATE INDEX IF NOT EXISTS idx_services_user_id     ON public.services (user_id);
CREATE INDEX IF NOT EXISTS idx_services_category_id ON public.services (category_id);
CREATE INDEX IF NOT EXISTS idx_services_status      ON public.services (status);

CREATE TABLE IF NOT EXISTS public.tickets (
  id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id          UUID         NOT NULL REFERENCES public.services(id) ON DELETE CASCADE,
  user_id             UUID         NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  ticket_number       INTEGER      NOT NULL CHECK (ticket_number > 0),
  customer_name       VARCHAR(120) NOT NULL,
  phone               VARCHAR(30)  NOT NULL DEFAULT '',
  status              VARCHAR(20)  NOT NULL DEFAULT 'waiting'
                                   CHECK (status IN ('waiting', 'serving', 'done', 'skipped', 'cancelled')),
  source              VARCHAR(20)  NOT NULL DEFAULT 'qr'
                                   CHECK (source IN ('qr', 'walkin')),
  sms_alert_sent      BOOLEAN      NOT NULL DEFAULT FALSE,
  custom_est_minutes  INTEGER      NULL CHECK (custom_est_minutes IS NULL OR custom_est_minutes BETWEEN 1 AND 240),
  extra_minutes       INTEGER      NOT NULL DEFAULT 0,
  timer_paused        BOOLEAN      NOT NULL DEFAULT FALSE,
  paused_elapsed_sec  INTEGER      NOT NULL DEFAULT 0 CHECK (paused_elapsed_sec >= 0),
  actual_duration_sec INTEGER      NULL CHECK (actual_duration_sec IS NULL OR actual_duration_sec >= 0),
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  called_at           TIMESTAMPTZ,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  CONSTRAINT uq_tickets_service_number UNIQUE (service_id, ticket_number)
);

CREATE INDEX IF NOT EXISTS idx_tickets_service_status ON public.tickets (service_id, status, ticket_number);
CREATE INDEX IF NOT EXISTS idx_tickets_user_id        ON public.tickets (user_id);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at     ON public.tickets (created_at DESC);

CREATE TABLE IF NOT EXISTS public.sms_settings (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        UNIQUE NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  provider    VARCHAR(20) NOT NULL DEFAULT 'demo'
                          CHECK (provider IN ('demo', 'textbee', 'semaphore')),
  api_key     TEXT        NOT NULL DEFAULT '',
  sender_name VARCHAR(20) NOT NULL DEFAULT 'CAPYWAIT',
  enabled     BOOLEAN     NOT NULL DEFAULT TRUE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.sms_logs (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id      UUID        NOT NULL REFERENCES public.services(id) ON DELETE CASCADE,
  ticket_id       UUID        NULL REFERENCES public.tickets(id) ON DELETE SET NULL,
  phone           VARCHAR(30) NOT NULL,
  alert_type      VARCHAR(30) NOT NULL DEFAULT 'general'
                              CHECK (alert_type IN ('general', 'you_are_next', 'five_min_warning', 'your_turn', 'manual_ping', 'test_sms')),
  message         TEXT        NOT NULL,
  provider        VARCHAR(20) NOT NULL DEFAULT 'demo'
                              CHECK (provider IN ('demo', 'textbee', 'semaphore')),
  delivery_status VARCHAR(20) NOT NULL DEFAULT 'demo'
                              CHECK (delivery_status IN ('sent', 'failed', 'demo')),
  error_detail    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sms_logs_service_created ON public.sms_logs (service_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_logs_ticket_type     ON public.sms_logs (ticket_id, alert_type);

CREATE TABLE IF NOT EXISTS public.payments (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID          NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  plan_id        VARCHAR(20)   NOT NULL REFERENCES public.subscription_plans(id) ON DELETE RESTRICT,
  amount_php     NUMERIC(10,2) NOT NULL CHECK (amount_php >= 0),
  payment_method VARCHAR(20)   NOT NULL CHECK (payment_method IN ('GCash', 'Maya', 'Card')),
  reference_no   VARCHAR(40)   UNIQUE NOT NULL,
  status         VARCHAR(20)   NOT NULL DEFAULT 'paid'
                               CHECK (status IN ('paid', 'pending', 'failed', 'refunded')),
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payments_user_created ON public.payments (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_plan_id      ON public.payments (plan_id);

CREATE TABLE IF NOT EXISTS public.support_tickets (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_code VARCHAR(20)  UNIQUE NOT NULL,
  user_id     UUID         NULL REFERENCES public.profiles(id) ON DELETE SET NULL,
  name        VARCHAR(120) NOT NULL,
  email       VARCHAR(180) NOT NULL,
  category    VARCHAR(40)  NOT NULL
                           CHECK (category IN ('Technical Issue', 'Billing & Subscription', 'SMS Alerts', 'Feature Request', 'General Inquiry')),
  subject     VARCHAR(150) NOT NULL,
  message     TEXT         NOT NULL CHECK (char_length(message) BETWEEN 5 AND 1000),
  status      VARCHAR(20)  NOT NULL DEFAULT 'open'
                           CHECK (status IN ('open', 'in_progress', 'resolved')),
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_support_tickets_user_id ON public.support_tickets (user_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status  ON public.support_tickets (status, created_at DESC);

-- ============================================================================
-- 4. FUNCTIONS & TRIGGERS (Auto-Profile on Signup + updated_at + Role Helpers)
-- ============================================================================

-- Safe SECURITY DEFINER role helpers prevent RLS infinite recursion on public.profiles
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role = 'admin'
      AND status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION public.current_user_role()
RETURNS VARCHAR
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT role FROM public.profiles WHERE id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_full_name VARCHAR(120);
  v_member_since VARCHAR(40);
BEGIN
  v_full_name := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data ->> 'full_name'), ''),
    split_part(COALESCE(NEW.email, 'User'), '@', 1)
  );
  v_member_since := to_char(NOW(), 'FMMonth YYYY');

  INSERT INTO public.profiles (
    id,
    full_name,
    email,
    role,
    status,
    member_since,
    subscription_plan,
    trial_ends_at
  )
  VALUES (
    NEW.id,
    v_full_name,
    LOWER(COALESCE(NEW.email, '')),
    'client',
    'active',
    v_member_since,
    'trial',
    NOW() + INTERVAL '24 hours'
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.sms_settings (user_id, provider, api_key, sender_name, enabled)
  VALUES (NEW.id, 'demo', '', 'CAPYWAIT', TRUE)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_services_updated_at ON public.services;
CREATE TRIGGER trg_services_updated_at
  BEFORE UPDATE ON public.services
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_sms_settings_updated_at ON public.sms_settings;
CREATE TRIGGER trg_sms_settings_updated_at
  BEFORE UPDATE ON public.sms_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_support_tickets_updated_at ON public.support_tickets;
CREATE TRIGGER trg_support_tickets_updated_at
  BEFORE UPDATE ON public.support_tickets
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

-- Helper RPC to atomically generate next ticket number for a service
CREATE OR REPLACE FUNCTION public.join_service_queue(
  p_service_id UUID,
  p_customer_name VARCHAR,
  p_phone VARCHAR DEFAULT '',
  p_source VARCHAR DEFAULT 'qr',
  p_custom_est_minutes INTEGER DEFAULT NULL
)
RETURNS public.tickets
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_service public.services;
  v_next_num INTEGER;
  v_ticket public.tickets;
BEGIN
  SELECT * INTO v_service FROM public.services WHERE id = p_service_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Service not found.';
  END IF;

  IF p_source = 'qr' AND v_service.status <> 'open' THEN
    RAISE EXCEPTION 'This queue is currently paused and not accepting new tickets.';
  END IF;

  SELECT COALESCE(MAX(ticket_number), 0) + 1
    INTO v_next_num
    FROM public.tickets
   WHERE service_id = p_service_id;

  INSERT INTO public.tickets (
    service_id,
    user_id,
    ticket_number,
    customer_name,
    phone,
    status,
    source,
    custom_est_minutes
  )
  VALUES (
    p_service_id,
    auth.uid(),
    v_next_num,
    TRIM(p_customer_name),
    COALESCE(TRIM(p_phone), ''),
    'waiting',
    COALESCE(p_source, 'qr'),
    p_custom_est_minutes
  )
  RETURNING * INTO v_ticket;

  RETURN v_ticket;
END;
$$;

-- Safe public QR status RPC (returns service metadata + live counts without exposing other customers' PII)
CREATE OR REPLACE FUNCTION public.get_public_service_status(p_slug VARCHAR)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_svc public.services;
  v_cat_name VARCHAR(80);
  v_serving public.tickets;
  v_waiting_count INTEGER;
  v_sms_provider VARCHAR(20);
  v_sms_enabled BOOLEAN;
  v_sms_has_key BOOLEAN;
BEGIN
  SELECT *
    INTO v_svc
    FROM public.services
   WHERE LOWER(slug) = LOWER(TRIM(p_slug))
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT name
    INTO v_cat_name
    FROM public.service_categories
   WHERE id = v_svc.category_id;

  SELECT * INTO v_serving
    FROM public.tickets
   WHERE service_id = v_svc.id AND status = 'serving'
   ORDER BY ticket_number ASC
   LIMIT 1;

  SELECT COUNT(*) INTO v_waiting_count
    FROM public.tickets
   WHERE service_id = v_svc.id AND status = 'waiting';

  SELECT provider, enabled, (NULLIF(TRIM(api_key), '') IS NOT NULL)
    INTO v_sms_provider, v_sms_enabled, v_sms_has_key
    FROM public.sms_settings
   WHERE user_id = v_svc.user_id
   LIMIT 1;

  RETURN jsonb_build_object(
    'service', jsonb_build_object(
      'id', v_svc.id,
      'user_id', v_svc.user_id,
      'name', v_svc.name,
      'slug', v_svc.slug,
      'category', COALESCE(v_cat_name, 'Other'),
      'description', v_svc.description,
      'open_time', to_char(v_svc.open_time, 'HH24:MI'),
      'close_time', to_char(v_svc.close_time, 'HH24:MI'),
      'est_service_minutes', v_svc.est_service_minutes,
      'status', v_svc.status
    ),
    'now_serving', CASE WHEN v_serving.id IS NULL THEN NULL ELSE jsonb_build_object(
      'ticket_number', v_serving.ticket_number,
      'started_at', COALESCE(v_serving.started_at, v_serving.called_at, v_serving.created_at),
      'custom_est_minutes', v_serving.custom_est_minutes,
      'extra_minutes', v_serving.extra_minutes,
      'timer_paused', v_serving.timer_paused,
      'paused_elapsed_sec', v_serving.paused_elapsed_sec
    ) END,
    'waiting_count', COALESCE(v_waiting_count, 0),
    'sms_provider', COALESCE(v_sms_provider, 'demo'),
    'sms_enabled', COALESCE(v_sms_enabled, TRUE),
    'sms_has_key', COALESCE(v_sms_has_key, FALSE)
  );
END;
$$;

-- Safe public QR ticket polling RPC (scoped strictly to the unguessable UUID ticket_id)
CREATE OR REPLACE FUNCTION public.get_public_ticket_status(p_ticket_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ticket public.tickets;
  v_svc public.services;
  v_cat_name VARCHAR(80);
  v_serving public.tickets;
  v_waiting_ahead INTEGER := 0;
  v_alerts JSONB := '[]'::jsonb;
  v_sms_provider VARCHAR(20);
  v_sms_enabled BOOLEAN;
  v_sms_has_key BOOLEAN;
BEGIN
  SELECT * INTO v_ticket FROM public.tickets WHERE id = p_ticket_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT *
    INTO v_svc
    FROM public.services
   WHERE id = v_ticket.service_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT name
    INTO v_cat_name
    FROM public.service_categories
   WHERE id = v_svc.category_id;

  SELECT * INTO v_serving
    FROM public.tickets
   WHERE service_id = v_svc.id AND status = 'serving'
   ORDER BY ticket_number ASC
   LIMIT 1;

  IF v_ticket.status = 'waiting' THEN
    SELECT COUNT(*) INTO v_waiting_ahead
      FROM public.tickets
     WHERE service_id = v_svc.id
       AND status = 'waiting'
       AND ticket_number < v_ticket.ticket_number;
  END IF;

  SELECT COALESCE(jsonb_agg(row_obj ORDER BY created_at DESC), '[]'::jsonb)
    INTO v_alerts
    FROM (
      SELECT jsonb_build_object(
        'id', l.id,
        'serviceId', l.service_id,
        'ticketId', l.ticket_id,
        'phone', l.phone,
        'alertType', l.alert_type,
        'message', l.message,
        'provider', l.provider,
        'deliveryStatus', l.delivery_status,
        'errorDetail', l.error_detail,
        'createdAt', l.created_at
      ) AS row_obj,
      l.created_at
      FROM public.sms_logs l
      WHERE l.ticket_id = v_ticket.id
      ORDER BY l.created_at DESC
      LIMIT 10
    ) sub;

  SELECT provider, enabled, (NULLIF(TRIM(api_key), '') IS NOT NULL)
    INTO v_sms_provider, v_sms_enabled, v_sms_has_key
    FROM public.sms_settings
   WHERE user_id = v_svc.user_id
   LIMIT 1;

  RETURN jsonb_build_object(
    'ticket', to_jsonb(v_ticket),
    'service', jsonb_build_object(
      'id', v_svc.id,
      'user_id', v_svc.user_id,
      'name', v_svc.name,
      'slug', v_svc.slug,
      'category', COALESCE(v_cat_name, 'Other'),
      'open_time', to_char(v_svc.open_time, 'HH24:MI'),
      'close_time', to_char(v_svc.close_time, 'HH24:MI'),
      'est_service_minutes', v_svc.est_service_minutes,
      'status', v_svc.status
    ),
    'now_serving', CASE WHEN v_serving.id IS NULL THEN NULL ELSE jsonb_build_object(
      'ticket_number', v_serving.ticket_number,
      'started_at', COALESCE(v_serving.started_at, v_serving.called_at, v_serving.created_at),
      'custom_est_minutes', v_serving.custom_est_minutes,
      'extra_minutes', v_serving.extra_minutes,
      'timer_paused', v_serving.timer_paused,
      'paused_elapsed_sec', v_serving.paused_elapsed_sec
    ) END,
    'waiting_ahead', COALESCE(v_waiting_ahead, 0),
    'latest_alerts', v_alerts,
    'sms_provider', COALESCE(v_sms_provider, 'demo'),
    'sms_enabled', COALESCE(v_sms_enabled, TRUE),
    'sms_has_key', COALESCE(v_sms_has_key, FALSE)
  );
END;
$$;

-- Safe public QR leave-queue RPC (cancels a single waiting ticket by UUID)
CREATE OR REPLACE FUNCTION public.leave_public_ticket(p_ticket_id UUID)
RETURNS public.tickets
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ticket public.tickets;
BEGIN
  SELECT * INTO v_ticket FROM public.tickets WHERE id = p_ticket_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ticket not found.';
  END IF;
  IF v_ticket.status <> 'waiting' THEN
    RAISE EXCEPTION 'Cannot leave queue when ticket is already %.', v_ticket.status;
  END IF;

  UPDATE public.tickets
     SET status = 'cancelled',
         completed_at = NOW()
   WHERE id = p_ticket_id
   RETURNING * INTO v_ticket;

  RETURN v_ticket;
END;
$$;

-- ============================================================================
-- 5. ROW-LEVEL SECURITY (RLS) — ADMIN vs. CLIENT ROLE ENFORCEMENT
-- ============================================================================

ALTER TABLE public.profiles           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.service_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.services           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tickets            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_settings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_logs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_tickets    ENABLE ROW LEVEL SECURITY;

-- ---- public.profiles ----
DROP POLICY IF EXISTS "profiles_client_select_own"  ON public.profiles;
DROP POLICY IF EXISTS "profiles_client_insert_own"  ON public.profiles;
DROP POLICY IF EXISTS "profiles_client_update_own"  ON public.profiles;
DROP POLICY IF EXISTS "profiles_admin_all"          ON public.profiles;

CREATE POLICY "profiles_client_select_own"
  ON public.profiles FOR SELECT
  USING (auth.uid() = id);

CREATE POLICY "profiles_client_insert_own"
  ON public.profiles FOR INSERT
  WITH CHECK (auth.uid() = id AND role = 'client');

CREATE POLICY "profiles_client_update_own"
  ON public.profiles FOR UPDATE
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id AND role = public.current_user_role());

CREATE POLICY "profiles_admin_all"
  ON public.profiles FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.service_categories ----
DROP POLICY IF EXISTS "categories_read_all"  ON public.service_categories;
DROP POLICY IF EXISTS "categories_admin_all" ON public.service_categories;

CREATE POLICY "categories_read_all"
  ON public.service_categories FOR SELECT
  USING (TRUE);

CREATE POLICY "categories_admin_all"
  ON public.service_categories FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.subscription_plans ----
DROP POLICY IF EXISTS "plans_read_all"  ON public.subscription_plans;
DROP POLICY IF EXISTS "plans_admin_all" ON public.subscription_plans;

CREATE POLICY "plans_read_all"
  ON public.subscription_plans FOR SELECT
  USING (TRUE);

CREATE POLICY "plans_admin_all"
  ON public.subscription_plans FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.services ----
DROP POLICY IF EXISTS "services_public_select_open" ON public.services;
DROP POLICY IF EXISTS "services_client_select_own"  ON public.services;
DROP POLICY IF EXISTS "services_client_insert_own"  ON public.services;
DROP POLICY IF EXISTS "services_client_update_own"  ON public.services;
DROP POLICY IF EXISTS "services_admin_all"          ON public.services;

CREATE POLICY "services_public_select_open"
  ON public.services FOR SELECT
  USING (status IN ('open', 'paused'));

CREATE POLICY "services_client_select_own"
  ON public.services FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "services_client_insert_own"
  ON public.services FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "services_client_update_own"
  ON public.services FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "services_admin_all"
  ON public.services FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.tickets ----
DROP POLICY IF EXISTS "tickets_client_select_own" ON public.tickets;
DROP POLICY IF EXISTS "tickets_client_insert_own" ON public.tickets;
DROP POLICY IF EXISTS "tickets_client_update_own" ON public.tickets;
DROP POLICY IF EXISTS "tickets_admin_all"         ON public.tickets;

CREATE POLICY "tickets_client_select_own"
  ON public.tickets FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "tickets_client_insert_own"
  ON public.tickets FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "tickets_client_update_own"
  ON public.tickets FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "tickets_admin_all"
  ON public.tickets FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.sms_settings ----
DROP POLICY IF EXISTS "sms_settings_client_select_own" ON public.sms_settings;
DROP POLICY IF EXISTS "sms_settings_client_insert_own" ON public.sms_settings;
DROP POLICY IF EXISTS "sms_settings_client_update_own" ON public.sms_settings;
DROP POLICY IF EXISTS "sms_settings_admin_all"         ON public.sms_settings;

CREATE POLICY "sms_settings_client_select_own"
  ON public.sms_settings FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "sms_settings_client_insert_own"
  ON public.sms_settings FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "sms_settings_client_update_own"
  ON public.sms_settings FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "sms_settings_admin_all"
  ON public.sms_settings FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.sms_logs ----
DROP POLICY IF EXISTS "sms_logs_client_select_own" ON public.sms_logs;
DROP POLICY IF EXISTS "sms_logs_admin_all"         ON public.sms_logs;

CREATE POLICY "sms_logs_client_select_own"
  ON public.sms_logs FOR SELECT
  USING (
    EXISTS (
      SELECT 1
      FROM public.tickets t
      WHERE t.id = sms_logs.ticket_id
        AND t.user_id = auth.uid()
    )
  );

CREATE POLICY "sms_logs_admin_all"
  ON public.sms_logs FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.payments ----
DROP POLICY IF EXISTS "payments_client_select_own" ON public.payments;
DROP POLICY IF EXISTS "payments_client_insert_own" ON public.payments;
DROP POLICY IF EXISTS "payments_admin_all"         ON public.payments;

CREATE POLICY "payments_client_select_own"
  ON public.payments FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "payments_client_insert_own"
  ON public.payments FOR INSERT
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "payments_admin_all"
  ON public.payments FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ---- public.support_tickets ----
DROP POLICY IF EXISTS "support_client_select_own" ON public.support_tickets;
DROP POLICY IF EXISTS "support_client_insert_own" ON public.support_tickets;
DROP POLICY IF EXISTS "support_client_update_own" ON public.support_tickets;
DROP POLICY IF EXISTS "support_admin_all"         ON public.support_tickets;

CREATE POLICY "support_client_select_own"
  ON public.support_tickets FOR SELECT
  USING (auth.uid() = user_id);

CREATE POLICY "support_client_insert_own"
  ON public.support_tickets FOR INSERT
  WITH CHECK (auth.uid() = user_id OR user_id IS NULL);

CREATE POLICY "support_client_update_own"
  ON public.support_tickets FOR UPDATE
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "support_admin_all"
  ON public.support_tickets FOR ALL
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ============================================================================
-- 6. EXPLICIT ROLE GRANTS (authenticated & anon)
-- Ensures Supabase PostgREST queries & RPCs never hit "permission denied"
-- ============================================================================

GRANT USAGE ON SCHEMA public TO anon, authenticated;

GRANT SELECT ON public.service_categories, public.subscription_plans, public.services TO anon;
GRANT INSERT ON public.support_tickets TO anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO anon, authenticated;

GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.current_user_role() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.join_service_queue(UUID, VARCHAR, VARCHAR, VARCHAR, INTEGER) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_service_status(VARCHAR) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_ticket_status(UUID) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.leave_public_ticket(UUID) TO anon, authenticated;


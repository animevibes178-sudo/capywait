-- ============================================================================
-- Capywait — Academic Database Defense Demo Queries
-- Run any section live inside Supabase Dashboard -> SQL Editor
-- ============================================================================

-- ============================================================================
-- SECTION 1: PROMOTE AN ADMIN & SEED REALISTIC SAMPLE DATA
-- (First sign up at least one user in Capywait or Supabase Auth -> Users)
-- ============================================================================

-- 1A. Backfill any auth.users missing from public.profiles & promote admin@capywait.com to 'admin':
INSERT INTO public.profiles (id, full_name, email, role, status, member_since, subscription_plan, trial_ends_at)
SELECT
  u.id,
  COALESCE(NULLIF(TRIM(u.raw_user_meta_data ->> 'full_name'), ''), split_part(u.email, '@', 1)),
  LOWER(u.email),
  CASE WHEN LOWER(u.email) IN ('admin@capywait.com', 'capywait@gmail.com') THEN 'admin' ELSE 'client' END,
  'active',
  to_char(NOW(), 'FMMonth YYYY'),
  'trial',
  NOW() + INTERVAL '24 hours'
FROM auth.users u
ON CONFLICT (id) DO NOTHING;

UPDATE public.profiles
SET role = 'admin',
    service_department = 'Information Technology / 3rd Year',
    subscription_plan = 'monthly',
    subscription_ends_at = NOW() + INTERVAL '30 days'
WHERE email IN ('admin@capywait.com', 'capywait@gmail.com');

-- 1B. Seed sample Services, Tickets, Payments, and Support Tickets for the admin user:
DO $$
DECLARE
  v_admin_id      UUID;
  v_client_id     UUID;
  v_cat_dental    UUID;
  v_cat_registrar UUID;
  v_svc_dental    UUID;
  v_svc_registrar UUID;
BEGIN
  SELECT id INTO v_admin_id FROM public.profiles WHERE role = 'admin' ORDER BY created_at ASC LIMIT 1;
  SELECT id INTO v_client_id FROM public.profiles WHERE role = 'client' ORDER BY created_at ASC LIMIT 1;

  IF v_admin_id IS NULL THEN
    RAISE NOTICE 'No admin profile found yet. Sign up in Supabase Auth and run Step 1A first.';
    RETURN;
  END IF;

  SELECT id INTO v_cat_dental    FROM public.service_categories WHERE name = 'Dental & Medical';
  SELECT id INTO v_cat_registrar FROM public.service_categories WHERE name = 'School & Registrar';

  -- Insert 2 sample services
  INSERT INTO public.services (user_id, category_id, name, slug, description, open_time, close_time, est_service_minutes, status)
  VALUES
    (v_admin_id, v_cat_dental,    'Capywait Dental Consultation', 'capywait-dental',    'Fast, friendly dental checkups and consultations.', '08:00', '17:00', 15, 'open'),
    (v_admin_id, v_cat_registrar, 'University Registrar Window 1', 'registrar-window-1', 'Transcript requests, enrollment clearances, and ID validation.', '08:00', '16:30', 10, 'open')
  ON CONFLICT (slug) DO NOTHING;

  SELECT id INTO v_svc_dental    FROM public.services WHERE slug = 'capywait-dental';
  SELECT id INTO v_svc_registrar FROM public.services WHERE slug = 'registrar-window-1';

  -- Insert sample queue tickets across statuses (done, serving, waiting, skipped)
  INSERT INTO public.tickets (service_id, user_id, ticket_number, customer_name, phone, status, source, sms_alert_sent, actual_duration_sec, called_at, started_at, completed_at)
  VALUES
    (v_svc_dental,    v_client_id, 1, 'Marco Villanueva',   '+639172014411', 'done',    'qr',     TRUE,  780,  NOW() - INTERVAL '45 minutes', NOW() - INTERVAL '45 minutes', NOW() - INTERVAL '32 minutes'),
    (v_svc_dental,    NULL,        2, 'Camille Soriano',    '+639183328821', 'done',    'walkin', TRUE,  900,  NOW() - INTERVAL '30 minutes', NOW() - INTERVAL '30 minutes', NOW() - INTERVAL '15 minutes'),
    (v_svc_dental,    v_client_id, 3, 'Juan Dela Cruz',     '+639171234567', 'serving', 'qr',     TRUE,  NULL, NOW() - INTERVAL '4 minutes',  NOW() - INTERVAL '4 minutes',  NULL),
    (v_svc_dental,    NULL,        4, 'Maria Clara Santos', '+639184567890', 'waiting', 'qr',     TRUE,  NULL, NULL,                          NULL,                          NULL),
    (v_svc_dental,    NULL,        5, 'Jose Antonio Reyes', '+639178923412', 'waiting', 'walkin', FALSE, NULL, NULL,                          NULL,                          NULL),
    (v_svc_registrar, v_client_id, 1, 'Ana Mae Bautista',   '+639276541123', 'done',    'qr',     TRUE,  600,  NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '20 minutes', NOW() - INTERVAL '10 minutes'),
    (v_svc_registrar, NULL,        2, 'Mark Mendoza',       '+639193489021', 'waiting', 'qr',     FALSE, NULL, NULL,                          NULL,                          NULL)
  ON CONFLICT (service_id, ticket_number) DO NOTHING;

  -- Insert sample payment receipts
  INSERT INTO public.payments (user_id, plan_id, amount_php, payment_method, reference_no, status)
  VALUES
    (v_admin_id, 'monthly', 299.00,  'GCash', 'CAPY-2026-DEMO01', 'paid'),
    (v_admin_id, 'yearly',  2990.00, 'Maya',  'CAPY-2026-DEMO02', 'paid')
  ON CONFLICT (reference_no) DO NOTHING;

  -- Insert sample support tickets
  INSERT INTO public.support_tickets (ticket_code, user_id, name, email, category, subject, message, status)
  VALUES
    ('SUP-1001', v_admin_id,  'Capywait Admin', 'capywait@gmail.com',  'SMS Alerts',             'TextBee Android Gateway Setup', 'Confirming GSM-7 single-segment alert delivery for waiting customers.', 'resolved'),
    ('SUP-1002', v_client_id, 'Juan Dela Cruz', 'client@capywait.com', 'General Inquiry',        'Browser refresh ticket safety', 'Does refreshing my mobile browser keep my active queue ticket spot?',   'open')
  ON CONFLICT (ticket_code) DO NOTHING;
END $$;


-- ============================================================================
-- SECTION 2: DDL INSPECTION & SCHEMA VERIFICATION QUERIES
-- ============================================================================

-- 2A. List all normalized tables in public schema with row counts & RLS status
SELECT
  c.relname        AS table_name,
  c.relrowsecurity AS rls_enabled,
  (SELECT COUNT(*) FROM information_schema.columns col
    WHERE col.table_schema = 'public' AND col.table_name = c.relname) AS column_count
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
ORDER BY c.relname;

-- 2B. Inspect all Primary Keys, Foreign Keys, Unique, and Check constraints
SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  kcu.column_name,
  ccu.table_name  AS foreign_table,
  ccu.column_name AS foreign_column,
  rc.delete_rule
FROM information_schema.table_constraints tc
LEFT JOIN information_schema.key_column_usage kcu
  ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
LEFT JOIN information_schema.constraint_column_usage ccu
  ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
LEFT JOIN information_schema.referential_constraints rc
  ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema
WHERE tc.table_schema = 'public'
ORDER BY tc.table_name, tc.constraint_type, tc.constraint_name;

-- 2C. Inspect all active Row-Level Security (RLS) policies for Admin vs. Client
SELECT
  tablename  AS table_name,
  policyname AS policy_name,
  cmd        AS command,
  qual       AS using_expression,
  with_check AS with_check_expression
FROM pg_policies
WHERE schemaname = 'public'
ORDER BY tablename, policyname;


-- ============================================================================
-- SECTION 3: DML DEMONSTRATION QUERIES (INSERT / UPDATE / DELETE)
-- ============================================================================

-- 3A. INSERT a new support ticket
INSERT INTO public.support_tickets (ticket_code, name, email, category, subject, message, status)
VALUES ('SUP-9901', 'Defense Panelist', 'panel@university.edu.ph', 'Feature Request', 'Live Defense Check', 'Verifying live PostgreSQL DML insert and constraint validation.', 'open')
RETURNING ticket_code, name, category, status, created_at;

-- 3B. UPDATE the ticket status from 'open' to 'resolved'
UPDATE public.support_tickets
SET status = 'resolved'
WHERE ticket_code = 'SUP-9901'
RETURNING ticket_code, status, updated_at;

-- 3C. DELETE the temporary defense test row
DELETE FROM public.support_tickets
WHERE ticket_code = 'SUP-9901'
RETURNING ticket_code, subject;


-- ============================================================================
-- SECTION 4: DQL ANALYTICAL QUERIES (INNER JOIN, LEFT JOIN, GROUP BY, AGGREGATES)
-- ============================================================================

-- 4A. Service Queue Performance Report (INNER JOIN + LEFT JOIN + GROUP BY + COUNT/AVG)
SELECT
  s.name                                                     AS service_name,
  sc.name                                                    AS category_name,
  p.full_name                                                AS owner_name,
  s.est_service_minutes                                      AS default_est_min,
  COUNT(t.id)                                                AS total_tickets,
  COUNT(t.id) FILTER (WHERE t.status = 'waiting')            AS waiting_now,
  COUNT(t.id) FILTER (WHERE t.status = 'done')               AS served_count,
  ROUND(AVG(t.actual_duration_sec) FILTER (WHERE t.status = 'done') / 60.0, 1) AS avg_actual_min
FROM public.services s
INNER JOIN public.service_categories sc ON sc.id = s.category_id
INNER JOIN public.profiles p            ON p.id = s.user_id
LEFT  JOIN public.tickets t             ON t.service_id = s.id
GROUP BY s.id, s.name, sc.name, p.full_name, s.est_service_minutes
ORDER BY total_tickets DESC, s.name ASC;

-- 4B. Subscription Revenue Summary by Plan & Payment Method (INNER JOIN + GROUP BY + SUM)
SELECT
  sp.name                 AS plan_name,
  pay.payment_method,
  COUNT(pay.id)           AS transaction_count,
  SUM(pay.amount_php)     AS total_revenue_php,
  MAX(pay.created_at)     AS latest_payment_at
FROM public.payments pay
INNER JOIN public.subscription_plans sp ON sp.id = pay.plan_id
WHERE pay.status = 'paid'
GROUP BY sp.name, pay.payment_method
ORDER BY total_revenue_php DESC;

-- 4C. Support Tickets Overview by Category & Status (LEFT JOIN + GROUP BY)
SELECT
  st.category,
  st.status,
  COUNT(st.id) AS ticket_count,
  MIN(st.created_at) AS oldest_ticket_at
FROM public.support_tickets st
LEFT JOIN public.profiles p ON p.id = st.user_id
GROUP BY st.category, st.status
ORDER BY st.category, ticket_count DESC;

-- 4D. Live Waiting Queue Board with Owner & Category Details (Multi-Table INNER JOIN)
SELECT
  s.name          AS service_name,
  sc.name         AS category,
  t.ticket_number,
  t.customer_name,
  t.source,
  t.status,
  t.sms_alert_sent,
  t.created_at
FROM public.tickets t
INNER JOIN public.services s            ON s.id = t.service_id
INNER JOIN public.service_categories sc ON sc.id = s.category_id
WHERE t.status IN ('serving', 'waiting')
ORDER BY s.name ASC, t.ticket_number ASC;

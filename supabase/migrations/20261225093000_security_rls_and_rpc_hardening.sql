-- Security, Role, RLS & SECURITY DEFINER RPC Hardening (2026-12-25)
-- Fixes critical privilege escalation, anon RPC exposure, observer read-only bypass,
-- private metadata leakage (cold_storage_registry / line_vault_items / school_settings),
-- and kiosk_devices self-registration key tampering.

-- 1) REVOKE EXECUTE FROM PUBLIC, anon, authenticated on internal/admin-only SECURITY DEFINER RPCs.
-- Only service_role (Edge Functions / triggers / postgres / pg_cron) may execute these.
DO $$
DECLARE
  sig text;
  internal_sigs text[] := ARRAY[
    'public.exec_restore_sql(text)',
    'public.export_auth_users()',
    'public.mig_dump_auth(text)',
    'public.import_auth_users(jsonb)',
    'public.import_cron_jobs(jsonb)',
    'public.export_cron_jobs()',
    'public.export_extras_sql()',
    'public.export_extras_sql_base()',
    'public.export_schema_sql()',
    'public.export_storage_buckets()',
    'public.export_storage_policies_sql()',
    'public.set_app_secret(text, text, text, text)',
    'public.get_app_secret(text)',
    'public.lookup_student_for_public_form(text)',
    'public.link_line_to_student_slot(uuid, text)',
    'public.record_kiosk_unknown_key(text, text, text, text, text, text)',
    'public.claim_kiosk_notification(text, integer)',
    'public.claim_ai_creative_slot(uuid, text, text)',
    'public.claim_ai_image_slot(uuid, text, integer, timestamp with time zone)',
    'public.send_line_to_student_parents(uuid, text, text, text)',
    'public.line_vault_dispatch(text, jsonb)',
    'public.district_outbox_enqueue(text, jsonb, uuid, integer)',
    'public.notify_activity_participants_tomorrow()',
    'public.remind_incomplete_grades()',
    'public.recompute_budget_usage(uuid, uuid, uuid, uuid)',
    'public.recompute_personnel_teaching_level()',
    'public.resync_all_budget_usage()',
    'public.sync_current_academic_period()',
    'public.auto_period_maintenance()',
    'public.cleanup_expired_line_sessions()',
    'public.rls_auto_enable()',
    'public.notify_google_chat(text, text, text, text, text, text, jsonb, text, uuid)'
  ];
BEGIN
  FOREACH sig IN ARRAY internal_sigs LOOP
    IF to_regprocedure(sig) IS NOT NULL THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', sig);
    END IF;
  END LOOP;
END $$;

-- 2) REVOKE EXECUTE FROM PUBLIC, anon on authenticated-only SECURITY DEFINER RPCs.
DO $$
DECLARE
  sig text;
  auth_only_sigs text[] := ARRAY[
    'public.archive_and_purge_old_data(integer)',
    'public.archive_old_data()',
    'public.ensure_attendance_digest_cron()',
    'public.ensure_default_app_secrets()',
    'public.reset_content_data()',
    'public.notify_admins(text, text, text, text, uuid)',
    'public.resolve_scanned_personnel(text)',
    'public.resolve_scanned_student(text)',
    'public.kiosk_clock_personnel(uuid, text, text, real, numeric)',
    'public.finalize_past_substitute_teaching()',
    'public.kiosk_heartbeat(text, text, text, text, text, timestamp with time zone, integer, text, boolean, text, text, text, text)',
    'public.save_academic_period_dates(integer, jsonb)',
    'public.approve_face_request(uuid, jsonb, text[], text)',
    'public.approve_kiosk_unknown_key(uuid, text)',
    'public.create_next_year_periods(integer)',
    'public.self_enroll_face(jsonb, text[], text)',
    'public.self_enroll_personnel_face(jsonb)',
    'public.get_admin_dashboard_stats()',
    'public.get_archive_overview()',
    'public.get_cloud_usage_summary()',
    'public.get_db_schema()',
    'public.get_personnel_contact(uuid)',
    'public.get_purge_preview(integer)',
    'public.get_student_pii(uuid)',
    'public.check_face_duplicate(uuid, jsonb, real)',
    'public.issue_monitor_event(jsonb)',
    'public.ack_monitor_event(uuid)',
    'public.pending_monitor_events()',
    'public.read_monitor_event(uuid)',
    'public.log_audit_event(text, jsonb, text, text)',
    'public.rls_policy_audit()',
    'public.quota_status()',
    'public.drive_storage_summary()',
    'public.mark_overdue_homework_columns()',
    'public.search_chat_users(text)',
    'public.get_chat_user_profiles(uuid[])',
    'public.list_school_members()',
    'public.link_my_identity()',
    'public.get_my_face_identity()',
    'public.get_my_personnel()',
    'public.get_my_student()',
    'public.find_profile_id_by_code(text)'
  ];
BEGIN
  FOREACH sig IN ARRAY auth_only_sigs LOOP
    IF to_regprocedure(sig) IS NOT NULL THEN
      EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', sig);
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', sig);
    END IF;
  END LOOP;
END $$;

-- 3) Harden function bodies: fix auth.uid() IS NULL bypasses and enforce observer read-only.

CREATE OR REPLACE FUNCTION public.archive_and_purge_old_data(_retention_years integer DEFAULT 3)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  cur_month int := EXTRACT(month FROM now())::int;
  cur_year int := EXTRACT(year FROM now())::int;
  current_academic_year int;
  cutoff_year int;
  cutoff_date date;
  res jsonb := '{}'::jsonb;
  cnt int;
  is_service boolean := COALESCE(auth.role(), '') = 'service_role';
BEGIN
  IF NOT is_service THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT (public.has_role(auth.uid(),'admin') OR public.has_role(auth.uid(),'director')) THEN
      RAISE EXCEPTION 'Forbidden: admin/director only' USING ERRCODE = '42501';
    END IF;
    -- อนุญาตเฉพาะช่วงปิดเทอมใหญ่ (เมษายน–พฤษภาคม) เมื่อผู้ใช้กดเอง
    IF cur_month NOT IN (4, 5) THEN
      RAISE EXCEPTION 'อนุญาตให้ลบข้อมูลเก่าได้เฉพาะช่วงปิดเทอมใหญ่ (เมษายน–พฤษภาคม) เท่านั้น';
    END IF;
  END IF;

  current_academic_year := CASE WHEN cur_month >= 5 THEN cur_year ELSE cur_year - 1 END;
  cutoff_year := cur_year - _retention_years;
  IF cutoff_year >= current_academic_year THEN
    cutoff_year := current_academic_year - 1;
  END IF;
  cutoff_date := (cutoff_year || '-01-01')::date;

  WITH d AS (DELETE FROM public.documents WHERE created_at < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('documents', cnt);

  WITH d AS (DELETE FROM public.eforms WHERE created_at < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('eforms', cnt);

  WITH d AS (DELETE FROM public.attendance WHERE COALESCE(academic_year, EXTRACT(year FROM created_at)::int) < cutoff_year RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('attendance', cnt);

  WITH d AS (DELETE FROM public.behavior_records WHERE EXTRACT(year FROM record_date)::int < cutoff_year RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('behavior_records', cnt);

  WITH d AS (DELETE FROM public.homeroom_records WHERE COALESCE(academic_year, EXTRACT(year FROM created_at)::int) < cutoff_year RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('homeroom_records', cnt);

  WITH d AS (DELETE FROM public.pa_agreements WHERE COALESCE(academic_year, EXTRACT(year FROM created_at)::int) < cutoff_year RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('pa_agreements', cnt);

  WITH d AS (DELETE FROM public.notifications WHERE created_at < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('notifications', cnt);

  WITH d AS (DELETE FROM public.inbox_items WHERE created_at < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('inbox_items', cnt);

  WITH d AS (DELETE FROM public.health_records WHERE EXTRACT(year FROM visit_date)::int < cutoff_year RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('health_records', cnt);

  WITH d AS (DELETE FROM public.home_visits WHERE COALESCE(academic_year, EXTRACT(year FROM created_at)::int) < cutoff_year RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('home_visits', cnt);

  WITH d AS (DELETE FROM public.emergency_broadcasts WHERE created_at < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('emergency_broadcasts', cnt);

  WITH d AS (DELETE FROM public.staff_leaves WHERE COALESCE(start_date, created_at::date) < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('staff_leaves', cnt);

  WITH d AS (DELETE FROM public.student_leaves WHERE COALESCE(start_date, created_at::date) < cutoff_date RETURNING 1)
  SELECT count(*) INTO cnt FROM d;
  res := res || jsonb_build_object('student_leaves', cnt);

  INSERT INTO public.archive_logs (ran_at, cutoff_year, retention_years, summary, ran_by)
  VALUES (now(), cutoff_year, _retention_years, res, auth.uid());

  res := res || jsonb_build_object('cutoff_year', cutoff_year, 'current_academic_year', current_academic_year);
  RETURN res;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ensure_attendance_digest_cron()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'cron', 'extensions', 'net'
AS $function$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF to_regclass('cron.job') IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'pg_cron not installed'); END IF;
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'line-vault-attendance-digest';
  PERFORM cron.schedule('line-vault-attendance-digest', '*/15 * * * *',
    $cmd$SELECT public.cron_invoke('notify-attendance-digest', '{}'::jsonb, 120000);$cmd$);
  RETURN jsonb_build_object('ok', true, 'schedule', '*/15 * * * *');
END;
$function$;

CREATE OR REPLACE FUNCTION public.ensure_default_app_secrets()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO public.app_secrets (key, description, category) VALUES
    ('CRON_SECRET', 'ใช้ภายในสำหรับเรียก cron จาก pg_cron (auto)', 'auto'),
    ('VAPID_PUBLIC_KEY', 'Web Push VAPID Public Key (auto)', 'auto'),
    ('VAPID_PRIVATE_KEY', 'Web Push VAPID Private Key (auto)', 'auto'),
    ('VAPID_SUBJECT', 'Web Push VAPID Subject (mailto:...) (auto)', 'auto'),
    ('LINE_CHANNEL_ACCESS_TOKEN', 'LINE OA Messaging Channel Access Token', 'line'),
    ('LINE_LOGIN_CHANNEL_ID', 'LINE Login Channel ID (LIFF)', 'line'),
    ('LINE_LIFF_CHANNEL_ID', 'LIFF Channel ID', 'line'),
    ('ELEVENLABS_API_KEY', 'ElevenLabs TTS (ตัวเลือกเสริม)', 'notifications')
  ON CONFLICT (key) DO NOTHING;
END;
$function$;

CREATE OR REPLACE FUNCTION public.notify_admins(_title text, _message text, _type text DEFAULT 'system_alert'::text, _reference_type text DEFAULT NULL::text, _reference_id uuid DEFAULT NULL::uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  inserted_count int := 0;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT public.is_staff_user(auth.uid()) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO public.notifications (user_id, title, message, type, reference_type, reference_id, is_read)
  SELECT ur.user_id, _title, _message, _type, _reference_type, _reference_id, false
  FROM public.user_roles ur
  WHERE ur.role = 'admin'
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted_count = ROW_COUNT;
  RETURN inserted_count;
END;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_scanned_personnel(_input text)
 RETURNS TABLE(id uuid, employee_code text, prefix text, first_name text, last_name text, position_name text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH raw AS (
    SELECT btrim(regexp_replace(COALESCE(_input,''), '^.*[/=]', '')) AS code,
           btrim(COALESCE(_input,'')) AS full_txt
  )
  SELECT p.id, p.employee_code, p.prefix, p.first_name, p.last_name, p."position"
  FROM public.personnel p, raw r
  WHERE (COALESCE(auth.role(), '') = 'service_role' OR public.is_staff_user(auth.uid()))
    AND (
        (p.employee_code IS NOT NULL AND (p.employee_code = r.code OR p.employee_code = r.full_txt))
     OR (r.code ~ '^[0-9a-fA-F-]{36}$' AND (p.id::text = r.code OR p.user_id::text = r.code))
     OR (r.full_txt ~ '^[0-9a-fA-F-]{36}$' AND (p.id::text = r.full_txt OR p.user_id::text = r.full_txt))
    )
  LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION public.resolve_scanned_student(_input text)
 RETURNS TABLE(id uuid, student_code text, prefix text, first_name text, last_name text, classroom_id uuid, auth_user_id uuid, photo_url text, grade_level text, classroom_name text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_input text := btrim(coalesce(_input, ''));
  v_extracted text := v_input;
  v_is_uuid boolean := false;
  v_url_parts text[];
BEGIN
  IF v_input = '' THEN RETURN; END IF;
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL THEN RETURN; END IF;
  END IF;

  IF v_input ~* '^https?://' THEN
    v_extracted := coalesce(
      substring(v_input from '[?&]code=([^&#]+)'),
      substring(v_input from '[?&]sid=([^&#]+)'),
      substring(v_input from '[?&]student=([^&#]+)'),
      NULL
    );
    IF v_extracted IS NULL THEN
      v_url_parts := regexp_split_to_array(regexp_replace(v_input, '^https?://[^/]+', ''), '/');
      v_url_parts := array(SELECT x FROM unnest(v_url_parts) x WHERE x <> '');
      IF array_length(v_url_parts, 1) >= 1 THEN
        v_extracted := split_part(v_url_parts[array_length(v_url_parts,1)], '?', 1);
      END IF;
    END IF;
  ELSE
    v_extracted := coalesce(substring(v_input from '(?:code|student|sid)[=/:]([A-Za-z0-9_-]+)'), v_input);
  END IF;

  v_extracted := btrim(coalesce(v_extracted, ''));
  v_is_uuid := v_extracted ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

  RETURN QUERY
  SELECT s.id, s.student_code, s.prefix, s.first_name, s.last_name,
         s.classroom_id, s.auth_user_id, s.photo_url,
         c.grade_level, c.name
  FROM public.students s
  LEFT JOIN public.classrooms c ON c.id = s.classroom_id
  WHERE (
      COALESCE(auth.role(), '') = 'service_role'
      OR public.is_staff_user(auth.uid())
      OR s.auth_user_id = auth.uid()
      OR public.is_parent_of(auth.uid(), s.id)
    )
    AND (
      s.student_code = v_extracted
      OR (v_is_uuid AND s.id::text = v_extracted)
      OR (v_is_uuid AND s.auth_user_id::text = v_extracted)
    )
  ORDER BY (s.student_code = v_extracted) DESC
  LIMIT 1;
END;
$function$;

CREATE OR REPLACE FUNCTION public.kiosk_clock_personnel(_personnel_id uuid, _mode text DEFAULT 'entry'::text, _photo_url text DEFAULT NULL::text, _confidence real DEFAULT NULL::real, _temperature_c numeric DEFAULT NULL::numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _today date := (now() AT TIME ZONE 'Asia/Bangkok')::date;
  _now timestamptz := now();
  _row public.time_clock%ROWTYPE;
  _note text := 'Face kiosk' || CASE WHEN _confidence IS NOT NULL THEN ' (' || round((_confidence*100)::numeric, 1) || '%)' ELSE '' END
                || CASE WHEN _temperature_c IS NOT NULL THEN ' • ' || _temperature_c::text || '°C' ELSE '' END;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT public.is_staff_user(auth.uid()) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF _personnel_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_personnel');
  END IF;

  SELECT * INTO _row FROM public.time_clock
   WHERE personnel_id = _personnel_id AND clock_date = _today
   ORDER BY clock_in NULLS LAST
   LIMIT 1;

  IF _mode = 'exit' THEN
    IF _row.id IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'no_clock_in');
    END IF;
    IF _row.clock_out IS NOT NULL AND _now - _row.clock_out < interval '5 minutes' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'duplicate', 'clock_out', _row.clock_out);
    END IF;
    IF _row.clock_in IS NOT NULL AND _now - _row.clock_in < interval '5 minutes' THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'too_soon', 'clock_in', _row.clock_in);
    END IF;
    UPDATE public.time_clock
       SET clock_out = _now,
           clock_out_photo_url = COALESCE(_photo_url, clock_out_photo_url),
           temperature_c = COALESCE(_temperature_c, temperature_c),
           notes = COALESCE(notes, '') || CASE WHEN notes IS NULL THEN _note ELSE ' | ' || _note END
     WHERE id = _row.id
     RETURNING * INTO _row;
    RETURN jsonb_build_object('ok', true, 'action', 'clock_out', 'clock_out', _row.clock_out);
  END IF;

  IF _row.id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'duplicate', 'clock_in', _row.clock_in);
  END IF;

  BEGIN
    INSERT INTO public.time_clock (personnel_id, clock_date, clock_in, status, notes, clock_in_photo_url, temperature_c)
    VALUES (
      _personnel_id, _today, _now,
      CASE WHEN (_now AT TIME ZONE 'Asia/Bangkok')::time > time '08:30' THEN 'late' ELSE 'normal' END,
      _note, _photo_url, _temperature_c
    )
    RETURNING * INTO _row;
  EXCEPTION WHEN unique_violation THEN
    SELECT * INTO _row FROM public.time_clock
     WHERE personnel_id = _personnel_id AND clock_date = _today LIMIT 1;
    RETURN jsonb_build_object('ok', false, 'reason', 'duplicate', 'clock_in', _row.clock_in);
  END;

  RETURN jsonb_build_object('ok', true, 'action', 'clock_in', 'clock_in', _row.clock_in, 'status', _row.status);
END;
$function$;

CREATE OR REPLACE FUNCTION public.finalize_past_substitute_teaching()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  updated_count INT := 0;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT public.is_staff_user(auth.uid()) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;
  WITH u AS (
    UPDATE public.substitute_teaching
    SET status = 'no_substitute'
    WHERE status = 'pending'
      AND teaching_date < CURRENT_DATE
    RETURNING 1
  )
  SELECT COUNT(*) INTO updated_count FROM u;
  RETURN updated_count;
END;
$function$;

CREATE OR REPLACE FUNCTION public.kiosk_heartbeat(_device_id text, _hostname text DEFAULT NULL::text, _user_agent text DEFAULT NULL::text, _status text DEFAULT 'online'::text, _kiosk_mode text DEFAULT NULL::text, _config_updated_at timestamp with time zone DEFAULT NULL::timestamp with time zone, _uptime_sec integer DEFAULT 0, _screen_resolution text DEFAULT NULL::text, _extension_installed boolean DEFAULT false, _extension_version text DEFAULT NULL::text, _agent_version text DEFAULT NULL::text, _active_title text DEFAULT NULL::text, _active_url text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  existing public.kiosk_devices%ROWTYPE;
  caller_staff boolean;
BEGIN
  IF auth.uid() IS NULL OR public.is_observer(auth.uid()) THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;
  IF _device_id IS NULL OR length(trim(_device_id)) = 0 THEN RETURN; END IF;

  caller_staff := public.is_staff_user(auth.uid());
  IF NOT caller_staff AND _kiosk_mode = 'door' THEN
    RAISE EXCEPTION 'Forbidden: door kiosk requires staff role' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO existing FROM public.kiosk_devices WHERE device_id = _device_id;
  IF FOUND THEN
    -- Never allow browser heartbeats to hijack physical FaceGate kiosks (device_key set)
    IF COALESCE(existing.device_key, '') <> '' THEN
      RAISE EXCEPTION 'Forbidden: managed kiosk device' USING ERRCODE = '42501';
    END IF;
    IF NOT caller_staff AND existing.user_id IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Forbidden: device owned by another user' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.kiosk_devices AS k (
    device_id, user_id, hostname, user_agent, status, kiosk_mode, config_updated_at, uptime_sec,
    screen_resolution, extension_installed, extension_version, agent_version, last_seen_at, meta
  ) VALUES (
    _device_id, auth.uid(), _hostname, _user_agent, _status,
    CASE WHEN caller_staff THEN _kiosk_mode ELSE 'student' END,
    _config_updated_at, _uptime_sec,
    _screen_resolution, _extension_installed, left(_extension_version, 20), left(_agent_version, 20), now(),
    CASE WHEN _active_url IS NOT NULL AND _active_url <> '' THEN
      jsonb_build_object('active_tab', jsonb_build_object('title', left(COALESCE(_active_title, ''), 200), 'url', left(_active_url, 500), 'at', now())
    ) ELSE '{}'::jsonb END
  )
  ON CONFLICT (device_id) DO UPDATE SET
    user_id = COALESCE(k.user_id, auth.uid()),
    hostname = COALESCE(EXCLUDED.hostname, k.hostname),
    user_agent = COALESCE(EXCLUDED.user_agent, k.user_agent),
    status = EXCLUDED.status,
    kiosk_mode = COALESCE(EXCLUDED.kiosk_mode, k.kiosk_mode),
    config_updated_at = COALESCE(EXCLUDED.config_updated_at, k.config_updated_at),
    uptime_sec = EXCLUDED.uptime_sec,
    screen_resolution = COALESCE(EXCLUDED.screen_resolution, k.screen_resolution),
    extension_installed = EXCLUDED.extension_installed,
    extension_version = CASE WHEN EXCLUDED.extension_installed THEN COALESCE(EXCLUDED.extension_version, k.extension_version) ELSE NULL END,
    agent_version = CASE WHEN k.device_key IS NULL OR k.device_key = '' THEN EXCLUDED.agent_version ELSE k.agent_version END,
    meta = CASE WHEN EXCLUDED.meta ? 'active_tab' THEN COALESCE(k.meta, '{}'::jsonb) - 'active_tab' || EXCLUDED.meta ELSE COALESCE(k.meta, '{}'::jsonb) END,
    last_seen_at = now(),
    updated_at = now();
END;
$function$;

CREATE OR REPLACE FUNCTION public.approve_face_request(_request_id uuid, _samples jsonb, _photo_urls text[] DEFAULT NULL::text[], _reason text DEFAULT NULL::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  _student_id uuid;
  _request_type text;
  _requested_by uuid;
  _prev_count int;
  _start int;
  _s jsonb;
  _new_count int;
  _history_id uuid;
BEGIN
  IF auth.uid() IS NULL
     OR public.is_observer(auth.uid())
     OR NOT (public.has_role(auth.uid(),'admin') OR public.has_role(auth.uid(),'director')) THEN
    RAISE EXCEPTION 'ไม่มีสิทธิ์อนุมัติคำขอ' USING ERRCODE = '42501';
  END IF;

  SELECT student_id, request_type, requested_by INTO _student_id, _request_type, _requested_by
  FROM public.face_registration_requests WHERE id = _request_id;
  IF _student_id IS NULL THEN
    RAISE EXCEPTION 'ไม่พบคำขอใบหน้าที่เลือก';
  END IF;

  SELECT COUNT(*) INTO _prev_count FROM public.student_face_descriptors WHERE student_id = _student_id;

  IF _request_type = 'reregister' THEN
    DELETE FROM public.student_face_descriptors WHERE student_id = _student_id;
    _start := 0;
  ELSE
    SELECT COALESCE(MAX(sample_index) + 1, 0) INTO _start FROM public.student_face_descriptors WHERE student_id = _student_id;
  END IF;

  FOR _s IN SELECT * FROM jsonb_array_elements(_samples) LOOP
    INSERT INTO public.student_face_descriptors
      (student_id, sample_index, descriptor, captured_by, source, face_image, texture)
    VALUES (
      _student_id,
      _start,
      ARRAY(SELECT (jsonb_array_elements_text(_s->'descriptor'))::real),
      COALESCE(_requested_by, auth.uid()),
      'request_approved',
      _s->>'face_image',
      CASE WHEN _s ? 'texture' AND _s->'texture' != 'null'
        THEN ARRAY(SELECT (jsonb_array_elements_text(_s->'texture'))::real)
        ELSE NULL END
    );
    _start := _start + 1;
  END LOOP;

  UPDATE public.face_registration_requests
  SET status = 'approved', reviewed_by = auth.uid(), reviewed_at = now()
  WHERE id = _request_id;

  SELECT COUNT(*) INTO _new_count FROM public.student_face_descriptors WHERE student_id = _student_id;

  INSERT INTO public.face_registration_history
    (student_id, request_id, action, previous_count, new_count, photo_urls, reason, notes, performed_by)
  VALUES (
    _student_id, _request_id,
    CASE WHEN _request_type = 'reregister' THEN 'reregistered' ELSE 'registered' END,
    _prev_count, _new_count,
    _photo_urls, _reason,
    'อนุมัติคำขอ ' || CASE WHEN _request_type = 'reregister' THEN 'ลงทะเบียนใหม่' ELSE 'ลงทะเบียนครั้งแรก' END,
    auth.uid()
  ) RETURNING id INTO _history_id;

  RETURN _history_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.approve_kiosk_unknown_key(_id uuid, _name text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE r public.kiosk_unknown_keys%ROWTYPE; new_id text;
BEGIN
  IF auth.uid() IS NULL
     OR public.is_observer(auth.uid())
     OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
    RAISE EXCEPTION 'ต้องเป็นผู้ดูแลระบบหรือผู้บริหาร' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM public.kiosk_unknown_keys WHERE id = _id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ไม่พบรายการเครื่องนี้แล้ว'; END IF;
  IF EXISTS (SELECT 1 FROM public.kiosk_devices WHERE device_key = r.device_key) THEN
    DELETE FROM public.kiosk_unknown_keys WHERE id = _id;
    RAISE EXCEPTION 'เครื่องนี้อยู่ในระบบแล้ว';
  END IF;
  new_id := 'kiosk-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10);
  INSERT INTO public.kiosk_devices (device_id, device_key, name, default_direction, is_active, status, platform, agent_version, user_id, ip_address, last_seen_at)
  VALUES (new_id, r.device_key, COALESCE(NULLIF(trim(left(_name, 60)), ''), 'ตู้สแกน ' || r.key_hint), 'in', true, 'offline', r.platform, r.agent_version, auth.uid(), r.ip_address, r.last_seen_at);
  DELETE FROM public.kiosk_unknown_keys WHERE id = _id;
  RETURN new_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_next_year_periods(closing_year_be integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  next_be int := closing_year_be + 1;
  next_ce int := next_be - 543;
BEGIN
  IF auth.uid() IS NULL
     OR public.is_observer(auth.uid())
     OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
    RAISE EXCEPTION 'unauthorized' USING ERRCODE = '42501';
  END IF;
  UPDATE public.academic_periods
     SET is_closed = true, is_current = false, updated_at = now()
   WHERE academic_year_be = closing_year_be;
  INSERT INTO public.academic_periods (academic_year_be, semester, start_date, end_date, is_current, is_closed)
  VALUES (next_be, 1, make_date(next_ce, 5, 16), make_date(next_ce, 10, 10), true, false)
  ON CONFLICT (academic_year_be, semester) DO NOTHING;
  INSERT INTO public.academic_periods (academic_year_be, semester, start_date, end_date, is_current, is_closed)
  VALUES (next_be, 2, make_date(next_ce, 11, 1), make_date(next_ce + 1, 3, 31), false, false)
  ON CONFLICT (academic_year_be, semester) DO NOTHING;
END;
$function$;

CREATE OR REPLACE FUNCTION public.save_academic_period_dates(_year_be integer, _terms jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE t record; v_start date; v_end date;
BEGIN
  IF auth.uid() IS NULL OR public.is_observer(auth.uid()) OR NOT COALESCE(public.has_role(auth.uid(),'admin'),false) THEN
    RAISE EXCEPTION 'admin required' USING ERRCODE='42501';
  END IF;
  IF _year_be IS NULL OR _year_be NOT BETWEEN 2400 AND 3000 OR _terms IS NULL OR jsonb_typeof(_terms)<>'array' THEN
    RAISE EXCEPTION 'invalid input';
  END IF;
  IF jsonb_array_length(_terms)<>2 THEN RAISE EXCEPTION 'both semesters required'; END IF;
  PERFORM pg_advisory_xact_lock(6103015);
  IF (SELECT count(DISTINCT semester) FROM jsonb_to_recordset(_terms) AS x(semester int) WHERE semester IN(1,2))<>2 THEN
    RAISE EXCEPTION 'both semesters required';
  END IF;
  FOR t IN SELECT * FROM jsonb_to_recordset(_terms) AS x(semester int,start_date date,end_date date) LOOP
    IF t.start_date IS NULL OR t.end_date IS NULL OR t.start_date>t.end_date THEN RAISE EXCEPTION 'invalid dates'; END IF;
    IF EXISTS(SELECT 1 FROM public.academic_periods ap WHERE ap.academic_year_be<>_year_be AND ap.start_date<=t.end_date AND ap.end_date>=t.start_date) THEN
      RAISE EXCEPTION 'overlapping years';
    END IF;
  END LOOP;
  SELECT end_date INTO v_end FROM jsonb_to_recordset(_terms) AS x(semester int,end_date date) WHERE semester=1;
  SELECT start_date INTO v_start FROM jsonb_to_recordset(_terms) AS x(semester int,start_date date) WHERE semester=2;
  IF v_end>=v_start THEN RAISE EXCEPTION 'overlapping semesters'; END IF;
  INSERT INTO public.academic_periods(academic_year_be,semester,start_date,end_date)
  SELECT _year_be,semester,start_date,end_date FROM jsonb_to_recordset(_terms) AS x(semester smallint,start_date date,end_date date)
  ON CONFLICT(academic_year_be,semester) DO UPDATE SET start_date=excluded.start_date,end_date=excluded.end_date;
  PERFORM public.sync_current_academic_period();
END;
$function$;

CREATE OR REPLACE FUNCTION public.mark_overdue_homework_columns()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count integer;
BEGIN
  IF auth.uid() IS NULL
     OR public.is_observer(auth.uid())
     OR NOT (public.has_role(auth.uid(),'admin') OR public.has_role(auth.uid(),'teacher') OR public.has_role(auth.uid(),'director')) THEN
    RETURN 0;
  END IF;
  WITH updated AS (
    UPDATE public.student_column_scores scs SET status = 'overdue', score = 0
      FROM public.subject_score_columns col
      JOIN public.homework_assignments ha ON ha.id = col.homework_assignment_id
     WHERE scs.column_id = col.id AND scs.status = 'pending'
       AND ha.due_date IS NOT NULL AND ha.due_date < (now() AT TIME ZONE 'Asia/Bangkok')::date
    RETURNING scs.id)
  SELECT COUNT(*) INTO v_count FROM updated;
  RETURN v_count;
END $function$;

-- 4) Fix kiosk_devices self-registration & guard device_key/is_active from non-admins.
DROP POLICY IF EXISTS "Users insert own kiosk device" ON public.kiosk_devices;
CREATE POLICY "Users insert own kiosk device"
  ON public.kiosk_devices
  FOR INSERT
  TO authenticated
  WITH CHECK (
    user_id = auth.uid()
    AND NOT public.is_observer(auth.uid())
    AND (device_key IS NULL OR device_key = '')
    AND (public.is_staff_user(auth.uid()) OR kiosk_mode = 'student')
  );

CREATE OR REPLACE FUNCTION public.guard_kiosk_devices_sensitive()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  is_priv boolean := COALESCE(auth.role(), '') = 'service_role'
    OR (auth.uid() IS NOT NULL AND NOT public.is_observer(auth.uid())
        AND (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')));
BEGIN
  IF is_priv THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF COALESCE(NEW.device_key, '') <> '' THEN
      RAISE EXCEPTION 'Forbidden: device_key is admin-only' USING ERRCODE = '42501';
    END IF;
    NEW.default_direction := COALESCE(NEW.default_direction, 'in');
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.device_key IS DISTINCT FROM OLD.device_key
       OR NEW.is_active IS DISTINCT FROM OLD.is_active
       OR NEW.default_direction IS DISTINCT FROM OLD.default_direction THEN
      RAISE EXCEPTION 'Forbidden: managed kiosk fields are admin-only' USING ERRCODE = '42501';
    END IF;
    IF COALESCE(OLD.device_key, '') <> '' THEN
      RAISE EXCEPTION 'Forbidden: managed kiosk device' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_guard_kiosk_devices_sensitive ON public.kiosk_devices;
CREATE TRIGGER trg_guard_kiosk_devices_sensitive
  BEFORE INSERT OR UPDATE ON public.kiosk_devices
  FOR EACH ROW EXECUTE FUNCTION public.guard_kiosk_devices_sensitive();

-- 5) Tighten cold_storage_registry SELECT RLS (no student/parent/alumni enumeration of private buckets).
DROP POLICY IF EXISTS "cold_storage_authenticated_select" ON public.cold_storage_registry;
CREATE POLICY "cold_storage_authenticated_select"
  ON public.cold_storage_registry
  FOR SELECT
  TO authenticated
  USING (
    public.has_role(auth.uid(), 'admin'::app_role)
    OR public.has_role(auth.uid(), 'director'::app_role)
    OR (
      public.has_role(auth.uid(), 'teacher'::app_role)
      AND bucket_name NOT IN ('backups', 'cold-archive', 'database_export_03_12_26')
    )
    OR bucket_name IN (
      'certificate-assets', 'cms-images', 'cms-logos', 'garbage-images',
      'line-richmenu', 'padlet-media', 'pdf-templates', 'print-templates',
      'ar-media', 'game-covers', 'wall-media', 'padlet', 'profile-images',
      'learning-content', 'worksheet-files', 'hub-projects', 'documents',
      'app-downloads'
    )
    OR (bucket_name = 'face-photos' AND file_path LIKE 'facegate-broadcast/%')
    OR (
      bucket_name IN (
        'portfolio', 'homework-files', 'leave-attachments', 'chat-attachments',
        'eform-attachments', 'task-attachments', 'ai-chat-images',
        'offsite-photos', 'ict-loan-photos'
      )
      AND split_part(file_path, '/', 1) = auth.uid()::text
    )
  );

-- 6) Tighten line_vault_items SELECT RLS to staff only (matches /dashboard/line-vault & line_vault_groups).
DROP POLICY IF EXISTS "vault_items_read_everyone" ON public.line_vault_items;
CREATE POLICY "vault_items_read_everyone"
  ON public.line_vault_items
  FOR SELECT
  TO authenticated
  USING (visibility = 'everyone'::text AND public.is_staff_any(auth.uid()));

DROP POLICY IF EXISTS "vault_items_read_department" ON public.line_vault_items;
CREATE POLICY "vault_items_read_department"
  ON public.line_vault_items
  FOR SELECT
  TO authenticated
  USING (
    visibility = 'department'::text
    AND department IS NOT NULL
    AND public.is_staff_any(auth.uid())
    AND public.user_in_school_department(department)
  );

-- 7) Hide Messaging API tokens & secret routing config inside school_settings from teachers.
-- Admins & directors retain full read/write via "Admins manage school settings".
DROP POLICY IF EXISTS "Authenticated read allowed settings" ON public.school_settings;
CREATE POLICY "Authenticated read allowed settings"
  ON public.school_settings
  FOR SELECT
  TO authenticated
  USING (
    (
      public.is_staff_user(auth.uid())
      AND setting_key NOT IN ('line_channel_access_token', 'line_channel_secret', 'channel_category_routing')
    )
    OR setting_key = ('first_login_done_'::text || auth.uid()::text)
    OR setting_key = ANY (ARRAY[
      'social_media_links'::text, 'disabled_modules'::text,
      'kiosk_idle_timeout_sec'::text, 'kiosk_hello_ai_enabled'::text,
      'kiosk_power_save'::text, 'kiosk_wake_word_enabled'::text,
      'face_scan_threshold'::text, 'face_scan_voice'::text,
      'face_scan_cutoff_time'::text, 'face_scan_mode_cutoff'::text,
      'face_scan_entry_window'::text, 'face_scan_exit_window'::text
    ])
    OR setting_key ~~ 'cms\_%'::text
    OR setting_key ~~ 'school\_%'::text
    OR setting_key ~~ 'theme\_%'::text
    OR setting_key ~~ 'module\_%'::text
    OR setting_key ~~ 'feature\_%'::text
    OR setting_key ~~ 'academic\_%'::text
    OR setting_key ~~ 'app\_%'::text
  );

-- 8) Clean up duplicate trigger & policy on public.personnel.
DROP TRIGGER IF EXISTS personnel_block_sensitive_self_update_trg ON public.personnel;
DROP POLICY IF EXISTS "Users can update their own personnel record" ON public.personnel;

-- 9) Server-side RESTRICTIVE read-only policies for observer accounts across every public table
-- that permits authenticated/public writes. Leaves SELECT 100% untouched.
-- Uses (SELECT NOT public.is_observer(auth.uid())) so Postgres evaluates once per statement.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT p.tablename
    FROM pg_policies p
    WHERE p.schemaname = 'public'
      AND p.cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
      AND ('authenticated' = ANY(p.roles) OR 'public' = ANY(p.roles))
    ORDER BY p.tablename
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS observer_readonly_insert ON public.%I', r.tablename);
    EXECUTE format(
      'CREATE POLICY observer_readonly_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK ((SELECT NOT public.is_observer(auth.uid())))',
      r.tablename
    );
    EXECUTE format('DROP POLICY IF EXISTS observer_readonly_update ON public.%I', r.tablename);
    EXECUTE format(
      'CREATE POLICY observer_readonly_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING ((SELECT NOT public.is_observer(auth.uid()))) WITH CHECK ((SELECT NOT public.is_observer(auth.uid())))',
      r.tablename
    );
    EXECUTE format('DROP POLICY IF EXISTS observer_readonly_delete ON public.%I', r.tablename);
    EXECUTE format(
      'CREATE POLICY observer_readonly_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING ((SELECT NOT public.is_observer(auth.uid())))',
      r.tablename
    );
  END LOOP;
END $$;

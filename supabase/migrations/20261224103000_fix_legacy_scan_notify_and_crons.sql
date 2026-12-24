-- 1) Suppress duplicate parent/teacher push & Google Chat alerts during
--    temporary read-only legacy scan sync (sync-legacy-scans), while keeping
--    trg_auto_attendance_on_face_scan active for exact scan_time bookkeeping.
CREATE OR REPLACE FUNCTION public.notify_on_face_scan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  student_name text; s_code text; s_auth uuid; cls_id uuid; p1 uuid; p2 uuid;
  homeroom_name text; homeroom_uid uuid; scan_label text; msg_body text; parent_uid uuid;
BEGIN
  IF current_setting('app.legacy_scan_sync', true) = 'on' THEN
    RETURN NEW;
  END IF;

  SELECT CONCAT(prefix, first_name, ' ', last_name), classroom_id, student_code, auth_user_id, parent_user_id, parent_user_id_2
    INTO student_name, cls_id, s_code, s_auth, p1, p2
    FROM public.students WHERE id = NEW.student_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  scan_label := CASE NEW.scan_type
    WHEN 'entry' THEN '🚪 เข้าโรงเรียน' WHEN 'exit' THEN '🏃 ออกจากโรงเรียน'
    WHEN 'assembly' THEN '🇹🇭 เช็คชื่อหน้าเสาธง' ELSE '📷 สแกนหน้า' END;
  msg_body := COALESCE(student_name,'')||' เวลา '||to_char(NEW.scan_time AT TIME ZONE 'Asia/Bangkok','HH24:MI');

  FOR parent_uid IN
    SELECT DISTINCT u FROM (
      SELECT p1 AS u UNION SELECT p2
      UNION SELECT id FROM public.profiles WHERE s_code IS NOT NULL AND student_code = s_code
    ) x
    WHERE u IS NOT NULL AND u <> COALESCE(s_auth,'00000000-0000-0000-0000-000000000000'::uuid)
  LOOP
    INSERT INTO public.notifications (user_id, title, message, type, reference_type, reference_id)
    VALUES (parent_uid, scan_label, msg_body, 'face_scan', 'face_scan_log', NEW.id);
  END LOOP;

  IF s_auth IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, title, message, type, reference_type, reference_id)
    VALUES (s_auth, scan_label, msg_body, 'face_scan', 'face_scan_log', NEW.id);
  END IF;

  IF cls_id IS NOT NULL THEN
    SELECT homeroom_teacher INTO homeroom_name FROM public.classrooms WHERE id = cls_id;
    IF homeroom_name IS NOT NULL THEN
      SELECT user_id INTO homeroom_uid FROM public.personnel
        WHERE CONCAT(prefix, first_name, ' ', last_name) = homeroom_name
           OR CONCAT(first_name, ' ', last_name) = homeroom_name LIMIT 1;
      IF homeroom_uid IS NOT NULL AND homeroom_uid <> COALESCE(s_auth,'00000000-0000-0000-0000-000000000000'::uuid)
         AND homeroom_uid IS DISTINCT FROM p1 AND homeroom_uid IS DISTINCT FROM p2 THEN
        INSERT INTO public.notifications (user_id, title, message, type, reference_type, reference_id)
        VALUES (homeroom_uid, scan_label, msg_body, 'face_scan', 'face_scan_log', NEW.id);
      END IF;
    END IF;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.gchat_on_face_scan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE sname text; cls_name text; scan_label text; link text;
BEGIN
  IF current_setting('app.legacy_scan_sync', true) = 'on' THEN
    RETURN NEW;
  END IF;

  SELECT CONCAT(prefix, first_name, ' ', last_name), c.name
    INTO sname, cls_name
    FROM public.students s LEFT JOIN public.classrooms c ON c.id = s.classroom_id
    WHERE s.id = NEW.student_id;
  scan_label := CASE NEW.scan_type
    WHEN 'entry' THEN '🚪 เข้าโรงเรียน'
    WHEN 'exit' THEN '🏃 ออกจากโรงเรียน'
    WHEN 'assembly' THEN '🇹🇭 เช็คชื่อหน้าเสาธง'
    ELSE '📷 สแกนหน้า'
  END;
  link := public.app_base_url() || '/dashboard/student/face-scan?student=' || NEW.student_id::text
    || '&date=' || to_char(NEW.scan_date,'YYYY-MM-DD');
  PERFORM public.notify_google_chat(
    'face_scan',
    scan_label || ': ' || COALESCE(sname,'-'),
    'ห้อง ' || COALESCE(cls_name,'-') || ' เวลา ' || to_char(NEW.scan_time AT TIME ZONE 'Asia/Bangkok','HH24:MI'),
    'student_affairs','info', link,
    jsonb_build_object('ประเภท', scan_label, 'วันที่', to_char(NEW.scan_date,'DD/MM/YYYY')),
    'face_scan_logs', NEW.id
  );
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN RETURN NEW;
END $function$;

CREATE OR REPLACE FUNCTION public.insert_legacy_face_scans(p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_count integer := 0;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RETURN 0;
  END IF;
  PERFORM set_config('app.legacy_scan_sync', 'on', true);
  INSERT INTO public.face_scan_logs (
    id, student_id, scan_date, scan_time, scan_type, device_label, entry_method, captured_face_url, confidence
  )
  SELECT
    (r->>'id')::uuid,
    (r->>'student_id')::uuid,
    (r->>'scan_date')::date,
    (r->>'scan_time')::timestamptz,
    COALESCE(NULLIF(r->>'scan_type', ''), 'entry'),
    NULLIF(left(r->>'device_label', 120), ''),
    COALESCE(NULLIF(r->>'entry_method', ''), 'face'),
    NULL,
    NULL
  FROM jsonb_array_elements(p_rows) AS r
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $function$;

REVOKE ALL ON FUNCTION public.insert_legacy_face_scans(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.insert_legacy_face_scans(jsonb) TO service_role;

-- 2) Restore missing notification/alert pg_cron schedules using cron_invoke
DO $jobs$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobname)
    FROM cron.job
    WHERE jobname IN (
      'line-vault-calendar-digest',
      'kiosk-offline-alert',
      'early-warning-cron-daily'
    );

    PERFORM cron.schedule(
      'line-vault-calendar-digest',
      '0 0 * * *',
      $cmd$SELECT public.cron_invoke('notify-calendar-digest', '{}'::jsonb, 120000);$cmd$
    );
    PERFORM cron.schedule(
      'kiosk-offline-alert',
      '*/5 * * * *',
      $cmd$SELECT public.cron_invoke('kiosk-offline-alert', '{}'::jsonb, 30000);$cmd$
    );
    PERFORM cron.schedule(
      'early-warning-cron-daily',
      '0 0 * * *',
      $cmd$SELECT public.cron_invoke('early-warning-cron', '{"trigger":"cron"}'::jsonb, 120000);$cmd$
    );
  END IF;
END;
$jobs$;

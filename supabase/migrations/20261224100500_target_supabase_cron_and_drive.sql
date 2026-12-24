-- Point scheduled cron invocations to the new Supabase Free Tier project
-- (xgochomleomzyasmtjjm), enforce 0 MB Supabase Storage policies, and seed
-- opt-in archive-gated retention policies for fast-growing log tables.

CREATE OR REPLACE FUNCTION public.cron_invoke(
  _function_name text,
  _body jsonb DEFAULT '{}'::jsonb,
  _timeout_ms integer DEFAULT 30000
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
DECLARE
  v_cron_secret text;
  v_url text;
  v_headers jsonb;
  v_request_id bigint;
  v_pub constant text := 'sb_publishable_rXi_xrbXrVQ486SRWh1T9w_otjiw-y6';
BEGIN
  _function_name := NULLIF(btrim(_function_name), '');
  IF _function_name IS NULL OR _function_name !~ '^[a-z0-9][a-z0-9_-]*$' THEN
    RAISE LOG 'cron_invoke skipped: invalid function name';
    RETURN NULL;
  END IF;

  SELECT NULLIF(btrim(value), '') INTO v_cron_secret
  FROM public.app_secrets WHERE key = 'CRON_SECRET' LIMIT 1;
  IF v_cron_secret IS NULL THEN
    RAISE LOG 'cron_invoke skipped: CRON_SECRET missing';
    RETURN NULL;
  END IF;

  SELECT COALESCE(NULLIF(btrim(value), ''), 'https://xgochomleomzyasmtjjm.supabase.co')
  INTO v_url FROM public.app_secrets WHERE key = 'SUPABASE_URL' LIMIT 1;

  v_headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'apikey', v_pub,
    'x-cron-secret', v_cron_secret
  );

  SELECT net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/' || _function_name,
    headers := v_headers,
    body := COALESCE(_body, '{}'::jsonb),
    timeout_milliseconds := LEAST(GREATEST(COALESCE(_timeout_ms, 30000), 1000), 120000)
  ) INTO v_request_id;
  RETURN v_request_id;
EXCEPTION WHEN OTHERS THEN
  RAISE LOG 'cron_invoke failed safely for %: %', _function_name, SQLSTATE;
  RETURN NULL;
END;
$fn$;

REVOKE ALL ON FUNCTION public.cron_invoke(text, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cron_invoke(text, jsonb, integer) TO service_role;

-- Zero Supabase Storage quota across all policies (Google Drive holds 100% of files).
UPDATE public.storage_tier_policies
SET quota_mb = 0, older_than_days = 0, keep_recent = 0, enabled = true, updated_at = now();

-- Seed opt-in retention policies (enabled=false & archive_required=true so nothing
-- is purged until the admin verifies Drive archives and enables each policy).
DO $$
BEGIN
  IF to_regclass('public.retention_policies') IS NOT NULL THEN
    INSERT INTO public.retention_policies (table_name, ts_column, keep_days, enabled, archive_required, note) VALUES
      ('inbox_items',              'created_at', 90,  false, true, 'ตารางใหญ่ที่สุด (38.9 MB / 103K แถว) — archive ลง Drive ก่อนลบ'),
      ('notifications',            'created_at', 90,  false, true, 'โตเร็ว (16.8 MB / 49K แถว) — archive ลง Drive ก่อนลบ'),
      ('notification_delivery_log','created_at', 60,  false, true, 'log การส่งแจ้งเตือน — archive ลง Drive ก่อนลบ'),
      ('audit_logs',               'created_at', 180, false, true, 'บันทึกตรวจสอบระบบ — เก็บ 6 เดือนใน DB ที่เหลืออยู่ Drive'),
      ('face_scan_logs',           'created_at', 365, false, true, 'log สแกนใบหน้า — เก็บ 1 ปีใน DB ที่เหลืออยู่ Drive'),
      ('activity_logs',            'created_at', 90,  false, true, 'log กิจกรรม — archive ลง Drive ก่อนลบ'),
      ('ai_usage_logs',            'created_at', 180, false, true, 'log การใช้ AI — เก็บ 6 เดือนใน DB'),
      ('ai_chat_logs',             'created_at', 180, false, true, 'ประวัติแชท AI — archive ลง Drive ก่อนลบ')
    ON CONFLICT (table_name) DO NOTHING;
  END IF;
END $$;

-- Read-only summary of Drive-indexed files vs Supabase Storage bytes for admins.
CREATE OR REPLACE FUNCTION public.drive_storage_summary()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _supabase_bytes bigint := 0;
BEGIN
  IF NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  BEGIN
    SELECT COALESCE(sum((metadata->>'size')::bigint), 0) INTO _supabase_bytes FROM storage.objects;
  EXCEPTION WHEN OTHERS THEN _supabase_bytes := 0;
  END;
  RETURN jsonb_build_object(
    'supabase_storage_bytes', _supabase_bytes,
    'drive_files', (SELECT count(*) FROM public.cold_storage_registry),
    'drive_bytes', (SELECT COALESCE(sum(size_bytes), 0) FROM public.cold_storage_registry),
    'by_bucket', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('bucket', bucket_name, 'files', cnt, 'bytes', bytes) ORDER BY bytes DESC), '[]'::jsonb)
      FROM (
        SELECT bucket_name, count(*) AS cnt, COALESCE(sum(size_bytes), 0) AS bytes
        FROM public.cold_storage_registry GROUP BY bucket_name
      ) s
    )
  );
END;
$$;
GRANT EXECUTE ON FUNCTION public.drive_storage_summary() TO authenticated;

-- Take an immediate baseline snapshot if quota guard is installed.
DO $$
BEGIN
  IF to_regprocedure('public.quota_take_snapshot()') IS NOT NULL THEN
    PERFORM public.quota_take_snapshot();
  END IF;
END $$;

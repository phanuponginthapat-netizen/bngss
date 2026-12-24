-- Free-tier quota guard.
-- Supabase Free turns the database read-only at 500 MB, so we record daily
-- usage, warn admins well before the limit, and expose the numbers to the UI.
-- Retention is opt-in per table: rows are only deleted after an admin enables
-- the policy, and archive_required policies refuse to purge until the
-- archiver has confirmed a verified Drive copy up to the cut-off.

CREATE TABLE IF NOT EXISTS public.quota_limits (
  key text PRIMARY KEY,
  limit_value bigint NOT NULL,
  warn_ratio numeric NOT NULL DEFAULT 0.70,
  critical_ratio numeric NOT NULL DEFAULT 0.85,
  label text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.quota_limits (key, limit_value, label) VALUES
  ('db_bytes',            500 * 1024 * 1024, 'ขนาดฐานข้อมูล (Free 500 MB)'),
  ('storage_bytes',       1024 * 1024 * 1024, 'Supabase Storage (Free 1 GB) — ควรเป็น 0 เพราะใช้ Drive'),
  ('egress_bytes_month',  5::bigint * 1024 * 1024 * 1024, 'Egress ต่อเดือน (Free 5 GB)'),
  ('fn_invocations_month', 500000, 'Edge Function invocations ต่อเดือน (Free 500K)'),
  ('mau',                 50000, 'ผู้ใช้งานต่อเดือน (Free 50K)')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.quota_snapshots (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  taken_at timestamptz NOT NULL DEFAULT now(),
  db_bytes bigint NOT NULL,
  storage_bytes bigint NOT NULL DEFAULT 0,
  -- Counted by the app itself (file-store proxy bytes, function calls) because
  -- Postgres cannot see platform egress; null when not measured.
  egress_bytes_month bigint,
  fn_invocations_month bigint,
  top_tables jsonb NOT NULL DEFAULT '[]'::jsonb,
  level text NOT NULL CHECK (level IN ('ok', 'warn', 'critical'))
);
CREATE INDEX IF NOT EXISTS idx_quota_snapshots_taken ON public.quota_snapshots (taken_at DESC);

-- App-side meters (bytes proxied by file-store, function calls) per Bangkok month.
CREATE TABLE IF NOT EXISTS public.quota_meters (
  month text NOT NULL,          -- 'YYYY-MM' Bangkok
  meter text NOT NULL,          -- 'egress_bytes_month' | 'fn_invocations_month'
  value bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (month, meter)
);

CREATE OR REPLACE FUNCTION public.quota_meter_add(_meter text, _amount bigint)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  INSERT INTO public.quota_meters (month, meter, value)
  VALUES (to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM'), _meter, GREATEST(_amount, 0))
  ON CONFLICT (month, meter) DO UPDATE SET value = public.quota_meters.value + EXCLUDED.value;
$$;
REVOKE ALL ON FUNCTION public.quota_meter_add(text, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.quota_meter_add(text, bigint) TO service_role;

CREATE TABLE IF NOT EXISTS public.retention_policies (
  table_name text PRIMARY KEY,
  ts_column text NOT NULL,
  keep_days integer NOT NULL CHECK (keep_days >= 30),
  enabled boolean NOT NULL DEFAULT false,
  archive_required boolean NOT NULL DEFAULT true,
  -- Highest timestamp the archiver has copied to Drive and verified byte-for-byte.
  archived_through timestamptz,
  last_purged_at timestamptz,
  last_purged_rows bigint,
  note text
);

ALTER TABLE public.quota_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quota_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quota_meters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.retention_policies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS quota_limits_admin_read ON public.quota_limits;
CREATE POLICY quota_limits_admin_read ON public.quota_limits FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director'));
DROP POLICY IF EXISTS quota_snapshots_admin_read ON public.quota_snapshots;
CREATE POLICY quota_snapshots_admin_read ON public.quota_snapshots FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director'));
DROP POLICY IF EXISTS quota_meters_admin_read ON public.quota_meters;
CREATE POLICY quota_meters_admin_read ON public.quota_meters FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director'));
DROP POLICY IF EXISTS retention_policies_admin_all ON public.retention_policies;
CREATE POLICY retention_policies_admin_all ON public.retention_policies FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'admin'));

-- Take one snapshot. Returns the snapshot row as json.
CREATE OR REPLACE FUNCTION public.quota_take_snapshot()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  _db bigint := pg_database_size(current_database());
  _st bigint := 0;
  _eg bigint;
  _fn bigint;
  _top jsonb;
  _level text := 'ok';
  _month text := to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM');
  r record;
  _row public.quota_snapshots;
BEGIN
  BEGIN
    SELECT COALESCE(sum((metadata->>'size')::bigint), 0) INTO _st FROM storage.objects;
  EXCEPTION WHEN OTHERS THEN _st := 0;
  END;
  SELECT value INTO _eg FROM public.quota_meters WHERE month = _month AND meter = 'egress_bytes_month';
  SELECT value INTO _fn FROM public.quota_meters WHERE month = _month AND meter = 'fn_invocations_month';

  SELECT COALESCE(jsonb_agg(t ORDER BY (t->>'bytes')::bigint DESC), '[]'::jsonb) INTO _top
  FROM (
    SELECT jsonb_build_object('table', c.relname, 'bytes', pg_total_relation_size(c.oid),
                              'rows', c.reltuples::bigint) AS t
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
    ORDER BY pg_total_relation_size(c.oid) DESC
    LIMIT 15
  ) s;

  FOR r IN SELECT * FROM public.quota_limits LOOP
    DECLARE v bigint := CASE r.key
      WHEN 'db_bytes' THEN _db WHEN 'storage_bytes' THEN _st
      WHEN 'egress_bytes_month' THEN _eg WHEN 'fn_invocations_month' THEN _fn END;
    BEGIN
      CONTINUE WHEN v IS NULL;
      IF v >= r.limit_value * r.critical_ratio THEN _level := 'critical';
      ELSIF v >= r.limit_value * r.warn_ratio AND _level = 'ok' THEN _level := 'warn';
      END IF;
    END;
  END LOOP;

  INSERT INTO public.quota_snapshots (db_bytes, storage_bytes, egress_bytes_month, fn_invocations_month, top_tables, level)
  VALUES (_db, _st, _eg, _fn, _top, _level)
  RETURNING * INTO _row;

  DELETE FROM public.quota_snapshots WHERE taken_at < now() - interval '120 days';
  RETURN to_jsonb(_row);
END;
$$;
REVOKE ALL ON FUNCTION public.quota_take_snapshot() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.quota_take_snapshot() TO service_role;

-- Latest usage for the admin dashboard.
CREATE OR REPLACE FUNCTION public.quota_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'db_bytes_now', pg_database_size(current_database()),
    'limits', (SELECT jsonb_object_agg(key, jsonb_build_object('limit', limit_value, 'warn', warn_ratio,
                 'critical', critical_ratio, 'label', label)) FROM public.quota_limits),
    'latest', (SELECT to_jsonb(s) FROM public.quota_snapshots s ORDER BY taken_at DESC LIMIT 1),
    'retention', (SELECT COALESCE(jsonb_agg(to_jsonb(p)), '[]'::jsonb) FROM public.retention_policies p)
  );
END;
$$;
GRANT EXECUTE ON FUNCTION public.quota_status() TO authenticated;

-- Purge rows older than keep_days for enabled policies. archive_required
-- policies never delete past archived_through, so nothing is lost before the
-- verified Drive copy exists. Batches keep each run short on the nano instance.
CREATE OR REPLACE FUNCTION public.quota_apply_retention(_batch integer DEFAULT 5000)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  p record;
  _cutoff timestamptz;
  _n bigint;
  _out jsonb := '[]'::jsonb;
BEGIN
  FOR p IN SELECT * FROM public.retention_policies WHERE enabled LOOP
    _cutoff := now() - make_interval(days => p.keep_days);
    IF p.archive_required THEN
      IF p.archived_through IS NULL THEN
        _out := _out || jsonb_build_object('table', p.table_name, 'skipped', 'not archived yet');
        CONTINUE;
      END IF;
      _cutoff := LEAST(_cutoff, p.archived_through);
    END IF;
    IF to_regclass(format('public.%I', p.table_name)) IS NULL THEN
      _out := _out || jsonb_build_object('table', p.table_name, 'skipped', 'missing table');
      CONTINUE;
    END IF;
    EXECUTE format(
      'WITH d AS (SELECT ctid FROM public.%1$I WHERE %2$I < $1 LIMIT $2) DELETE FROM public.%1$I t USING d WHERE t.ctid = d.ctid',
      p.table_name, p.ts_column) USING _cutoff, _batch;
    GET DIAGNOSTICS _n = ROW_COUNT;
    UPDATE public.retention_policies SET last_purged_at = now(), last_purged_rows = _n WHERE table_name = p.table_name;
    _out := _out || jsonb_build_object('table', p.table_name, 'deleted', _n, 'cutoff', _cutoff);
  END LOOP;
  RETURN _out;
END;
$$;
REVOKE ALL ON FUNCTION public.quota_apply_retention(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.quota_apply_retention(integer) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobname) FROM cron.job WHERE jobname IN ('quota-snapshot', 'quota-retention');
    -- 23:40 Bangkok daily: measure, then purge in small batches overnight.
    PERFORM cron.schedule('quota-snapshot', '40 16 * * *', 'SELECT public.quota_take_snapshot()');
    PERFORM cron.schedule('quota-retention', '*/10 17-21 * * *', 'SELECT public.quota_apply_retention(5000)');
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'quota cron setup skipped: %', SQLERRM;
END $$;

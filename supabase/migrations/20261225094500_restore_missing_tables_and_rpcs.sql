-- Restore missing active-module tables & RPCs referenced by src/ and Edge Functions
-- (missed in Lovable Cloud backup dump) + harden RLS/observer read-only + clear stale refs.

-- 1) register_push_subscription RPC (required by src/lib/pushRegistration.ts & AGENTS.md)
CREATE OR REPLACE FUNCTION public.register_push_subscription(
  _endpoint text,
  _p256dh text DEFAULT ''::text,
  _auth text DEFAULT ''::text,
  _device_token text DEFAULT NULL::text,
  _provider text DEFAULT 'webpush'::text,
  _platform text DEFAULT NULL::text
)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_id uuid;
  v_provider text := CASE WHEN _provider IN ('webpush', 'fcm') THEN _provider ELSE 'webpush' END;
BEGIN
  IF v_uid IS NULL OR public.is_observer(v_uid) THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;
  IF _endpoint IS NULL OR length(trim(_endpoint)) = 0 OR length(_endpoint) > 2048 THEN
    RAISE EXCEPTION 'Invalid endpoint';
  END IF;

  INSERT INTO public.push_subscriptions (user_id, endpoint, p256dh, auth, device_token, provider, platform)
  VALUES (v_uid, trim(_endpoint), COALESCE(_p256dh, ''), COALESCE(_auth, ''), _device_token, v_provider, _platform)
  ON CONFLICT (user_id, endpoint) DO UPDATE SET
    p256dh = COALESCE(NULLIF(EXCLUDED.p256dh, ''), public.push_subscriptions.p256dh),
    auth = COALESCE(NULLIF(EXCLUDED.auth, ''), public.push_subscriptions.auth),
    device_token = COALESCE(EXCLUDED.device_token, public.push_subscriptions.device_token),
    provider = EXCLUDED.provider,
    platform = COALESCE(EXCLUDED.platform, public.push_subscriptions.platform)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.register_push_subscription(text, text, text, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.register_push_subscription(text, text, text, text, text, text) TO authenticated, service_role;

-- 2) calculate_leave_balances RPC (fixes /dashboard/hr/leave-balance)
CREATE OR REPLACE FUNCTION public.calculate_leave_balances(_year integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r RECORD;
  svc_years integer;
  vac_days numeric;
BEGIN
  IF COALESCE(auth.role(), '') <> 'service_role' THEN
    IF auth.uid() IS NULL
       OR public.is_observer(auth.uid())
       OR NOT (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director')) THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF _year IS NULL OR _year < 2000 OR _year > 2600 THEN
    RAISE EXCEPTION 'Invalid year';
  END IF;

  FOR r IN
    SELECT DISTINCT u.id, u.created_at
    FROM auth.users u
    JOIN public.user_roles ur ON ur.user_id = u.id
    WHERE ur.role IN ('teacher', 'director', 'admin')
      AND NOT public.is_observer(u.id)
  LOOP
    svc_years := GREATEST(0, EXTRACT(YEAR FROM age(now(), r.created_at))::integer);
    INSERT INTO public.leave_balances (user_id, year, leave_type, total_days)
    VALUES (r.id, _year, 'sick', 30)
    ON CONFLICT (user_id, year, leave_type) DO NOTHING;
    INSERT INTO public.leave_balances (user_id, year, leave_type, total_days)
    VALUES (r.id, _year, 'personal', 3)
    ON CONFLICT (user_id, year, leave_type) DO NOTHING;
    IF svc_years < 6 THEN vac_days := 6;
    ELSIF svc_years < 10 THEN vac_days := 7 + (svc_years - 6);
    ELSE vac_days := 15;
    END IF;
    INSERT INTO public.leave_balances (user_id, year, leave_type, total_days)
    VALUES (r.id, _year, 'vacation', LEAST(vac_days, 15))
    ON CONFLICT (user_id, year, leave_type) DO NOTHING;
  END LOOP;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.calculate_leave_balances(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calculate_leave_balances(integer) TO authenticated, service_role;

-- 3) grade_lock table (fixes /dashboard/academic/grade-lock & announceGrades.ts)
CREATE TABLE IF NOT EXISTS public.grade_lock (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  classroom_id uuid NOT NULL REFERENCES public.classrooms(id) ON DELETE CASCADE,
  term text NOT NULL,
  academic_year integer,
  semester integer,
  locked_at timestamptz NOT NULL DEFAULT now(),
  locked_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'locked' CHECK (status IN ('locked','unlocked','pending')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (classroom_id, term)
);
CREATE INDEX IF NOT EXISTS idx_grade_lock_classroom ON public.grade_lock(classroom_id);
CREATE INDEX IF NOT EXISTS idx_grade_lock_term ON public.grade_lock(term);
CREATE INDEX IF NOT EXISTS idx_grade_lock_status ON public.grade_lock(status);
CREATE INDEX IF NOT EXISTS idx_grade_lock_locked_at ON public.grade_lock(locked_at DESC);

CREATE OR REPLACE FUNCTION public.set_grade_lock_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_grade_lock_updated_at ON public.grade_lock;
CREATE TRIGGER trg_grade_lock_updated_at BEFORE UPDATE ON public.grade_lock FOR EACH ROW EXECUTE FUNCTION public.set_grade_lock_updated_at();

ALTER TABLE public.grade_lock ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Authenticated can view grade_lock" ON public.grade_lock;
CREATE POLICY "Authenticated can view grade_lock" ON public.grade_lock FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "Teachers can manage grade_lock" ON public.grade_lock;
CREATE POLICY "Teachers can manage grade_lock" ON public.grade_lock FOR ALL TO authenticated
  USING (public.is_staff_user(auth.uid())) WITH CHECK (public.is_staff_user(auth.uid()));
DROP POLICY IF EXISTS "Admins can delete grade_lock" ON public.grade_lock;
CREATE POLICY "Admins can delete grade_lock" ON public.grade_lock FOR DELETE TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director'));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.grade_lock TO authenticated;
GRANT ALL ON public.grade_lock TO service_role;

-- 4) certificate_issues table (fixes /dashboard/certificates/print)
CREATE TABLE IF NOT EXISTS public.certificate_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES public.certificate_templates(id) ON DELETE CASCADE,
  activity_id uuid REFERENCES public.activities(id) ON DELETE SET NULL,
  student_id uuid REFERENCES public.students(id) ON DELETE CASCADE,
  recipient_name text NOT NULL,
  award_text text NOT NULL,
  rank_label text,
  cert_no text NOT NULL,
  issued_date date NOT NULL DEFAULT CURRENT_DATE,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_certificate_issues_template ON public.certificate_issues (template_id);
CREATE INDEX IF NOT EXISTS idx_certificate_issues_student ON public.certificate_issues (student_id);
ALTER TABLE public.certificate_issues ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "certificate_issues read scoped" ON public.certificate_issues;
CREATE POLICY "certificate_issues read scoped" ON public.certificate_issues FOR SELECT TO authenticated
  USING (
    public.is_staff_user(auth.uid())
    OR EXISTS (SELECT 1 FROM public.students s WHERE s.id = certificate_issues.student_id AND s.auth_user_id = auth.uid())
  );
DROP POLICY IF EXISTS "staff insert certificate_issues" ON public.certificate_issues;
CREATE POLICY "staff insert certificate_issues" ON public.certificate_issues FOR INSERT TO authenticated
  WITH CHECK (public.is_staff_user(auth.uid()));
DROP POLICY IF EXISTS "Admins can manage certificate_issues" ON public.certificate_issues;
CREATE POLICY "Admins can manage certificate_issues" ON public.certificate_issues FOR ALL TO authenticated
  USING (public.has_role(auth.uid(),'admin') OR public.has_role(auth.uid(),'director'))
  WITH CHECK (public.has_role(auth.uid(),'admin') OR public.has_role(auth.uid(),'director'));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.certificate_issues TO authenticated;
GRANT ALL ON public.certificate_issues TO service_role;

-- 5) camera_face_events table (fixes wizmind-bridge & wizmindEvents.ts)
CREATE TABLE IF NOT EXISTS public.camera_face_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  camera_id text NOT NULL,
  camera_name text,
  source text NOT NULL DEFAULT 'wizmind',
  event_type text NOT NULL DEFAULT 'face_detected',
  snapshot_path text,
  confidence numeric,
  bbox jsonb,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  processed boolean NOT NULL DEFAULT false,
  processed_at timestamptz,
  matched_user_id uuid,
  matched_person_type text,
  matched_name text,
  match_distance numeric,
  attendance_id uuid
);
CREATE INDEX IF NOT EXISTS idx_cfe_camera_created ON public.camera_face_events (camera_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cfe_unprocessed ON public.camera_face_events (created_at DESC) WHERE processed = false;
ALTER TABLE public.camera_face_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "cfe staff read" ON public.camera_face_events;
CREATE POLICY "cfe staff read" ON public.camera_face_events FOR SELECT TO authenticated USING (public.is_staff_user(auth.uid()));
DROP POLICY IF EXISTS "cfe staff update" ON public.camera_face_events;
CREATE POLICY "cfe staff update" ON public.camera_face_events FOR UPDATE TO authenticated
  USING (public.is_staff_user(auth.uid())) WITH CHECK (public.is_staff_user(auth.uid()));
GRANT SELECT, UPDATE ON public.camera_face_events TO authenticated;
GRANT ALL ON public.camera_face_events TO service_role;
ALTER TABLE public.camera_face_events REPLICA IDENTITY FULL;
DO $$ BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE public.camera_face_events;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- 6) parent_student_links table (fixes notificationTriggers.ts fallback)
CREATE TABLE IF NOT EXISTS public.parent_student_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_user_id uuid NOT NULL,
  student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
  student_code text NOT NULL,
  relationship text NOT NULL DEFAULT 'ผู้ปกครอง',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_parent_student_unique ON public.parent_student_links(parent_user_id, student_id);
ALTER TABLE public.parent_student_links ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Parents can view own links" ON public.parent_student_links;
CREATE POLICY "Parents can view own links" ON public.parent_student_links FOR SELECT TO authenticated
  USING (parent_user_id = auth.uid() OR public.is_staff_user(auth.uid()));
DROP POLICY IF EXISTS "Admins manage parent_student_links" ON public.parent_student_links;
CREATE POLICY "Admins manage parent_student_links" ON public.parent_student_links FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director'))
  WITH CHECK (public.has_role(auth.uid(), 'admin') OR public.has_role(auth.uid(), 'director'));
GRANT SELECT, INSERT, UPDATE, DELETE ON public.parent_student_links TO authenticated;
GRANT ALL ON public.parent_student_links TO service_role;

-- 7) Enforce observer read-only RESTRICTIVE policies on the 4 newly restored tables
DO $$
DECLARE tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['grade_lock','certificate_issues','camera_face_events','parent_student_links'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS observer_readonly_insert ON public.%I', tbl);
    EXECUTE format('CREATE POLICY observer_readonly_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK ((SELECT NOT public.is_observer(auth.uid())))', tbl);
    EXECUTE format('DROP POLICY IF EXISTS observer_readonly_update ON public.%I', tbl);
    EXECUTE format('CREATE POLICY observer_readonly_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING ((SELECT NOT public.is_observer(auth.uid()))) WITH CHECK ((SELECT NOT public.is_observer(auth.uid())))', tbl);
    EXECUTE format('DROP POLICY IF EXISTS observer_readonly_delete ON public.%I', tbl);
    EXECUTE format('CREATE POLICY observer_readonly_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING ((SELECT NOT public.is_observer(auth.uid())))', tbl);
  END LOOP;
END $$;

-- 8) Retry the 4 stuck July 2026 Drive trash items (previously failed before Google OAuth was configured)
UPDATE public.line_vault_drive_trash
SET attempts = 0, last_error = NULL
WHERE status = 'pending' AND attempts >= 5;

-- 9) Fix stale old-backend schools.logo_url (verified present in cold_storage_registry/cms-images)
UPDATE public.schools s
SET logo_url = 'https://xgochomleomzyasmtjjm.supabase.co/functions/v1/storage-tier?action=fetch&bucket=cms-images&path='
  || split_part(split_part(s.logo_url, '/cms-images/', 2), '?', 1)
WHERE s.logo_url ~ 'dlkyxvhnnffblerwedjz|gwmszzoqqxmejefhayqf'
  AND s.logo_url LIKE '%/cms-images/%'
  AND EXISTS (
    SELECT 1 FROM public.cold_storage_registry c
    WHERE c.bucket_name = 'cms-images'
      AND c.file_path = split_part(split_part(s.logo_url, '/cms-images/', 2), '?', 1)
  );

-- 10) Update stale system_credentials.supabase_url to canonical backend
UPDATE public.system_credentials
SET value = 'https://xgochomleomzyasmtjjm.supabase.co'
WHERE key = 'supabase_url'
  AND value ~ 'dlkyxvhnnffblerwedjz|gwmszzoqqxmejefhayqf';

-- Security & Free Tier hygiene migration:
-- 1. Revoke anon/PUBLIC EXECUTE on SECURITY DEFINER RPCs that expose PII/codes or mutate state.
-- 2. Enforce caller ownership inside fitness_check_achievements(_user_id).
-- 3. Use Asia/Bangkok date defaults in pick_auto_substitute / validate_schedules.
-- 4. Remove stale retired secret rows from legacy system_credentials table (table preserved).
-- 5. Reduce idle quota-retention cron frequency from 30x/night to 1x/night (02:00 BKK).

REVOKE EXECUTE ON FUNCTION public.get_staff_profiles() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_staff_profiles() TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.get_classroom_subject_teachers(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_classroom_subject_teachers(uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.get_personnel_directory() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_personnel_directory() TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.get_profiles_public(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_profiles_public(uuid[]) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.search_public_profiles(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.search_public_profiles(text) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.get_student_avatars_by_codes(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_student_avatars_by_codes(text[]) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.pick_auto_substitute(integer, integer, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pick_auto_substitute(integer, integer, uuid, uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.pick_auto_substitute_on(date, integer, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pick_auto_substitute_on(date, integer, uuid, uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.substitute_is_free(text, date, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.substitute_is_free(text, date, integer, uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fitness_check_achievements(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fitness_check_achievements(uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.fitness_points_balance(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fitness_points_balance(uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.auto_set_current_period() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.auto_set_current_period() TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.padlet_like_note(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.padlet_like_note(uuid) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.validate_schedules(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.validate_schedules(integer, integer) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.calculate_late_minutes(uuid, date, timestamp with time zone) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.calculate_late_minutes(uuid, date, timestamp with time zone) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fitness_check_achievements(_user_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  total_kcal numeric; total_min int; total_logs int;
  food_logs int; ex_variety int;
  ach record; meets boolean;
BEGIN
  IF auth.role() = 'anon'
     OR (auth.role() = 'authenticated'
         AND (auth.uid() IS DISTINCT FROM _user_id OR public.is_observer(auth.uid()))
         AND NOT public.is_admin_or_director(auth.uid())) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT COALESCE(SUM(kcal_burned),0), COALESCE(SUM(duration_min),0), COUNT(*), COUNT(DISTINCT exercise_id)
    INTO total_kcal, total_min, total_logs, ex_variety
    FROM public.fitness_exercise_logs WHERE user_id = _user_id;
  SELECT COUNT(*) INTO food_logs FROM public.fitness_food_logs WHERE user_id = _user_id;

  FOR ach IN
    SELECT a.* FROM public.fitness_achievements a
    WHERE a.is_active
      AND NOT EXISTS (SELECT 1 FROM public.fitness_user_achievements ua
                      WHERE ua.user_id = _user_id AND ua.achievement_id = a.id)
  LOOP
    meets := CASE ach.metric
      WHEN 'total_kcal' THEN total_kcal >= ach.threshold
      WHEN 'total_minutes' THEN total_min >= ach.threshold
      WHEN 'total_logs' THEN total_logs >= ach.threshold
      WHEN 'food_logs' THEN food_logs >= ach.threshold
      WHEN 'exercise_variety' THEN ex_variety >= ach.threshold
      ELSE false
    END;
    IF meets THEN
      INSERT INTO public.fitness_user_achievements(user_id, achievement_id) VALUES (_user_id, ach.id)
      ON CONFLICT DO NOTHING;
      IF ach.reward_points > 0 THEN
        INSERT INTO public.fitness_points_ledger(user_id, points, reason, source_type, source_id)
        VALUES (_user_id, ach.reward_points, 'ปลดล็อก: ' || ach.name, 'achievement', ach.id);
      END IF;
      INSERT INTO public.portfolio_items(user_id, title, description, category, media_type, media_url, visibility, sort_order)
      VALUES (
        _user_id,
        '🏆 ' || ach.name,
        COALESCE(ach.description,'') || E'\n(เหรียญฟิตเนส +' || ach.reward_points || ' แต้ม)',
        'achievement_badge',
        'link',
        '#fitness-achievement:' || ach.code,
        'school',
        9999
      );
    END IF;
  END LOOP;
END $function$;

CREATE OR REPLACE FUNCTION public.pick_auto_substitute(_dow integer, _period integer, _exclude_personnel uuid, _subject_id uuid DEFAULT NULL::uuid)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT CONCAT(p.prefix, p.first_name, ' ', p.last_name)
  FROM public.personnel p
  WHERE p.status = 'active'
    AND p.id <> COALESCE(_exclude_personnel, '00000000-0000-0000-0000-000000000000'::uuid)
    AND NOT EXISTS (
      SELECT 1 FROM public.schedules s
      WHERE s.day_of_week = _dow
        AND s.period = _period
        AND s.teacher_name = CONCAT(p.prefix, p.first_name, ' ', p.last_name)
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.staff_leaves sl
      WHERE sl.personnel_id = p.id
        AND sl.status = 'approved'
        AND (now() AT TIME ZONE 'Asia/Bangkok')::date BETWEEN sl.start_date AND sl.end_date
    )
  ORDER BY
    CASE WHEN _subject_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM public.schedules s2
      WHERE s2.subject_id = _subject_id
        AND s2.teacher_name = CONCAT(p.prefix, p.first_name, ' ', p.last_name)
    ) THEN 0 ELSE 1 END,
    (SELECT count(*) FROM public.substitute_teaching st
      WHERE st.substitute_teacher = CONCAT(p.prefix, p.first_name, ' ', p.last_name)
        AND st.teaching_date >= (now() AT TIME ZONE 'Asia/Bangkok')::date - 30),
    p.first_name
  LIMIT 1;
$function$;

CREATE OR REPLACE FUNCTION public.validate_schedules(_year integer DEFAULT NULL::integer, _sem integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  result jsonb;
  yr int := COALESCE(_year, EXTRACT(year FROM (now() AT TIME ZONE 'Asia/Bangkok'))::int);
  sm int := COALESCE(_sem, 1);
BEGIN
  SELECT jsonb_build_object(
    'year', yr, 'semester', sm,
    'missing_subject', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', s.id, 'classroom', c.classroom_name, 'day', s.day_of_week,
        'period', s.period, 'subject_name_raw', s.subject_name_raw, 'teacher', s.teacher_name
      ))
      FROM public.schedules s LEFT JOIN public.classrooms c ON c.id = s.classroom_id
      WHERE s.subject_id IS NULL
        AND COALESCE(s.academic_year, yr) = yr AND COALESCE(s.semester, sm) = sm
    ), '[]'::jsonb),
    'missing_teacher', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', s.id, 'classroom', c.classroom_name, 'day', s.day_of_week,
        'period', s.period, 'subject_name_raw', s.subject_name_raw, 'teacher_name', s.teacher_name
      ))
      FROM public.schedules s LEFT JOIN public.classrooms c ON c.id = s.classroom_id
      WHERE s.teacher_id IS NULL AND s.teacher_name IS NOT NULL AND s.teacher_name <> ''
        AND COALESCE(s.academic_year, yr) = yr AND COALESCE(s.semester, sm) = sm
    ), '[]'::jsonb),
    'teacher_conflicts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'teacher_id', teacher_id, 'teacher_name', tn,
        'day', day_of_week, 'period', period, 'classrooms', cls
      ))
      FROM (
        SELECT s.teacher_id, s.day_of_week, s.period,
               (SELECT CONCAT(prefix, first_name, ' ', last_name) FROM public.personnel WHERE id = s.teacher_id) AS tn,
               array_agg(DISTINCT c.classroom_name) AS cls,
               COUNT(DISTINCT s.classroom_id) AS cnt
        FROM public.schedules s LEFT JOIN public.classrooms c ON c.id = s.classroom_id
        WHERE s.teacher_id IS NOT NULL
          AND COALESCE(s.academic_year, yr) = yr AND COALESCE(s.semester, sm) = sm
        GROUP BY s.teacher_id, s.day_of_week, s.period
      ) t WHERE cnt > 1
    ), '[]'::jsonb),
    'classroom_conflicts', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'classroom_id', classroom_id, 'classroom', cn,
        'day', day_of_week, 'period', period, 'subjects', subs
      ))
      FROM (
        SELECT s.classroom_id, s.day_of_week, s.period,
               (SELECT classroom_name FROM public.classrooms WHERE id = s.classroom_id) AS cn,
               array_agg(DISTINCT COALESCE(s.subject_name_raw, '?')) AS subs,
               COUNT(DISTINCT COALESCE(s.subject_id, gen_random_uuid())) AS cnt
        FROM public.schedules s
        WHERE COALESCE(s.academic_year, yr) = yr AND COALESCE(s.semester, sm) = sm
        GROUP BY s.classroom_id, s.day_of_week, s.period
      ) t WHERE cnt > 1
    ), '[]'::jsonb)
  ) INTO result;
  RETURN result;
END;
$function$;

-- Remove stale mismatched secret rows from legacy system_credentials (active flows use app_secrets).
DELETE FROM public.system_credentials WHERE key IN ('service_role_key', 'cron_secret');

-- Ensure idle quota-retention cron runs once nightly (02:00 BKK) instead of 30x/night.
DO $$
DECLARE v_job_id bigint;
BEGIN
  SELECT jobid INTO v_job_id FROM cron.job WHERE jobname = 'quota-retention' LIMIT 1;
  IF v_job_id IS NOT NULL THEN
    PERFORM cron.alter_job(v_job_id, schedule := '0 19 * * *');
  END IF;
END $$;

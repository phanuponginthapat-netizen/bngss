-- Allow advance (future-date) personnel daily work logs and add per-template
-- recurring work items (routine_items) so staff can lock in regular weekday work
-- and append extra daily work items on top. Keeps owner-only staff RLS, composite
-- template ownership FK, immutable daily content snapshots, and weekend/school-holiday guards.

ALTER TABLE public.personnel_work_templates
  ADD COLUMN IF NOT EXISTS routine_items jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE OR REPLACE FUNCTION public.validate_personnel_work_report()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_item jsonb;
  v_d jsonb;
  v_d_num numeric;
BEGIN
  NEW.updated_at := now();

  IF TG_TABLE_NAME = 'personnel_work_templates' THEN
    IF btrim(NEW.title) = '' OR btrim(NEW.position_title) = '' OR cardinality(NEW.scopes) = 0
       OR EXISTS (SELECT 1 FROM unnest(NEW.scopes) scope WHERE scope IS NULL OR btrim(scope) = '') THEN
      RAISE EXCEPTION 'Please define a title, position and nonempty work scopes';
    END IF;

    IF NEW.routine_items IS NULL THEN
      NEW.routine_items := '[]'::jsonb;
    END IF;
    IF jsonb_typeof(NEW.routine_items) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Routine items must be an array';
    END IF;
    FOR v_item IN SELECT value FROM jsonb_array_elements(NEW.routine_items) LOOP
      IF jsonb_typeof(v_item) IS DISTINCT FROM 'object'
         OR coalesce(btrim(v_item->>'scope'), '') = ''
         OR coalesce(btrim(v_item->>'detail'), '') = '' THEN
        RAISE EXCEPTION 'Routine work scopes and details are required';
      END IF;
      IF NOT (v_item->>'scope' = ANY(NEW.scopes)) THEN
        RAISE EXCEPTION 'Routine work scope must exist in template scopes';
      END IF;
      IF jsonb_typeof(v_item->'days') IS DISTINCT FROM 'array' OR jsonb_array_length(v_item->'days') = 0 THEN
        RAISE EXCEPTION 'Routine work must specify at least one weekday (1-5)';
      END IF;
      FOR v_d IN SELECT value FROM jsonb_array_elements(v_item->'days') LOOP
        IF jsonb_typeof(v_d) <> 'number' THEN
          RAISE EXCEPTION 'Routine weekday must be an integer between 1 and 5';
        END IF;
        v_d_num := (v_d::text)::numeric;
        IF v_d_num <> trunc(v_d_num) OR v_d_num < 1 OR v_d_num > 5 THEN
          RAISE EXCEPTION 'Routine weekday must be between 1 (Mon) and 5 (Fri)';
        END IF;
      END LOOP;
    END LOOP;
  ELSE
    -- Weekend and school calendar holiday rules remain enforced.
    -- Future work dates are now permitted so staff can plan/lock routine work in advance.
    IF extract(isodow FROM NEW.work_date) IN (6, 7)
       OR EXISTS (
         SELECT 1 FROM public.academic_events e
         WHERE e.event_type = 'holiday'
           AND e.event_date <= NEW.work_date
           AND coalesce(e.end_date, e.event_date) >= NEW.work_date
       ) THEN
      RAISE EXCEPTION 'Daily work is not required on weekends or calendar holidays';
    END IF;
    IF jsonb_typeof(NEW.items) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Work items must be an array';
    END IF;
    IF jsonb_array_length(NEW.items) = 0
       OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(NEW.items) item
         WHERE coalesce(btrim(item->>'scope'), '') = '' OR coalesce(btrim(item->>'detail'), '') = ''
       ) THEN
      RAISE EXCEPTION 'Work scopes and details are required';
    END IF;
    IF btrim(NEW.position_title) = '' THEN
      RAISE EXCEPTION 'Position is required';
    END IF;
  END IF;

  RETURN NEW;
END $function$;

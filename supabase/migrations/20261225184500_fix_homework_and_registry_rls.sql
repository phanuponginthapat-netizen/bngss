-- 1. Clear stale PP.5 scores when a graded homework submission score is cleared or reverted to non-graded.
CREATE OR REPLACE FUNCTION public.sync_homework_submission_to_pp5()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_column_id uuid;
BEGIN
  SELECT id INTO v_column_id
    FROM public.subject_score_columns
   WHERE homework_assignment_id = NEW.assignment_id
   LIMIT 1;

  IF v_column_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.final_score IS NULL OR COALESCE(NEW.status, '') <> 'graded' THEN
    IF TG_OP = 'UPDATE' AND (OLD.final_score IS NOT NULL OR COALESCE(OLD.status, '') = 'graded') THEN
      UPDATE public.student_column_scores
         SET score = NULL,
             status = COALESCE(NULLIF(NEW.status, ''), 'pending')
       WHERE student_id = NEW.student_id
         AND column_id = v_column_id;
    END IF;
    RETURN NEW;
  END IF;

  INSERT INTO public.student_column_scores (student_id, column_id, score, status)
  VALUES (NEW.student_id, v_column_id, NEW.final_score, 'graded')
  ON CONFLICT (student_id, column_id)
  DO UPDATE SET score = EXCLUDED.score, status = 'graded';

  RETURN NEW;
END;
$$;

-- 2. Allow students/parents (and observers) to read authorized cold_storage_registry metadata
--    for homework-files paths (tasks/, worksheet-pdf/, submissions/, rich-submissions/, replies/,
--    worksheet-audio/, annotations/) matching the storage-tier authorization boundary.
DROP POLICY IF EXISTS cold_storage_authenticated_select ON public.cold_storage_registry;
CREATE POLICY cold_storage_authenticated_select ON public.cold_storage_registry
FOR SELECT TO authenticated
USING (
  has_role(auth.uid(), 'admin'::app_role)
  OR has_role(auth.uid(), 'director'::app_role)
  OR (
    is_observer(auth.uid())
    AND bucket_name <> ALL (ARRAY['backups'::text, 'cold-archive'::text, 'database_export_03_12_26'::text])
  )
  OR (
    has_role(auth.uid(), 'teacher'::app_role)
    AND bucket_name <> ALL (ARRAY['backups'::text, 'cold-archive'::text, 'database_export_03_12_26'::text])
  )
  OR (
    bucket_name = 'homework-files'::text
    AND (
      split_part(file_path, '/'::text, 1) = ANY (ARRAY['assignments'::text, 'worksheets'::text, 'materials'::text, 'templates'::text, 'tasks'::text, 'worksheet-pdf'::text, 'replies'::text])
      OR split_part(file_path, '/'::text, 1) = auth.uid()::text
      OR split_part(file_path, '/'::text, 2) = auth.uid()::text
      OR (
        split_part(file_path, '/'::text, 1) = ANY (ARRAY['submissions'::text, 'rich-submissions'::text, 'worksheet-audio'::text])
        AND (
          split_part(file_path, '/'::text, 2) = auth.uid()::text
          OR split_part(file_path, '/'::text, 3) = auth.uid()::text
          OR split_part(file_path, '/'::text, 2) IN (SELECT s.id::text FROM public.students s WHERE s.auth_user_id = auth.uid() OR s.parent_user_id = auth.uid() OR s.parent_user_id_2 = auth.uid())
          OR split_part(file_path, '/'::text, 3) IN (SELECT s.auth_user_id::text FROM public.students s WHERE s.auth_user_id IS NOT NULL AND (s.parent_user_id = auth.uid() OR s.parent_user_id_2 = auth.uid()))
        )
      )
      OR (
        split_part(file_path, '/'::text, 1) = 'annotations'::text
        AND split_part(file_path, '/'::text, 3) IN (SELECT s.id::text FROM public.students s WHERE s.auth_user_id = auth.uid() OR s.parent_user_id = auth.uid() OR s.parent_user_id_2 = auth.uid())
      )
    )
  )
  OR (
    bucket_name <> ALL (ARRAY['backups'::text, 'cold-archive'::text, 'database_export_03_12_26'::text, 'line-vault'::text, 'document-files'::text, 'homework-files'::text])
    AND split_part(file_path, '/'::text, 1) = auth.uid()::text
  )
);

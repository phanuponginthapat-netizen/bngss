-- Allow signed-in users to check cold_storage_registry metadata (bucket_name,
-- file_path, drive_file_id) so storageUrl.ts can detect mirrored/offloaded
-- Drive copies. File bytes remain strictly protected by storage-tier auth/HMAC.
DROP POLICY IF EXISTS "cold_storage_authenticated_select" ON public.cold_storage_registry;
CREATE POLICY "cold_storage_authenticated_select"
  ON public.cold_storage_registry
  FOR SELECT
  TO authenticated
  USING (true);

GRANT SELECT ON public.cold_storage_registry TO authenticated;

-- Schedule pure-SQL daily academic period sync (0 Edge Function invocations).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')
     AND to_regprocedure('public.sync_current_academic_period()') IS NOT NULL THEN
    PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'sync-academic-period-daily';
    PERFORM cron.schedule('sync-academic-period-daily', '5 17 * * *', 'SELECT public.sync_current_academic_period();');
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'sync-academic-period-daily skipped: %', SQLERRM;
END $$;

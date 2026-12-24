-- Tune background pg_cron polling intervals to stay comfortably inside Supabase Free Tier
-- (500,000 Edge Function invocations/month), and persist the line-vault-drive-cleanup job.
DO $jobs$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobname)
    FROM cron.job
    WHERE jobname IN ('line-vault-drive-cleanup', 'kiosk-offline-alert');

    -- Hourly Drive trash cleanup (saves 92% vs every 5 min: 8,640 -> 720 invocations/month)
    PERFORM cron.schedule(
      'line-vault-drive-cleanup',
      '0 * * * *',
      $cmd$SELECT public.cron_invoke('line-vault-drive-cleanup', '{}'::jsonb, 30000);$cmd$
    );

    -- Check offline kiosks every 15 min during school hours 06:00-19:59 Bangkok (23:00-12:59 UTC)
    -- (saves 81% vs every 5 min 24/7: 8,640 -> ~1,680 invocations/month)
    PERFORM cron.schedule(
      'kiosk-offline-alert',
      '*/15 23,0-12 * * *',
      $cmd$SELECT public.cron_invoke('kiosk-offline-alert', '{}'::jsonb, 30000);$cmd$
    );
  END IF;
END;
$jobs$;

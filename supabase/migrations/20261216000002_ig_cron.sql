-- Schedules for the ig-publisher edge function. Applied after the function is deployed.
-- The shared key is read from Vault at run time; it is never written into the job text.

select cron.schedule(
  'ig-tick',
  '*/5 * * * *',
  $job$
  select net.http_post(
    url := 'https://sgfvjsxmchohawhqraii.supabase.co/functions/v1/ig-publisher',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-ig-key', ig.secret_get('ig_cron_key')),
    body := '{"action":"tick"}'::jsonb,
    timeout_milliseconds := 150000
  );
  $job$
);

select cron.schedule(
  'ig-health',
  '17 5 * * *',
  $job$
  select net.http_post(
    url := 'https://sgfvjsxmchohawhqraii.supabase.co/functions/v1/ig-publisher',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-ig-key', ig.secret_get('ig_cron_key')),
    body := '{"action":"health"}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);

select cron.schedule(
  'ig-sync',
  '7 */6 * * *',
  $job$
  select net.http_post(
    url := 'https://sgfvjsxmchohawhqraii.supabase.co/functions/v1/ig-publisher',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-ig-key', ig.secret_get('ig_cron_key')),
    body := '{"action":"sync"}'::jsonb,
    timeout_milliseconds := 150000
  );
  $job$
);

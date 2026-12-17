-- =====================================================================
-- Email schedule (run once on the live project, after schema.sql and
-- after deploying the send-emails Edge Function).
--
-- Every minute, if any email is waiting, pg_cron calls send-emails.
-- Replace PROJECT_REF below, and set the same secret value as the
-- function's CRON_SECRET:
--   select vault.create_secret('<random string>', 'email_cron_secret');
-- =====================================================================

create extension if not exists pg_net;
create extension if not exists pg_cron;

select cron.unschedule(jobid) from cron.job where jobname = 'send-emails';

select cron.schedule('send-emails', '* * * * *', $job$
  select net.http_post(
    url     := 'https://PROJECT_REF.supabase.co/functions/v1/send-emails',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'email_cron_secret')),
    body    := '{}'::jsonb)
  where exists (select 1 from public.email_outbox
                 where status = 'queued'
                    or (status = 'sending' and locked_at < now() - interval '10 minutes'));
$job$);

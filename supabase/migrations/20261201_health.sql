-- Facts for the daily check; also clears CVs unreferenced for 7 days.
create or replace function public.mella_health() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  with refs as (select substr(c->>'cvFile',4) id from public.hub_data h, jsonb_array_elements(h.value) c
                where h.key='mella_candidates' and c->>'cvFile' like 'cv:%')
  update public.mella_cvs v set orphan_since = case when exists (select 1 from refs where refs.id=v.id) then null
    else coalesce(v.orphan_since, now()) end
    where (v.orphan_since is null) <> exists (select 1 from refs where refs.id=v.id);
  delete from public.mella_cvs where orphan_since < now() - interval '7 days';
  select jsonb_build_object(
    'failed', (select count(*) from public.scheduled_messages where status='failed' and scheduled_for between now()-interval '25 hours' and now()),
    'overdue', (select count(*) from public.scheduled_messages where status='pending' and scheduled_for < now()-interval '30 minutes'),
    'stuck', (select count(*) from public.scheduled_messages where status='sending' and scheduled_for < now()-interval '30 minutes'),
    'dispatch_ok', exists (select 1 from cron.job where jobname='dispatch-scheduled-messages' and active)
       and exists (select 1 from net._http_response where status_code=200 and content like '{"ok":true,"due"%' and created > now()-interval '30 minutes'),
    'missing_cvs', (select count(*) from public.hub_data h, jsonb_array_elements(h.value) c where h.key='mella_candidates'
       and c->>'cvFile' like 'cv:%' and not exists (select 1 from public.mella_cvs v where v.id=substr(c->>'cvFile',4)))
  ) into r;
  return r;
end $$;
revoke all on function public.mella_health() from public, anon, authenticated;
grant execute on function public.mella_health() to service_role;
select cron.schedule('daily-health-check','5 8 * * *', $$
  select net.http_post(
    url := 'https://jectbgqffngbcpxrnklj.supabase.co/functions/v1/send-messages',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name='mella_cron')),
    body := '{"mode":"health"}'::jsonb, timeout_milliseconds := 60000) $$);

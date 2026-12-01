-- Run AFTER send-messages is deployed and a test text has arrived.
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$ begin
  if not exists (select 1 from vault.secrets where name='mella_cron') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32),'hex'),'mella_cron'); end if;
end $$;
create or replace function public.mella_cron_ok(candidate text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from vault.decrypted_secrets where name='mella_cron' and decrypted_secret = candidate) $$;
revoke all on function public.mella_cron_ok(text) from public, anon, authenticated;
grant execute on function public.mella_cron_ok(text) to service_role;
select cron.schedule('dispatch-scheduled-messages','*/10 * * * *', $$
  select net.http_post(
    url := 'https://jectbgqffngbcpxrnklj.supabase.co/functions/v1/send-messages',
    headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name='mella_cron')),
    body := '{"mode":"dispatch"}'::jsonb) $$);

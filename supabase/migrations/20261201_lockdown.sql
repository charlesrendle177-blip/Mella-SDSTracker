-- Lock the database to allow-listed, signed-in users. One transaction.
-- BEFORE running: create public.mella_users and fill it (emails are kept
-- out of this public repo):
--   create table if not exists public.mella_users (email text primary key);
begin;
do $$ begin
  if (select count(*) from public.mella_users) = 0 or exists (
    select 1 from public.mella_users m where not exists (
      select 1 from auth.users u where lower(u.email)=lower(m.email) and u.email_confirmed_at is not null))
  then raise exception 'Allow-list empty, or a listed person has no confirmed login. Nothing changed.'; end if;
end $$;
alter table public.mella_users enable row level security;
revoke all on public.mella_users from anon, authenticated;

create or replace function public.mella_allowed(uid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.users u join public.mella_users m on lower(m.email)=lower(u.email)
                 where u.id = uid and u.email_confirmed_at is not null) $$;
revoke all on function public.mella_allowed(uuid) from public, anon;
grant execute on function public.mella_allowed(uuid) to authenticated, service_role;

do $$ declare p record; begin
  for p in select policyname, tablename from pg_policies
           where schemaname='public' and tablename in ('hub_data','scheduled_messages')
  loop execute format('drop policy %I on public.%I', p.policyname, p.tablename); end loop;
end $$;
alter table public.hub_data enable row level security;
alter table public.scheduled_messages enable row level security;
revoke all on public.hub_data, public.scheduled_messages from anon;
grant select, insert, update, delete on public.hub_data to authenticated;
revoke all on public.scheduled_messages from authenticated;
grant select, insert, update on public.scheduled_messages to authenticated;
-- Only the tracker's own rows; the old todo_* rows stay but are not exposed.
create policy mella_hub on public.hub_data for all to authenticated
  using (key like 'mella\_%' and (select public.mella_allowed(auth.uid())))
  with check (key like 'mella\_%' and (select public.mella_allowed(auth.uid())));
create policy mella_msgs on public.scheduled_messages for all to authenticated
  using ((select public.mella_allowed(auth.uid()))) with check ((select public.mella_allowed(auth.uid())));

alter table public.scheduled_messages drop constraint if exists scheduled_messages_status_check;
alter table public.scheduled_messages add constraint scheduled_messages_status_check
  check (status in ('pending','sending','sent','failed','cancelled'));
alter table public.scheduled_messages drop constraint if exists scheduled_messages_sequence_type_check;
alter table public.scheduled_messages add constraint scheduled_messages_sequence_type_check
  check (sequence_type in ('interview_confirmation','interview_reminder','no_answer_followup',
                           'offer_confirmation','start_reminder','attendance_check'));
commit;

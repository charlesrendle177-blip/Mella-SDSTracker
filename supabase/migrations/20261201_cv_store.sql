-- CV files live here, not inside the candidate list. id = sha256 of the file.
create table if not exists public.mella_cvs (
  id text primary key, data text not null, created_at timestamptz not null default now(), orphan_since timestamptz);
alter table public.mella_cvs enable row level security;
revoke all on public.mella_cvs from anon, authenticated;
grant select, insert on public.mella_cvs to authenticated;
drop policy if exists mella_cvs_read on public.mella_cvs;
drop policy if exists mella_cvs_add on public.mella_cvs;
create policy mella_cvs_read on public.mella_cvs for select to authenticated using ((select public.mella_allowed(auth.uid())));
create policy mella_cvs_add on public.mella_cvs for insert to authenticated with check (
  (select public.mella_allowed(auth.uid())) and id = encode(sha256(convert_to(data,'UTF8')),'hex'));

-- Any save still carrying a CV (e.g. an old open tab) has it moved out here.
create or replace function public.mella_cv_extract() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.key <> 'mella_candidates' or jsonb_typeof(new.value) is distinct from 'array' then return new; end if;
  if not exists (select 1 from jsonb_array_elements(new.value) c where c->>'cvFile' like 'data:%') then return new; end if;
  insert into public.mella_cvs(id, data)
    select distinct on (h) h, d from (select c->>'cvFile' d, encode(sha256(convert_to(c->>'cvFile','UTF8')),'hex') h
      from jsonb_array_elements(new.value) c where c->>'cvFile' like 'data:%') x
    on conflict (id) do nothing;
  new.value := (select jsonb_agg(case when c->>'cvFile' like 'data:%'
      then jsonb_set(c, '{cvFile}', to_jsonb('cv:' || encode(sha256(convert_to(c->>'cvFile','UTF8')),'hex'))) else c end order by o)
    from jsonb_array_elements(new.value) with ordinality t(c, o));
  return new;
end $$;
revoke all on function public.mella_cv_extract() from public, anon, authenticated;

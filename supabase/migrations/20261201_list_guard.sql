-- Refuse any save that would blank or drastically shrink the candidate list.
create or replace function public.mella_list_guard() returns trigger
language plpgsql set search_path = '' as $$
declare o int; n int;
begin
  if tg_op = 'DELETE' then
    if old.key = 'mella_candidates' then raise exception 'candidate list cannot be deleted'; end if;
    return old;
  end if;
  if old.key = 'mella_candidates' then
    if new.key <> old.key or new.value is null or jsonb_typeof(new.value) <> 'array' then
      raise exception 'candidate list must stay a list'; end if;
    o := jsonb_array_length(old.value); n := jsonb_array_length(new.value);
    if o >= 10 and n < o * 0.7 then
      raise exception 'refused: save would remove % of % candidates', o - n, o; end if;
  end if;
  return new;
end $$;
drop trigger if exists mella_list_guard on public.hub_data;
create trigger mella_list_guard before update or delete on public.hub_data
  for each row execute function public.mella_list_guard();

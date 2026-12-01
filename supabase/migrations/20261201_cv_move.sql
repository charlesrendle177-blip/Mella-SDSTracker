-- Run AFTER the app that understands 'cv:' references is live.
drop trigger if exists mella_cv_extract on public.hub_data;
create trigger mella_cv_extract before insert or update on public.hub_data
  for each row execute function public.mella_cv_extract();
update public.hub_data set value = value, updated_at = date_trunc('milliseconds', now()) where key = 'mella_candidates';

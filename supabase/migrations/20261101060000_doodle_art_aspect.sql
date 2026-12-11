-- Records what is already on the Supabase project (added after 20261101050000 without a migration file):
-- saved art is matched per aspect, and the aspect also carries the drawing style ("marker2:16:9").
alter table public.doodle_art add column if not exists aspect text not null default '4:3';

create or replace function public.match_doodle_art_v2(p_char text, p_sig extensions.vector(48), p_aspect text)
returns table (id uuid, image_path text, distance double precision)
language sql stable
set search_path = public, extensions
as $$
  select a.id, a.image_path, (a.sig <-> p_sig)::double precision as distance
  from public.doodle_art a
  where a.char = p_char and a.aspect = p_aspect
  order by a.sig <-> p_sig
  limit 1;
$$;

revoke all on function public.match_doodle_art_v2(text, extensions.vector, text) from public, anon, authenticated;
grant execute on function public.match_doodle_art_v2(text, extensions.vector, text) to service_role;

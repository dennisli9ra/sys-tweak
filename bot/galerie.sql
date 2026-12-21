-- Community-Galerie → Discord #🖼️・galerie (bereits auf dem Server ausgeführt, nur zur Dokumentation)
alter table public.st_gallery add column if not exists discord_msg text;

create or replace function public.st_gallery_discord() returns trigger language plpgsql security definer set search_path to 'public', 'extensions' as $fn$
declare s text; act text;
begin
  if new.status = 'live' and old.status is distinct from 'live' then act := 'add';
  elsif old.status = 'live' and new.status is distinct from 'live' then act := 'remove';
  else return new; end if;
  select value into s from st_config where key = 'bot_secret';
  perform net.http_post(url := 'https://qmsdhokmiuktzxrtrtrq.supabase.co/functions/v1/sys-discord/gallery', body := jsonb_build_object('id', new.id, 'action', act), headers := jsonb_build_object('Content-Type', 'application/json', 'x-sys-secret', s));
  return new;
exception when others then return new;
end $fn$;
drop trigger if exists st_gallery_discord on public.st_gallery;
create trigger st_gallery_discord after update of status on public.st_gallery for each row execute function public.st_gallery_discord();

create or replace function public.st_discord_gallery_get(p_id bigint) returns jsonb language sql security definer set search_path to 'public' as $fn$
  select jsonb_build_object('id', g.id, 'kind', g.kind, 'title', g.title, 'description', g.description, 'preview_path', g.preview_path, 'status', g.status, 'created_at', g.created_at, 'discord_msg', g.discord_msg, 'username', u.username)
  from st_gallery g left join st_accounts u on u.id = g.account_id where g.id = p_id
$fn$;
create or replace function public.st_discord_gallery_set_msg(p_id bigint, p_msg text) returns void language sql security definer set search_path to 'public' as $fn$
  update st_gallery set discord_msg = p_msg where id = p_id
$fn$;
create or replace function public.st_discord_gallery_backlog() returns jsonb language sql security definer set search_path to 'public' as $fn$
  select coalesce(jsonb_agg(x.id order by x.id), '[]'::jsonb) from (select id from st_gallery where status = 'live' and discord_msg is null order by id desc limit 25) x
$fn$;
revoke all on function public.st_discord_gallery_get(bigint) from public, anon, authenticated;
revoke all on function public.st_discord_gallery_set_msg(bigint, text) from public, anon, authenticated;
revoke all on function public.st_discord_gallery_backlog() from public, anon, authenticated;
grant execute on function public.st_discord_gallery_get(bigint) to service_role;
grant execute on function public.st_discord_gallery_set_msg(bigint, text) to service_role;
grant execute on function public.st_discord_gallery_backlog() to service_role;

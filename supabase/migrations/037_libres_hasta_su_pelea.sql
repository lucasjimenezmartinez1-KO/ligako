-- Libres: se pueden fichar a su valor desde el cierre del mercado hasta que empiece SU pelea
-- (antes, solo hasta que empezaba la cartelera).
create or replace function sign_free(p_league uuid, p_fighter text) returns void
language plpgsql security definer set search_path = public as $$
declare e events; o ownership; s squads; fs text;
begin
  if not is_member(p_league) then raise exception 'No eres de esta liga'; end if;
  select * into e from current_event();
  if now() < e.market_closes_at then raise exception 'Mientras el mercado está abierto se ficha pujando'; end if;
  select status into fs from fights where event_id = e.id and p_fighter in (a, b) and status <> 'cancelled' order by ord limit 1;
  if fs is null then raise exception 'Ese luchador no está en esta cartelera'; end if;
  if fs <> 'scheduled' then raise exception 'Su pelea ya ha empezado'; end if;
  if now() < e.starts_at and e.free_from is not null and e.no_shield_from is not null and now() >= e.no_shield_from and now() < e.free_from then
    raise exception 'Ahora es la hora de los clausulazos. El mini mercado para fichar libres abre a las %', to_char(e.free_from at time zone 'Europe/Madrid', 'HH24:MI'); end if;
  perform sync_league(p_league);
  if (select started_at from league_events where league_id = p_league and event_id = e.id) is null then
    raise exception 'En esta liga no se juega este evento: no estuvisteis todos listos'; end if;
  select * into o from ownership where league_id = p_league and event_id = e.id and fighter_id = p_fighter for update;
  if o.fighter_id is null then raise exception 'Ese luchador no está en esta cartelera'; end if;
  if o.owner is not null then raise exception 'Alguien se te ha adelantado'; end if;
  select * into s from squads where league_id = p_league and event_id = e.id and user_id = auth.uid();
  if s.money < o.value then raise exception 'Necesitas %', fmt_m(o.value); end if;
  if team_size(p_league, e.id, auth.uid()) >= max_team(e.id, p_league) then raise exception 'Ya tienes el equipo completo'; end if;
  update squads set money = money - o.value where league_id = p_league and event_id = e.id and user_id = auth.uid();
  update ownership set owner = auth.uid(), paid = o.value, assigned = false where league_id = p_league and event_id = e.id and fighter_id = p_fighter;
  insert into moves (league_id, event_id, text, user_ids)
    values (p_league, e.id, uname(auth.uid()) || ' ficha libre a ' || fname(p_fighter) || ' por ' || fmt_m(o.value), array[auth.uid()]);
  if now() >= e.starts_at then perform recalc_event(e.id); end if;   -- con la cartelera en marcha: se recalcula la clasificación (huecos)
end $$;

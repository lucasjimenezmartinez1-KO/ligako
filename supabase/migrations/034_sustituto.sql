-- Sustituto en una pelea: se cambia solo al luchador que se cae; el rival sigue con su dueño.
-- El que se cae: se devuelve lo pagado a su dueño y se anulan pujas, ofertas y predicciones por él.
-- El que entra: sale al mercado (a su valor escalado a la liga) hasta el cierre de etapa más tardío de los dos.
alter table fights add column if not exists manual boolean not null default false;   -- cambio hecho a mano: la sincronización con ESPN espera a que ESPN coincida

create or replace function replace_fighter(p_fight text, p_out text, p_in text, p_manual boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare f fights; o record; le record; k numeric; v_other text; v_close timestamptz; v_bidders uuid[];
begin
  select * into f from fights where id = p_fight;
  if f.id is null or p_out not in (f.a, f.b) then raise exception 'La pelea no tiene a ese luchador'; end if;
  v_other := case when f.a = p_out then f.b else f.a end;
  update fights set a = case when a = p_out then p_in else a end, b = case when b = p_out then p_in else b end,
    pa = null, manual = p_manual, updated_at = now() where id = p_fight;

  for o in select * from ownership where event_id = f.event_id and fighter_id = p_out and owner is not null loop
    update squads set money = money + coalesce(o.paid, 0), captain = case when captain = o.fighter_id then null else captain end
      where league_id = o.league_id and event_id = o.event_id and user_id = o.owner;
    insert into moves (league_id, event_id, text, user_ids) values (o.league_id, o.event_id,
      fname(p_out) || ' se baja de la pelea: ' || uname(o.owner) || ' recupera ' || fmt_m(coalesce(o.paid, 0)), array[o.owner]);
  end loop;
  delete from predictions where fight_id = p_fight and winner = p_out;
  delete from sale_offers where event_id = f.event_id and (fighter_id = p_out or p_out = any(give));

  for le in select * from league_events where event_id = f.event_id loop
    select array_agg(user_id) into v_bidders from bids where league_id = le.league_id and event_id = f.event_id and fighter_id = p_out;
    select max(closes_at) into v_close from ownership
      where league_id = le.league_id and event_id = f.event_id and fighter_id in (p_out, v_other);
    select sum(value) / nullif(sum(ef.raw), 0) into k from ownership x join event_fighters ef on ef.event_id = x.event_id and ef.fighter_id = x.fighter_id
      where x.league_id = le.league_id and x.event_id = f.event_id and x.fighter_id <> p_out;
    insert into ownership (league_id, event_id, fighter_id, value, closes_at)
      select le.league_id, f.event_id, ef.fighter_id, greatest(1, round(ef.raw * coalesce(k, 1) * 2) / 2),
        case when le.started_at is null then null else v_close end
      from event_fighters ef where ef.event_id = f.event_id and ef.fighter_id = p_in
      on conflict do nothing;
    insert into moves (league_id, event_id, text, user_ids) values (le.league_id, f.event_id,
      'Cambio en la cartelera: ' || fname(p_in) || ' sustituye a ' || fname(p_out) || ' contra ' || fname(v_other) || '. ' || fname(p_in) || ' sale al mercado'
      || case when v_bidders is not null then '. Se anulan las pujas por ' || fname(p_out) else '' end, coalesce(v_bidders, '{}'));
  end loop;
  delete from ownership where event_id = f.event_id and fighter_id = p_out;
  delete from bids where event_id = f.event_id and fighter_id = p_out;
  delete from event_fighters where event_id = f.event_id and fighter_id = p_out;
end $$;
revoke all on function replace_fighter(text, text, text, boolean) from public, anon, authenticated;

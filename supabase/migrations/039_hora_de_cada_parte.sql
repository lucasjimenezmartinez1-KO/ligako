-- Hora de inicio de cada pelea según ESPN (la de su parte de la cartelera): la app la usa para la hora de cada parte
-- y la hora aproximada de cada pelea. live.js la mantiene al día.
alter table fights add column if not exists part_at timestamptz;

-- Evento 335: ESPN pone las primeras preliminares a las 23:00 de Madrid (22:00 UTC), no a las 22:00.
-- Cláusulas y mini mercado hasta la hora anterior. Solo si aún no ha pasado la hora antigua.
update events set starts_at = '2026-12-12 22:00+00', clauses_until = '2026-12-12 21:00+00', free_from = '2026-12-12 21:00+00'
  where id = 335 and now() < '2026-12-12 21:00+00';

update fights set part_at = case
    when slot = 'Primeras preliminares' then timestamptz '2026-12-12 22:00+00'
    when slot = 'Preliminares' then timestamptz '2026-12-13 00:00+00'
    else timestamptz '2026-12-13 02:00+00' end
  where event_id = 335 and part_at is null;

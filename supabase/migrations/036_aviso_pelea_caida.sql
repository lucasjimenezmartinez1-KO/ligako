-- Aviso al móvil cuando se cae la pelea de uno de tus luchadores (o se baja y entra un sustituto).
-- Ahora las peleas caídas se detectan al momento (ESPN y Wikipedia cada minuto en la semana del evento).
create or replace function moves_push() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_f text; v_p text;
begin
  -- Pelea caída (cancel_fight) o luchador que se baja (replace_fighter): aviso al dueño, que recupera su dinero
  if new.user_ids is not null and array_length(new.user_ids, 1) = 1 and new.user_ids[1] is not null then
    if new.text like 'Se cae la pelea de %' then
      v_f := substring(new.text from '^Se cae la pelea de (.+?): ');
      v_p := substring(new.text from ' recupera (.+)$');
      perform send_push(new.user_ids[1], 'Se cae una pelea',
        'Se cae la pelea de ' || coalesce(v_f, 'uno de tus luchadores') || '. Recuperas ' || coalesce(v_p, 'lo que pagaste') || ': ya puedes fichar a otro.', 'cancel-' || new.id);
    elsif new.text like '% se baja de la pelea: %' then
      v_f := substring(new.text from '^(.+?) se baja de la pelea: ');
      v_p := substring(new.text from ' recupera (.+)$');
      perform send_push(new.user_ids[1], 'Cambio en la cartelera',
        coalesce(v_f, 'Uno de tus luchadores') || ' se baja de la pelea. Recuperas ' || coalesce(v_p, 'lo que pagaste') || ' y su sustituto sale al mercado.', 'sub-' || new.id);
    end if;
    return new;
  end if;
  if new.user_ids is null or array_length(new.user_ids, 1) < 2 or new.user_ids[2] is null or new.user_ids[2] = new.user_ids[1] then return new; end if;
  if new.text like '% paga la cláusula de %' then
    v_f := substring(new.text from 'cláusula de (.+?) \(');
    v_p := substring(new.text from '\(([0-9.,]+ M)\)');
    perform send_push(new.user_ids[2], '⚡ ¡Clausulazo!',
      uname(new.user_ids[1]) || ' te ha quitado a ' || coalesce(v_f, 'un luchador') || coalesce(' por ' || replace(v_p, '.', ','), '') || '. Tienes 30 min para recuperarlo.', 'clause-' || new.id);
  elsif new.text like '¡Venganza! %' then
    v_f := substring(new.text from 'recupera a (.+?) pagando');
    perform send_push(new.user_ids[2], '¡Venganza!',
      uname(new.user_ids[1]) || ' ha recuperado a ' || coalesce(v_f, 'su luchador') || '. El dinero ya está en tu cuenta.', 'rev-' || new.id);
  end if;
  return new;
end $$;

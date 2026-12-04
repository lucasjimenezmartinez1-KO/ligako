-- Cierres de etapa (12:00 y 21:00), ofertas del mercado y cierre del mercado a su hora exacta, sin depender de GitHub Actions
-- (antes solo se cerraban cuando pasaba el workflow "Puntos en directo", que entre semana iba cada 3 horas).
-- pg_cron llama cada minuto a close_due_markets(): solo actúa sobre lo que ya ha vencido, así que repetirla no cambia nada.
do $$ begin
  create extension if not exists pg_cron;
exception when others then raise notice 'pg_cron no disponible: %', sqlerrm;
end $$;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'ligako-cierres';
    perform cron.schedule('ligako-cierres', '* * * * *', 'select public.close_due_markets()');
    raise notice 'Cierres programados cada minuto';
  end if;
end $$;

-- Fim da cadência (pedido do Murilo em 01/12/2026): o lead que está no Dia 5, já recebeu a mensagem do Dia 5
-- e não respondeu em 24 horas vai sozinho para "Perdido cadência" (em todos os funis com Dia 5: Mentoria e eSIS).
-- "Recebeu a mensagem do Dia 5" = o envio foi confirmado no CRM (manual_sent_stage = Dia 5) há mais de 24h.
-- Quem respondeu depois do envio (last_inbound_at mais novo) fica onde está, para a equipe atender.

create or replace function public.arquivar_dia5()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  r record; n int; total int := 0; por jsonb := '{}'::jsonb;
begin
  for r in
    select d5.id as dia5, pc.id as perdido, p.name as funil
      from public.stages d5
      join public.pipelines p on p.id = d5.pipeline_id
      join public.stages pc on pc.pipeline_id = d5.pipeline_id and pc.name ilike 'perdido cad%'
     where d5.name = 'Dia 5'
  loop
    with movidos as (
      update public.deals d set stage_id = r.perdido
       where d.stage_id = r.dia5 and d.status = 'open'
         and d.manual_sent_stage = r.dia5
         and d.manual_sent_at < now() - interval '24 hours'
         and (d.last_inbound_at is null or d.last_inbound_at < d.manual_sent_at)
      returning d.id, d.contact_id, d.owner_id
    ), nota as (
      insert into public.activities (type, title, description, deal_id, contact_id, done, done_at, assigned_to)
      select 'note', 'Cadência encerrada: foi para Perdido cadência',
             'Recebeu a mensagem do Dia 5 e não respondeu em 24 horas.', m.id, m.contact_id, true, now(), m.owner_id
        from movidos m
      returning 1
    )
    select count(*) into n from movidos;
    if n > 0 then por := por || jsonb_build_object(r.funil, n); total := total + n; end if;
  end loop;
  return jsonb_build_object('movidos', total, 'por_funil', por);
end $function$;

-- a cada 15 minutos
select cron.unschedule('crm-dia5-perdido') where exists (select 1 from cron.job where jobname = 'crm-dia5-perdido');
select cron.schedule('crm-dia5-perdido', '*/15 * * * *', $$ select public.arquivar_dia5(); $$);

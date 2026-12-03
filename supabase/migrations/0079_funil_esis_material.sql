-- Funil eSIS novo (pedido do Murilo em 03/12/2026):
-- Recebidos → Dia 1 (mensagem 1: "posso te enviar o material?") → Responsivo (respondeu sim: envia o PDF)
-- → Material enviado → Follow-up ("ficou algo de fora?") → Link de compra enviado → Comprou eSIS.
-- Sem Dia 2 a Dia 5 e sem repescagem.
--  * Dia 1 enviado e sem resposta em 2 dias → Perdido cadência;
--  * Material enviado → Follow-up no dia seguinte;
--  * Follow-up enviado e sem resposta em 2 dias → Perdido apresentado.
-- A coluna Follow-up tem papel próprio ('followup'): tem mensagem do dia e entra na lista "Para contatar hoje",
-- mas não faz parte da sequência Dia 1 → Dia 5 (o avanço da cadência manual não mexe nela).

alter table public.stages drop constraint if exists stages_role_check;
alter table public.stages add constraint stages_role_check
  check (role = any (array['inbox', 'day', 'responsive', 'archived', 'reactivate', 'followup']));

-- avanço da cadência manual: o eSIS tem regra própria (2 dias no Dia 1), fica de fora
create or replace function public.avancar_cadencia_manual() returns integer
language plpgsql security definer set search_path = public as $$
declare
  r record;
  nxt public.stages;
  n int := 0;
  hoje timestamptz := date_trunc('day', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo';
begin
  for r in
    select d.id, d.pipeline_id, s.position
      from public.deals d join public.stages s on s.id = d.stage_id
     where d.status = 'open' and s.role = 'day'
       and d.pipeline_id <> 'a465af9b-4756-47d0-9de5-8990ebe32f50'
       and d.manual_sent_stage = d.stage_id and d.manual_sent_at < hoje
  loop
    select * into nxt from public.stages where pipeline_id = r.pipeline_id and role = 'day' and position > r.position order by position limit 1;
    if nxt.id is null then
      select * into nxt from public.stages where pipeline_id = r.pipeline_id and role = 'archived'
       order by (name ilike '%cadência%') desc, position limit 1;
    end if;
    continue when nxt.id is null;
    update public.deals set stage_id = nxt.id where id = r.id;
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function public.avancar_cadencia_manual() from public, anon, authenticated;

create or replace function public.funil_esis() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  pipe constant uuid := 'a465af9b-4756-47d0-9de5-8990ebe32f50';
  hoje timestamptz := date_trunc('day', now() at time zone 'America/Sao_Paulo') at time zone 'America/Sao_Paulo';
  st_dia1 uuid; st_mat uuid; st_fu uuid; st_pc uuid; st_pa uuid;
  n1 int := 0; n2 int := 0; n3 int := 0;
begin
  select id into st_dia1 from public.stages where pipeline_id = pipe and role = 'day' order by position limit 1;
  select id into st_mat  from public.stages where pipeline_id = pipe and name = 'Material enviado';
  select id into st_fu   from public.stages where pipeline_id = pipe and role = 'followup' order by position limit 1;
  select id into st_pc   from public.stages where pipeline_id = pipe and name ilike 'perdido cad%';
  select id into st_pa   from public.stages where pipeline_id = pipe and name ilike 'perdido apresentado%';

  -- Dia 1 enviado há mais de 2 dias, sem resposta → Perdido cadência
  if st_dia1 is not null and st_pc is not null then
    with m as (
      update public.deals d set stage_id = st_pc
       where d.stage_id = st_dia1 and d.status = 'open' and d.manual_sent_stage = st_dia1
         and d.manual_sent_at < now() - interval '2 days'
         and (d.last_inbound_at is null or d.last_inbound_at < d.manual_sent_at)
      returning d.id, d.contact_id, d.owner_id
    ), a as (
      insert into public.activities (type, title, description, deal_id, contact_id, done, done_at, assigned_to)
      select 'note', 'Sem resposta à mensagem 1: foi para Perdido cadência', null, m.id, m.contact_id, true, now(), m.owner_id from m
      returning 1
    ) select count(*) into n1 from m;
  end if;

  -- Material enviado num dia anterior → Follow-up (a mensagem do follow-up fica pendente para enviar)
  if st_mat is not null and st_fu is not null then
    update public.deals d set stage_id = st_fu, manual_sent_stage = null, manual_sent_at = null
     where d.stage_id = st_mat and d.status = 'open' and d.stage_entered_at < hoje;
    get diagnostics n2 = row_count;
  end if;

  -- Follow-up enviado há mais de 2 dias, sem resposta → Perdido apresentado
  if st_fu is not null and st_pa is not null then
    with m as (
      update public.deals d set stage_id = st_pa
       where d.stage_id = st_fu and d.status = 'open' and d.manual_sent_stage = st_fu
         and d.manual_sent_at < now() - interval '2 days'
         and (d.last_inbound_at is null or d.last_inbound_at < d.manual_sent_at)
      returning d.id, d.contact_id, d.owner_id
    ), a as (
      insert into public.activities (type, title, description, deal_id, contact_id, done, done_at, assigned_to)
      select 'note', 'Sem resposta ao follow-up: foi para Perdido apresentado', null, m.id, m.contact_id, true, now(), m.owner_id from m
      returning 1
    ) select count(*) into n3 from m;
  end if;

  return jsonb_build_object('dia1_perdido', n1, 'material_followup', n2, 'followup_perdido', n3);
end $$;
revoke execute on function public.funil_esis() from public, anon, authenticated;

select cron.unschedule('crm-funil-esis') where exists (select 1 from cron.job where jobname = 'crm-funil-esis');
select cron.schedule('crm-funil-esis', '*/15 * * * *', $$ select public.funil_esis(); $$);

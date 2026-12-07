-- Responsivo (funil Mentoria): card parado há 24h úteis (seg a sex, horário de Brasília) volta para a coluna
-- em que estava antes de entrar em Responsivo. Quem entrou direto em Responsivo (sem coluna anterior) vai para o Dia 2.
-- Pedido do Murilo em 06/12/2026.

create or replace function public.horas_uteis(a timestamptz, b timestamptz) returns interval
language sql stable set search_path = public as $$
  select coalesce(sum(
           least(b, (x.dia + interval '1 day') at time zone 'America/Sao_Paulo')
         - greatest(a, x.dia at time zone 'America/Sao_Paulo')), interval '0')
    from generate_series((a at time zone 'America/Sao_Paulo')::date, (b at time zone 'America/Sao_Paulo')::date, interval '1 day') g(d0)
    cross join lateral (select g.d0::timestamp as dia) x
   where b > a and extract(isodow from x.dia) < 6
$$;

create or replace function public.responsivo_voltar() returns integer
language plpgsql security definer set search_path = public as $$
declare
  pipe constant uuid := '00000000-0000-0000-0000-000000000002';
  st_resp uuid; st_dia2 uuid; n int := 0;
begin
  select id into st_resp from public.stages where pipeline_id = pipe and role = 'responsive' limit 1;
  select id into st_dia2 from public.stages where pipeline_id = pipe and name = 'Dia 2' limit 1;
  if st_resp is null or st_dia2 is null then return 0; end if;

  with alvo as (
    select d.id, d.contact_id, d.owner_id, d.stage_entered_at,
           coalesce((select h.from_stage_id
                       from public.deal_stage_history h join public.stages s2 on s2.id = h.from_stage_id
                      where h.deal_id = d.id and h.to_stage_id = st_resp
                        and s2.pipeline_id = pipe and s2.id <> st_resp
                      order by h.changed_at desc limit 1), st_dia2) as volta
      from public.deals d
     where d.stage_id = st_resp and d.status = 'open' and d.title !~* 'teste'
       and public.horas_uteis(d.stage_entered_at, now()) >= interval '24 hours'
  ), m as (
    update public.deals d set stage_id = alvo.volta, position = 0
      from alvo where d.id = alvo.id
    returning d.id, d.contact_id, alvo.owner_id, alvo.stage_entered_at, alvo.volta
  ), a as (
    insert into public.activities (type, title, description, deal_id, contact_id, done, done_at, assigned_to)
    select 'note', 'Saiu de Responsivo: 24h úteis sem avançar',
           'Estava em Responsivo desde ' || to_char(m.stage_entered_at at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI')
           || ' sem avançar. Voltou para "' || s.name || '".',
           m.id, m.contact_id, true, now(), m.owner_id
      from m join public.stages s on s.id = m.volta
    returning 1
  ) select count(*) into n from m;
  return n;
end $$;
revoke execute on function public.responsivo_voltar() from public, anon, authenticated;

select cron.unschedule('crm-responsivo-voltar') where exists (select 1 from cron.job where jobname = 'crm-responsivo-voltar');
select cron.schedule('crm-responsivo-voltar', '*/30 * * * *', $$ select public.responsivo_voltar(); $$);

-- Tags de acompanhamento dos agendados (pedido do Murilo em 06/12/2026), funil Mentoria, colunas
-- "Reunião agendada" e "Reunião hoje". Nada é cancelado nem movido: só sinaliza para o SDR.
--  "24h sem confirmar importância": a mensagem "Importância e confirmação (SIM)" foi enviada há 24h úteis ou mais
--      e nenhuma mensagem de qualificação foi enviada depois dela (o lead ainda não confirmou o SIM).
--  "24h sem finalizar qualificação": as perguntas de qualificação foram enviadas há 24h úteis ou mais e o
--      fechamento (agradecimento pelas respostas) não foi enviado depois delas (o lead ainda não respondeu).
-- As tags entram e saem sozinhas: o cron sincroniza a cada 15 min e o envio da próxima mensagem pelo botão
-- tira a tag na hora.

create or replace function public.tags_agendados() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  t_imp_tag constant text := '24h sem confirmar importância';
  t_qua_tag constant text := '24h sem finalizar qualificação';
  n_add int := 0; n_rem int := 0; k int;
begin
  create temp table _alvo on commit drop as
  with base as (
    select d.contact_id,
      (select max(q.sent_at) from quick_reply_sends q join quick_replies r on r.id = q.quick_reply_id
        where q.deal_id = d.id and r.title = 'Importância e confirmação (SIM)') t_imp,
      (select max(q.sent_at) from quick_reply_sends q join quick_replies r on r.id = q.quick_reply_id
        where q.deal_id = d.id and r.stage = 'qualificacao' and r.position between 200 and 203) t_perg,
      (select max(q.sent_at) from quick_reply_sends q join quick_replies r on r.id = q.quick_reply_id
        where q.deal_id = d.id and r.stage = 'qualificacao') t_qualif,
      (select max(q.sent_at) from quick_reply_sends q join quick_replies r on r.id = q.quick_reply_id
        where q.deal_id = d.id and r.stage = 'qualificacao' and r.position >= 204) t_fech
    from deals d join stages s on s.id = d.stage_id
    where d.pipeline_id = '00000000-0000-0000-0000-000000000002' and d.status = 'open'
      and s.name in ('Reunião agendada', 'Reunião hoje') and d.contact_id is not null
  )
  select contact_id,
    bool_or(t_imp is not null and (t_qualif is null or t_qualif < t_imp) and horas_uteis(t_imp, now()) >= interval '24 hours') as sem_imp,
    bool_or(t_perg is not null and (t_fech is null or t_fech < t_perg) and horas_uteis(t_perg, now()) >= interval '24 hours') as sem_qua
  from base group by contact_id;

  -- tira de quem não está mais na situação
  update contacts c set tags = array_remove(c.tags, t_imp_tag)
   where t_imp_tag = any(coalesce(c.tags, '{}')) and not exists (select 1 from _alvo a where a.contact_id = c.id and a.sem_imp);
  get diagnostics k = row_count; n_rem := n_rem + k;
  update contacts c set tags = array_remove(c.tags, t_qua_tag)
   where t_qua_tag = any(coalesce(c.tags, '{}')) and not exists (select 1 from _alvo a where a.contact_id = c.id and a.sem_qua);
  get diagnostics k = row_count; n_rem := n_rem + k;
  -- coloca em quem entrou na situação
  update contacts c set tags = array_append(coalesce(c.tags, '{}'), t_imp_tag)
    from _alvo a where a.contact_id = c.id and a.sem_imp and not (t_imp_tag = any(coalesce(c.tags, '{}')));
  get diagnostics k = row_count; n_add := n_add + k;
  update contacts c set tags = array_append(coalesce(c.tags, '{}'), t_qua_tag)
    from _alvo a where a.contact_id = c.id and a.sem_qua and not (t_qua_tag = any(coalesce(c.tags, '{}')));
  get diagnostics k = row_count; n_add := n_add + k;
  return jsonb_build_object('colocadas', n_add, 'retiradas', n_rem);
end $$;
revoke execute on function public.tags_agendados() from public, anon, authenticated;

-- envio pelo botão: a próxima mensagem tira a tag na hora (a mensagem dos 2 horários continua tirando "enviar 2 horários")
create or replace function public.tag_horarios_enviado() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if new.contact_id is null then return new; end if;
  select stage, position, body into r from public.quick_replies where id = new.quick_reply_id;
  if not found then return new; end if;
  if r.body like '%[DIA 1]%' and r.body like '%[DIA 2]%' then
    update public.contacts set tags = array_remove(tags, 'enviar 2 horários')
     where id = new.contact_id and 'enviar 2 horários' = any(coalesce(tags, '{}'));
  end if;
  if r.stage = 'qualificacao' then
    update public.contacts set tags = array_remove(tags, '24h sem confirmar importância')
     where id = new.contact_id and '24h sem confirmar importância' = any(coalesce(tags, '{}'));
    if r.position >= 204 then
      update public.contacts set tags = array_remove(tags, '24h sem finalizar qualificação')
       where id = new.contact_id and '24h sem finalizar qualificação' = any(coalesce(tags, '{}'));
    end if;
  end if;
  return new;
end $$;

select cron.unschedule('crm-tags-agendados') where exists (select 1 from cron.job where jobname = 'crm-tags-agendados');
select cron.schedule('crm-tags-agendados', '*/15 * * * *', $$ select public.tags_agendados(); $$);

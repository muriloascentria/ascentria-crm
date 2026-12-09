-- "enviar 2 horários" sai sozinha ao enviar os 2 horários ou quando o card sai de Responsivos.

create or replace function public.tag_horarios_deal() returns trigger
language plpgsql security definer set search_path = public as $$
declare st_resp uuid;
begin
  select id into st_resp from public.stages
   where pipeline_id = '00000000-0000-0000-0000-000000000002' and role = 'responsive' limit 1;
  if st_resp is null or new.contact_id is null then return new; end if;
  if new.stage_id = st_resp and (tg_op = 'INSERT' or old.stage_id is distinct from new.stage_id) then
    update public.contacts set tags = array_append(coalesce(tags, '{}'), 'filtrar')
     where id = new.contact_id and not ('filtrar' = any(coalesce(tags, '{}')));
  elsif tg_op = 'UPDATE' and old.stage_id = st_resp and new.stage_id is distinct from st_resp then
    update public.contacts set tags = array_remove(array_remove(array_remove(tags, 'filtrar'), 'aguardando primeira qualificação'), 'enviar 2 horários')
     where id = new.contact_id and coalesce(tags, '{}') && array['filtrar', 'aguardando primeira qualificação', 'enviar 2 horários'];
  end if;
  return new;
end $$;

create or replace function public.tag_horarios_enviado() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record; destino uuid; tag_nova text;
begin
  if new.contact_id is null then return new; end if;
  select title, stage, position, body into r from public.quick_replies where id = new.quick_reply_id;
  if not found then return new; end if;
  if r.title like 'Primeira mensagem (qualifica%' then
    update public.contacts
       set tags = array_append(array_remove(coalesce(tags, '{}'), 'filtrar'), 'aguardando primeira qualificação')
     where id = new.contact_id and not ('aguardando primeira qualificação' = any(coalesce(tags, '{}')));
    update public.contacts set tags = array_remove(tags, 'filtrar')
     where id = new.contact_id and 'filtrar' = any(coalesce(tags, '{}'));
  end if;
  if r.body like '%[DIA 1]%' and r.body like '%[DIA 2]%' then
    update public.contacts set tags = array_remove(array_remove(array_remove(tags, 'filtrar'), 'aguardando primeira qualificação'), 'enviar 2 horários')
     where id = new.contact_id and coalesce(tags, '{}') && array['filtrar', 'aguardando primeira qualificação', 'enviar 2 horários'];
  end if;
  -- só vale para card em Responsivos e sem reunião marcada (marcar essas respostas "de passagem" não pode tirar
  -- da agenda um lead já agendado, como aconteceu em 08/12)
  if (r.title like 'Se responder 2%' or r.title like 'Se responder 3%')
     and exists (select 1 from public.deals dd join public.stages st on st.id = dd.stage_id
                  where dd.id = new.deal_id and st.role = 'responsive' and dd.meeting_date is null) then
    tag_nova := case when r.title like 'Se responder 2%' then 'lista janeiro' else 'conteúdo' end;
    select id into destino from public.stages
     where pipeline_id = '00000000-0000-0000-0000-000000000002'
       and name = case when r.title like 'Se responder 2%' then 'Lista janeiro' else 'Só conteúdo' end;
    update public.contacts
       set tags = array_append(array_remove(array_remove(array_remove(array_remove(array_remove(coalesce(tags, '{}'),
                  'filtrar'), 'aguardando primeira qualificação'), 'enviar 2 horários'), 'lista janeiro'), 'conteúdo'), tag_nova)
     where id = new.contact_id;
    if destino is not null and new.deal_id is not null then
      update public.deals set stage_id = destino
       where id = new.deal_id and pipeline_id = '00000000-0000-0000-0000-000000000002' and stage_id is distinct from destino
         and meeting_date is null
         and stage_id = (select id from public.stages where pipeline_id = '00000000-0000-0000-0000-000000000002' and role = 'responsive' limit 1);
    end if;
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

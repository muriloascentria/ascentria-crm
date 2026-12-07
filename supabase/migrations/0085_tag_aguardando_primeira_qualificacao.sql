-- Tag "aguardando primeira qualificação" (pedido do Murilo em 07/12/2026):
--  - enviada a "Primeira mensagem (qualifica: 1, 2 ou 3)": sai "enviar 2 horários" e entra "aguardando primeira qualificação";
--  - enviada a mensagem dos 2 horários ([DIA 1]/[DIA 2]): saem as duas;
--  - card sai de Responsivo: saem as duas.

create or replace function public.tag_horarios_deal() returns trigger
language plpgsql security definer set search_path = public as $$
declare st_resp uuid;
begin
  select id into st_resp from public.stages
   where pipeline_id = '00000000-0000-0000-0000-000000000002' and role = 'responsive' limit 1;
  if st_resp is null or new.contact_id is null then return new; end if;
  if new.stage_id = st_resp and (tg_op = 'INSERT' or old.stage_id is distinct from new.stage_id) then
    update public.contacts set tags = array_append(coalesce(tags, '{}'), 'enviar 2 horários')
     where id = new.contact_id and not ('enviar 2 horários' = any(coalesce(tags, '{}')));
  elsif tg_op = 'UPDATE' and old.stage_id = st_resp and new.stage_id is distinct from st_resp then
    update public.contacts set tags = array_remove(array_remove(tags, 'enviar 2 horários'), 'aguardando primeira qualificação')
     where id = new.contact_id and coalesce(tags, '{}') && array['enviar 2 horários', 'aguardando primeira qualificação'];
  end if;
  return new;
end $$;

create or replace function public.tag_horarios_enviado() returns trigger
language plpgsql security definer set search_path = public as $$
declare r record;
begin
  if new.contact_id is null then return new; end if;
  select title, stage, position, body into r from public.quick_replies where id = new.quick_reply_id;
  if not found then return new; end if;
  if r.title like 'Primeira mensagem (qualifica%' then
    update public.contacts
       set tags = array_append(array_remove(coalesce(tags, '{}'), 'enviar 2 horários'), 'aguardando primeira qualificação')
     where id = new.contact_id and not ('aguardando primeira qualificação' = any(coalesce(tags, '{}')));
    update public.contacts set tags = array_remove(tags, 'enviar 2 horários')
     where id = new.contact_id and 'enviar 2 horários' = any(coalesce(tags, '{}'));
  end if;
  if r.body like '%[DIA 1]%' and r.body like '%[DIA 2]%' then
    update public.contacts set tags = array_remove(array_remove(tags, 'enviar 2 horários'), 'aguardando primeira qualificação')
     where id = new.contact_id and coalesce(tags, '{}') && array['enviar 2 horários', 'aguardando primeira qualificação'];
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

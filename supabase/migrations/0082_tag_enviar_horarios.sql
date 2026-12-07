-- Tag "enviar 2 horários" (pedido do Murilo em 06/12/2026):
--  - entra sozinha no contato quando o card do funil Mentoria entra em Responsivo;
--  - sai sozinha quando a mensagem dos 2 horários é enviada pelo botão do CRM (quick_reply_sends)
--    ou quando o card sai de Responsivo.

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
    update public.contacts set tags = array_remove(tags, 'enviar 2 horários')
     where id = new.contact_id and 'enviar 2 horários' = any(coalesce(tags, '{}'));
  end if;
  return new;
end $$;

drop trigger if exists trg_tag_horarios_deal on public.deals;
create trigger trg_tag_horarios_deal after insert or update of stage_id on public.deals
  for each row execute function public.tag_horarios_deal();

create or replace function public.tag_horarios_enviado() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.contact_id is not null and exists (
       select 1 from public.quick_replies r where r.id = new.quick_reply_id and r.body like '%[DIA 1]%' and r.body like '%[DIA 2]%') then
    update public.contacts set tags = array_remove(tags, 'enviar 2 horários')
     where id = new.contact_id and 'enviar 2 horários' = any(coalesce(tags, '{}'));
  end if;
  return new;
end $$;

drop trigger if exists trg_tag_horarios_enviado on public.quick_reply_sends;
create trigger trg_tag_horarios_enviado after insert on public.quick_reply_sends
  for each row execute function public.tag_horarios_enviado();

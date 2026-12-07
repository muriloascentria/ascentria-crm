-- Colunas "Lista janeiro" e "Só conteúdo" no funil Mentoria (pedido do Murilo em 07/12/2026).
-- Ao enviar a resposta pronta "Se responder 2…" o card vai para Lista janeiro com a tag "lista janeiro";
-- ao enviar "Se responder 3…" vai para Só conteúdo com a tag "conteúdo".
-- Nenhuma automação de cadência mexe nessas colunas (role nulo).

update public.stages set position = position + 2
 where pipeline_id = '00000000-0000-0000-0000-000000000002' and position >= 11
   and not exists (select 1 from public.stages where pipeline_id = '00000000-0000-0000-0000-000000000002' and name = 'Lista janeiro');

insert into public.stages (pipeline_id, name, position, color, probability, kind, role)
select '00000000-0000-0000-0000-000000000002', v.name, v.pos, v.color, v.prob, 'open', null
  from (values ('Lista janeiro', 11, '#2471a3', 40), ('Só conteúdo', 12, '#7f8c8d', 10)) v(name, pos, color, prob)
 where not exists (select 1 from public.stages s where s.pipeline_id = '00000000-0000-0000-0000-000000000002' and s.name = v.name);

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
    update public.contacts set tags = array_remove(array_remove(tags, 'filtrar'), 'aguardando primeira qualificação')
     where id = new.contact_id and coalesce(tags, '{}') && array['filtrar', 'aguardando primeira qualificação'];
  end if;
  if r.title like 'Se responder 2%' or r.title like 'Se responder 3%' then
    tag_nova := case when r.title like 'Se responder 2%' then 'lista janeiro' else 'conteúdo' end;
    select id into destino from public.stages
     where pipeline_id = '00000000-0000-0000-0000-000000000002'
       and name = case when r.title like 'Se responder 2%' then 'Lista janeiro' else 'Só conteúdo' end;
    update public.contacts
       set tags = array_append(array_remove(array_remove(array_remove(array_remove(coalesce(tags, '{}'),
                  'filtrar'), 'aguardando primeira qualificação'), 'lista janeiro'), 'conteúdo'), tag_nova)
     where id = new.contact_id;
    if destino is not null and new.deal_id is not null then
      update public.deals set stage_id = destino
       where id = new.deal_id and pipeline_id = '00000000-0000-0000-0000-000000000002' and stage_id is distinct from destino;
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

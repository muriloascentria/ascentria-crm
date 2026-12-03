-- Abertura do material do eSIS pelo link próprio do lead (função "material").
-- Acha o card do funil eSIS pelo começo do id (8 caracteres), marca a 1ª abertura em custom.material_aberto_em,
-- conta as aberturas em custom.material_aberturas e deixa uma nota no histórico na 1ª vez.
create or replace function public.material_aberto(codigo text) returns boolean
language plpgsql security definer set search_path = public as $$
declare d public.deals;
begin
  if codigo !~ '^[0-9a-f]{8}$' then return false; end if;
  select * into d from public.deals
   where pipeline_id = 'a465af9b-4756-47d0-9de5-8990ebe32f50' and id::text like codigo || '%'
   order by created_at desc limit 1;
  if d.id is null then return false; end if;
  update public.deals
     set custom = coalesce(custom, '{}'::jsonb)
       || jsonb_build_object('material_aberturas', coalesce((custom->>'material_aberturas')::int, 0) + 1)
       || case when custom ? 'material_aberto_em' then '{}'::jsonb else jsonb_build_object('material_aberto_em', now()) end
   where id = d.id;
  if not (coalesce(d.custom, '{}'::jsonb) ? 'material_aberto_em') then
    insert into public.activities (type, title, description, deal_id, contact_id, done, done_at, assigned_to)
    values ('note', '📄 Abriu o material do eSIS', null, d.id, d.contact_id, true, now(), d.owner_id);
  end if;
  return true;
end $$;
revoke execute on function public.material_aberto(text) from public, anon, authenticated;
grant execute on function public.material_aberto(text) to service_role;

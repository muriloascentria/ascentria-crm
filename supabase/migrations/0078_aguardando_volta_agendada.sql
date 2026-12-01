-- Pedido do Murilo em 01/12/2026: lead em "Aguardando encaminhamento" que ganhou uma nova reunião
-- (continuação, remarcação) volta sozinho para "Reunião agendada" (ou "Reunião hoje", se for no dia).

create or replace function public.mover_reuniao_hoje()
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  hoje date := (now() at time zone 'America/Sao_Paulo')::date;
  st_hoje uuid; st_ag uuid; st_aguard uuid; foram int := 0; voltaram int := 0; aguardando int := 0; reagendados int := 0;
begin
  select id into st_hoje from public.stages where pipeline_id = '00000000-0000-0000-0000-000000000002' and name = 'Reunião hoje';
  select id into st_ag   from public.stages where pipeline_id = '00000000-0000-0000-0000-000000000002' and name = 'Reunião agendada';
  if st_hoje is null or st_ag is null then return jsonb_build_object('erro', 'coluna não encontrada'); end if;
  select id into st_aguard from public.stages where pipeline_id = '00000000-0000-0000-0000-000000000002' and name = 'Aguardando encaminhamento';

  -- nova reunião marcada para quem estava aguardando encaminhamento
  if st_aguard is not null then
    update public.deals set stage_id = case when meeting_date = hoje then st_hoje else st_ag end
     where stage_id = st_aguard and status = 'open'
       and (meeting_date > hoje
            or (meeting_date = hoje and meeting_time > (now() at time zone 'America/Sao_Paulo')::time));
    get diagnostics reagendados = row_count;
  end if;

  update public.deals set stage_id = st_hoje
   where stage_id = st_ag and status = 'open' and meeting_date = hoje;
  get diagnostics foram = row_count;

  update public.deals set stage_id = st_ag
   where stage_id = st_hoje and status = 'open' and meeting_date > hoje;
  get diagnostics voltaram = row_count;

  if st_aguard is not null then
    update public.deals set stage_id = st_aguard
     where stage_id = st_hoje and status = 'open' and (meeting_date is null or meeting_date < hoje);
    get diagnostics aguardando = row_count;
  end if;

  return jsonb_build_object('foram_para_hoje', foram, 'voltaram_para_agendada', voltaram,
                            'foram_para_aguardando', aguardando, 'aguardando_reagendados', reagendados);
end $function$;

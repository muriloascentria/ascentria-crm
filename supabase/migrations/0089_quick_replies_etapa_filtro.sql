-- Grupo "Respostas 2 e 3" (filtro) nas respostas prontas: fica fora da sequência de agendamento.
alter table public.quick_replies drop constraint quick_replies_stage_check;
alter table public.quick_replies add constraint quick_replies_stage_check check (stage is null or stage = any (array['agendamento','qualificacao','confirmacao','remarcacao','pos','cobranca','esis','filtro']));
update public.quick_replies set stage='filtro', position = case when title like 'Se responder 2%' then 1 else 2 end where title like 'Se responder 2%' or title like 'Se responder 3%';

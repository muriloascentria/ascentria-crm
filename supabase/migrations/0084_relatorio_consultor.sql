-- Relatório do consultor depois de cada consultoria (pedido do Murilo em 07/12/2026).
-- Depois que a consultora registra a sessão no card (presença, resultado, objeção 1 e observações), a tarefa
-- agendada "Relatório do consultor (eCRM)" lê a transcrição da reunião, compara com a inteligência de vendas
-- (tabela inteligencia_vendas) e grava em deals.auditoria um relatório direto: onde não seguiu o roteiro,
-- os erros em ordem, onde perdeu (ou arriscou) a venda, o que melhorar e 3 pontos positivos.
-- O card só abre o relatório quando o registro da sessão estiver completo.

alter table public.deals
  add column if not exists auditoria jsonb,
  add column if not exists auditoria_pronta_em timestamptz,
  add column if not exists auditoria_erro text;

comment on column public.deals.auditoria is
  'Relatório do consultor (JSON): resumo, perda, erros[{texto,minutagem}], melhorar[], positivos[], registro. Escrito pela tarefa agendada.';

-- Inteligência de vendas (roteiro obrigatório, boas práticas, encontros diários) usada pela tarefa agendada.
create table if not exists public.inteligencia_vendas (
  slug text primary key,
  titulo text not null,
  conteudo text not null,
  ordem int not null default 0,
  atualizado_em timestamptz not null default now()
);
alter table public.inteligencia_vendas enable row level security;
drop policy if exists inteligencia_vendas_ler on public.inteligencia_vendas;
create policy inteligencia_vendas_ler on public.inteligencia_vendas for select to authenticated using (public.is_manager_or_admin());

-- Fila: sessões com registro completo, lead presente e ainda sem relatório (a tarefa confere a transcrição certa
-- nos anexos da reunião: o link do registro às vezes é de outra reunião).
create or replace view public.auditoria_pendentes with (security_invoker = true) as
select d.id, d.title, d.meeting_date, d.sessao_salva_em,
  d.sessao_registro->>'vendedor' as consultor, d.sessao_registro->>'lead' as lead,
  d.sessao_registro->>'resultado' as resultado,
  coalesce(nullif(d.sessao_registro->>'transcricao', ''), '') as transcricao,
  coalesce(nullif(d.sessao_registro->>'transcricao2', ''), '') as transcricao2,
  d.sessao_registro->'partes_extras' as partes_extras,
  d.meeting_files
from public.deals d
where d.sessao_salva_em is not null
  and d.auditoria is null
  and coalesce(d.auditoria_erro, '') not like 'material insuficiente%'
  and d.sessao_registro->>'presenca' = 'Show'
  and coalesce(d.sessao_registro->>'resultado', '') <> ''
  and coalesce(btrim(d.sessao_registro->>'objecao1'), '') <> ''
  and coalesce(btrim(d.sessao_registro->>'observacoes'), '') <> ''
  and d.sessao_salva_em > now() - interval '7 days';
revoke all on public.auditoria_pendentes from anon, authenticated;

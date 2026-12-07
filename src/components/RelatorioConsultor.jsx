import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { fmtDateTime } from '../lib/utils'

// O relatório só abre depois que a consultora registrou a sessão com estes campos.
const OBRIGATORIOS = [
  ['presenca', 'presença (Show ou No-show)'],
  ['resultado', 'resultado (vendido, não vendido, incompleto…)'],
  ['objecao1', 'objeção 1'],
  ['observacoes', 'observações'],
]
const vazio = (v) => !String(v ?? '').trim()

/** O que ainda falta registrar para o relatório abrir ([] = registro completo). */
export function faltaParaRelatorio(deal) {
  const r = deal?.sessao_registro || {}
  if (!deal?.sessao_salva_em) return OBRIGATORIOS.map(([, rotulo]) => rotulo)
  if (r.presenca === 'No-show') return []
  return OBRIGATORIOS.filter(([k]) => vazio(r[k])).map(([, rotulo]) => rotulo)
}

/** Resumo curto para o cabeçalho da seção. */
export function resumoRelatorio(deal) {
  if (deal?.sessao_registro?.presenca === 'No-show' && deal?.sessao_salva_em) return 'lead não compareceu'
  if (faltaParaRelatorio(deal).length) return '🔒 abre depois do registro'
  return deal?.auditoria_pronta_em ? '✨ pronto · toque para ler' : '⏳ em preparo'
}

const Min = ({ m }) => (m ? <span className="muted"> ({m})</span> : null)

/**
 * Seção "Feedback para o consultor" do card: análise da reunião feita a partir da transcrição e da inteligência de
 * vendas (roteiro obrigatório, vendas efetivadas, encontros diários). Escrita pela tarefa agendada
 * "Relatório do consultor (eCRM)" em deals.auditoria. Travada até o registro da sessão estar completo.
 */
export default function RelatorioConsultor({ deal }) {
  const [d, setD] = useState(deal)
  useEffect(() => {
    let vivo = true
    // lê na hora: o registro pode ter acabado de ser salvo e o relatório pode ter ficado pronto com o card aberto
    supabase.from('deals').select('id, sessao_registro, sessao_salva_em, auditoria, auditoria_pronta_em, auditoria_erro').eq('id', deal.id).maybeSingle()
      .then(({ data }) => { if (vivo && data) setD((x) => ({ ...x, ...data })) })
    return () => { vivo = false }
  }, [deal.id, deal.sessao_salva_em])

  const falta = faltaParaRelatorio(d)
  if (falta.length) {
    return (
      <div className="small">
        🔒 O feedback abre depois que a sessão for registrada na seção <b>Registro da sessão</b>. Falta preencher: {falta.join(', ')}.
      </div>
    )
  }
  if (d.sessao_registro?.presenca === 'No-show') return <div className="small muted">Sem feedback: a lead não compareceu à reunião.</div>
  const a = d.auditoria
  if (!a) {
    return (
      <div className="small">
        {d.auditoria_erro
          ? <>Não foi possível gerar o feedback: {d.auditoria_erro}</>
          : !d.sessao_registro?.transcricao
            ? <>⏳ Aguardando a transcrição da reunião. Assim que o Google anexar, o feedback fica pronto em até 1 hora.</>
            : <>⏳ O feedback está sendo preparado e fica pronto em até 1 hora depois do registro (entre 8h e 23h).</>}
      </div>
    )
  }
  return (
    <div className="stack relatorio-consultor" style={{ gap: 14 }}>
      <div className="small muted">
        {[a.consultor, a.data, a.resultado, a.duracao].filter(Boolean).join(' · ')}
        {d.auditoria_pronta_em ? ` · gerado em ${fmtDateTime(d.auditoria_pronta_em)}` : ''}
      </div>
      {a.resumo && <p style={{ margin: 0 }}>{a.resumo}</p>}
      {a.perda && (
        <div>
          <div className="rc-tit">{/vendido/i.test(a.resultado || '') && !/não/i.test(a.resultado || '') ? 'Onde a venda correu risco' : 'Onde a venda se perdeu'}</div>
          <p style={{ margin: 0 }}>{a.perda}</p>
        </div>
      )}
      {!!a.erros?.length && (
        <div>
          <div className="rc-tit">Onde não seguiu o roteiro (em ordem)</div>
          <ol className="rc-lista">{a.erros.map((e, i) => <li key={i}>{e.texto}<Min m={e.minutagem} /></li>)}</ol>
        </div>
      )}
      {!!a.melhorar?.length && (
        <div className="rc-caixa">
          <div className="rc-tit">O que melhorar na próxima reunião</div>
          <ol className="rc-lista">{a.melhorar.map((t, i) => <li key={i}>{typeof t === 'string' ? t : t.texto}</li>)}</ol>
        </div>
      )}
      {!!a.positivos?.length && (
        <div>
          <div className="rc-tit">3 pontos positivos</div>
          <ul className="rc-lista">{a.positivos.map((e, i) => <li key={i}>✅ {typeof e === 'string' ? e : e.texto}<Min m={e.minutagem} /></li>)}</ul>
        </div>
      )}
      {a.registro && (
        <div>
          <div className="rc-tit">Conferência do registro</div>
          <p style={{ margin: 0 }} className="small">{a.registro}</p>
        </div>
      )}
    </div>
  )
}

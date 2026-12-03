import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useApp } from '../lib/store'
import { isManual, devidos } from '../lib/manual'
import { PIPES_COBRANCA, proximaCobranca } from './CobrarHoje'

/**
 * Aviso em TODAS as telas com os envios pendentes de TODOS os funis (pedido do Murilo em 29/11/2026):
 * mesmo com a tela da Mentoria aberta, aparece que há mensagem do eSIS (ou de outro funil) para mandar hoje.
 *  - funis com sequência (Recebidos/Dia 1…): quantos estão no "Para contatar hoje";
 *  - Inadimplentes e Cobrança: quantos estão no "Cobrar hoje" / "Lembrar hoje".
 * Cada funil tem o botão "Abrir", que leva ao funil com a lista já aberta.
 * (Os lembretes de reunião à mão continuam no aviso vermelho, que também vale para todos os funis.)
 */
async function todas(q) {
  const out = []
  for (let de = 0; ; de += 1000) {
    const { data, error } = await q().range(de, de + 999)
    if (error) throw error
    out.push(...(data || []))
    if (!data || data.length < 1000) break
  }
  return out
}

export default function EnviosPendentes() {
  const { pipelines, stages, settings } = useApp()
  const navigate = useNavigate()
  const [itens, setItens] = useState([])
  const manual = isManual(settings)

  const load = useCallback(async () => {
    if (!pipelines.length || !stages.length) return
    const lista = []
    // 1) sequência (Para contatar hoje)
    if (manual) {
      const seq = stages.filter((s) => ['inbox', 'day', 'followup'].includes(s.role))
      if (seq.length) {
        const deals = await todas(() => supabase.from('deals')
          .select('id, pipeline_id, stage_id, status, manual_sent_stage, contact:contacts(phone, wa_id, source, optin, marketing_opt_out)')
          .eq('status', 'open').in('stage_id', seq.map((s) => s.id)).order('id'))
        const lst = devidos(deals, stages)
        for (const p of pipelines) {
          const n = lst.filter((d) => d.pipeline_id === p.id).length
          if (n) lista.push({ k: `hoje:${p.id}`, pipe: p, n, tipo: 'hoje', txt: 'para contatar hoje' })
        }
      }
    }
    // 2) cobrança (Cobrar hoje / Lembrar hoje)
    const cobStages = stages.filter((s) => PIPES_COBRANCA.includes(s.pipeline_id))
    if (cobStages.length) {
      const deals = await todas(() => supabase.from('deals')
        .select('id, pipeline_id, stage_id, manual_sent_stage, manual_sent_at, custom')
        .in('pipeline_id', PIPES_COBRANCA).order('id'))
      for (const pid of PIPES_COBRANCA) {
        const p = pipelines.find((x) => x.id === pid)
        if (!p) continue
        const n = deals.filter((d) => d.pipeline_id === pid && proximaCobranca(d, cobStages)).length
        if (n) lista.push({ k: `cobrar:${pid}`, pipe: p, n, tipo: 'cobrar', txt: pid === PIPES_COBRANCA[0] ? 'para cobrar hoje' : 'para lembrar hoje' })
      }
    }
    setItens(lista)
  }, [pipelines, stages, manual])

  useEffect(() => {
    const rodar = () => load().catch((e) => console.warn('envios pendentes', e?.message))
    rodar()
    const iv = setInterval(() => { if (document.visibilityState === 'visible') rodar() }, 60_000)
    // ao confirmar um envio numa lista, o aviso atualiza na hora
    const f = () => rodar()
    window.addEventListener('crm:envios', f)
    return () => { clearInterval(iv); window.removeEventListener('crm:envios', f) }
  }, [load])

  if (!itens.length) return null
  const total = itens.reduce((a, x) => a + x.n, 0)
  return (
    <div className="envios-pendentes" role="status">
      <b className="envios-pendentes-titulo">📋 {total === 1 ? '1 envio pendente' : `${total} envios pendentes`} nos funis:</b>
      {itens.map((x) => (
        <span key={x.k} className="envios-pendentes-item">
          <span><b>{x.pipe.name}</b> · {x.n} {x.txt}</span>
          <button type="button" className="btn sm" onClick={() => navigate(`/funil?funil=${x.pipe.id}&abrir=${x.tipo}`)}>Abrir</button>
        </span>
      ))}
    </div>
  )
}

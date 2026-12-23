import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'

const PIPE_ESIS = 'a465af9b-4756-47d0-9de5-8990ebe32f50'
const DIAS = 7

/**
 * Lembrete (em todas as telas) das demonstrações do eSIS marcadas para os próximos 7 dias.
 * O funil do eSIS é pouco aberto pela equipe, então o aviso fica no topo de qualquer tela até 1h depois
 * do horário da demonstração (pedido do Murilo, 23/12/2026). No dia da demonstração o aviso fica em destaque.
 */
export default function DemosEsis() {
  const navigate = useNavigate()
  const [itens, setItens] = useState([])

  const load = useCallback(async () => {
    const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    const fim = new Date(Date.now() + DIAS * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
    const { data } = await supabase.from('deals')
      .select('id, title, meeting_date, meeting_time, meeting_link, contact:contacts(name), seller:calendar_sellers(name), stage:stages(kind)')
      .eq('pipeline_id', PIPE_ESIS).eq('status', 'open')
      .gte('meeting_date', hoje).lte('meeting_date', fim)
      .order('meeting_date').order('meeting_time')
    const agora = Date.now()
    setItens((data || []).filter((d) => {
      if (d.stage?.kind && d.stage.kind !== 'open') return false
      const hora = String(d.meeting_time || '23:59').slice(0, 5)
      return new Date(`${d.meeting_date}T${hora}:00-03:00`).getTime() > agora - 3_600_000
    }))
  }, [])
  useEffect(() => {
    load()
    const iv = setInterval(load, 60_000)
    return () => clearInterval(iv)
  }, [load])

  if (!itens.length) return null
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
  const amanha = new Date(Date.now() + 86_400_000).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
  const dia = (d) => (d === hoje ? 'HOJE' : d === amanha ? 'amanhã' : `${d.slice(8, 10)}/${d.slice(5, 7)}`)
  const hora = (t) => (t ? String(t).slice(0, 5).replace(':00', 'h').replace(':', 'h') : '')
  const temHoje = itens.some((d) => d.meeting_date === hoje)

  return (
    <div className={'alert-esis' + (temHoje ? ' alert-esis-hoje' : '')} role="status">
      <div className="alert-esis-titulo">📅 {itens.length === 1 ? 'Demonstração do eSIS agendada' : `${itens.length} demonstrações do eSIS agendadas`}</div>
      <div className="stack" style={{ gap: 6, marginTop: 8 }}>
        {itens.map((d) => (
          <div key={d.id} className="alert-esis-item">
            <div className="grow" style={{ minWidth: 0 }}>
              <b>{dia(d.meeting_date)}{d.meeting_time ? `, às ${hora(d.meeting_time)}` : ''}</b>
              <span> · {d.contact?.name || d.title}</span>
              {d.seller?.name && <span> · com <b>{d.seller.name}</b></span>}
            </div>
            {d.meeting_link && <a className="btn sm" href={d.meeting_link} target="_blank" rel="noreferrer">Abrir Meet</a>}
            <button type="button" className="btn sm alert-esis-btn" onClick={() => navigate(`/funil?negocio=${d.id}`)}>Abrir card</button>
          </div>
        ))}
      </div>
    </div>
  )
}

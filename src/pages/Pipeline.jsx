import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useApp } from '../lib/store'
import { fmtMoney, fmtDate } from '../lib/utils'
import { Avatar, Empty } from '../components/ui'
import DealModal from '../components/DealModal'
import { daysIn, runCadenceNow, simulateInstagramDM, moveInboxToDay1, sentLast24h } from '../lib/wa'
import { DEMO } from '../lib/supabase'
import ContatarHoje from '../components/ContatarHoje'
import CobrarHoje, { PIPES_COBRANCA, proximaCobranca } from '../components/CobrarHoje'
import { isManual, devidos } from '../lib/manual'
import { useMobile } from '../lib/useMobile'
import { leadAssinouEm } from '../lib/contrato'
import { useSearchParams } from 'react-router-dom'

/**
 * Rodinha do mouse rola o quadro na horizontal, com animação suave.
 * Sobre a lista de cards de uma coluna que ainda tem conteúdo para rolar na vertical,
 * a rodinha continua rolando a coluna (comportamento normal).
 */
function useWheelToHorizontal() {
  const ref = useRef(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let target = el.scrollLeft
    let raf = 0
    const animate = () => {
      const diff = target - el.scrollLeft
      if (Math.abs(diff) < 0.5) { el.scrollLeft = target; raf = 0; return }
      el.scrollLeft += diff * 0.18
      raf = requestAnimationFrame(animate)
    }
    const onWheel = (e) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return // zoom ou trackpad já horizontal
      const body = e.target.closest?.('.col-body')
      if (body && body.scrollHeight > body.clientHeight) {
        const canDown = body.scrollTop + body.clientHeight < body.scrollHeight - 1
        const canUp = body.scrollTop > 0
        if ((e.deltaY > 0 && canDown) || (e.deltaY < 0 && canUp)) return
      }
      const max = el.scrollWidth - el.clientWidth
      if (max <= 0) return
      e.preventDefault()
      const step = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY
      if (!raf) target = el.scrollLeft
      target = Math.max(0, Math.min(max, target + step * 1.2))
      if (!raf) raf = requestAnimationFrame(animate)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => { el.removeEventListener('wheel', onWheel); if (raf) cancelAnimationFrame(raf) }
  })
  return ref
}

const isUnread = (d) => !!d.last_inbound_at && (!d.seen_at || new Date(d.last_inbound_at) > new Date(d.seen_at))

// Busca por nome (sem acento) ou pelo telefone (só os dígitos)
const semAcento = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
// Tags de destaque na capa do card (pedido do Murilo em 03/12/2026): indicação, consultor para agendar e renovação.
// As outras tags do contato (importado, Mentoria Essência...) continuam só no contato.
const TAG_DESTAQUE = /^(indica[cç][aã]o|agendar com|renova[cç][aã]o|enviar 2 hor|filtrar$|aguardando primeira|24h sem)/i
const tagsDestaque = (d) => [...new Set((Array.isArray(d.contact?.tags) ? d.contact.tags : []).map((t) => String(t || '').trim()).filter((t) => TAG_DESTAQUE.test(t)))]
const tagCor = (t) => (/^indica/i.test(t) ? 'indicacao' : /^agendar/i.test(t) ? 'agendar' : /^(enviar 2 hor|filtrar$)/i.test(t) ? 'horarios' : /^aguardando primeira/i.test(t) ? 'aguardando' : /^24h sem/i.test(t) ? 'alerta' : 'renovacao')

function bateBusca(d, q) {
  const t = semAcento(q).trim()
  if (!t) return true
  const dig = t.replace(/\D/g, '')
  if (dig.length >= 4 && String((d.contact?.phone || '') + ' ' + (d.contact?.wa_id || '')).replace(/\D/g, '').includes(dig)) return true
  return semAcento(d.title + ' ' + (d.contact?.name || '')).includes(t)
}

export default function Pipeline() {
  const { pipelines, stages, users, settings, toast, label, profile, isManager } = useApp()
  const boardRef = useWheelToHorizontal()
  const chipsRef = useRef(null)
  const [pipelineId, setPipelineId] = useState(null)
  const [deals, setDeals] = useState([])
  // mês dos indicadores (placar, metas, ranking, objeções e upsell mudam juntos)
  const [dadosInd, setDadosInd] = useState(null) // números do mês (placar e indicadores usam a mesma fonte)
  const [mesInd, setMesInd] = useState(() => { const h = new Date(); return { y: h.getFullYear(), m: h.getMonth() } })
  const [q, setQ] = useState('')
  const [onlyMine, setOnlyMine] = useState(false)
  const [modal, setModal] = useState(null) // { deal, defaults }
  const [dragId, setDragId] = useState(null)
  const [over, setOver] = useState(null)
  const [sent24, setSent24] = useState(null)
  const [hojeAberto, setHojeAberto] = useState(false)
  const [cobrarAberto, setCobrarAberto] = useState(false)
  const manual = isManual(settings)
  // lembretes do encontro que não saíram sozinhos (viraram tarefa) e ainda não foram feitos
  const [pendLembretes, setPendLembretes] = useState([])

  useEffect(() => { if (!pipelineId && pipelines.length) setPipelineId(pipelines.find((p) => p.is_default)?.id || pipelines[0].id) }, [pipelines, pipelineId])

  const load = useCallback(async () => {
    if (!pipelineId) return
    // o Supabase devolve no máximo 1.000 linhas por consulta: busca em páginas para nenhum card ficar de fora
    const data = []
    let error = null
    for (let de = 0; ; de += 1000) {
      const r = await supabase.from('deals')
        .select('*, contact:contacts(name, phone, wa_id, source, tags, optin, marketing_opt_out), seller:calendar_sellers(name)')
        .eq('pipeline_id', pipelineId).order('position').order('created_at', { ascending: false }).order('id')
        .range(de, de + 999)
      if (r.error) { error = r.error; break }
      data.push(...(r.data || []))
      if (!r.data || r.data.length < 1000) break
    }
    if (error) toast(error.message, 'err')
    // "Reunião hoje" mostra também as reuniões de hoje dos outros funis (ex.: demonstração do eSIS), pedido do Murilo
    // em 09/12/2026. O card continua no funil dele: aqui só aparece (não arrasta), e abre com a coluna verdadeira.
    const colHoje = stages.find((s) => s.pipeline_id === pipelineId && s.name === 'Reunião hoje')
    if (colHoje) {
      const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' })
      const arquivadas = new Set(stages.filter((s) => s.role === 'archived' || s.kind === 'won' || s.kind === 'lost').map((s) => s.id))
      const { data: outros } = await supabase.from('deals')
        .select('*, contact:contacts(name, phone, wa_id, source, tags, optin, marketing_opt_out), seller:calendar_sellers(name)')
        .eq('pipeline_id', 'a465af9b-4756-47d0-9de5-8990ebe32f50').neq('pipeline_id', pipelineId).eq('meeting_date', hoje).eq('status', 'open')
      for (const d of outros || []) {
        if (arquivadas.has(d.stage_id)) continue
        const funil = pipelines.find((x) => x.id === d.pipeline_id)?.name || 'outro funil'
        data.push({ ...d, _externo: true, _stage_real: d.stage_id, _funil: funil, stage_id: colHoje.id })
      }
    }
    setDeals(data)
    const { data: acts } = await supabase.from('activities').select('id, deal_id, title, created_at')
      .eq('done', false).like('title', 'Enviar lembrete à mão%').gte('created_at', new Date(Date.now() - 2 * 86_400_000).toISOString())
    setPendLembretes(acts || [])
  }, [pipelineId, toast, stages, pipelines])
  useEffect(() => { load() }, [load])
  // relatório enviado de dentro do card: sai na hora do aviso verde e da etiqueta
  useEffect(() => {
    const f = (e) => setDeals((ds) => ds.map((d) => (d.id === e.detail?.dealId ? { ...d, relatorio_enviado_em: new Date().toISOString() } : d)))
    window.addEventListener('crm:relatorio-enviado', f)
    return () => window.removeEventListener('crm:relatorio-enviado', f)
  }, [])
  useEffect(() => {
    const iv = setInterval(() => { if (document.visibilityState === 'visible' && !dragId && !modal && !hojeAberto && !cobrarAberto) load() }, 30_000)
    return () => clearInterval(iv)
  }, [load, dragId, modal, hojeAberto, cobrarAberto])
  // link do aviso de contrato assinado (/funil?negocio=<id>): abre o card certo, no funil dele
  const [params, setParams] = useSearchParams()
  // botão "Abrir" do aviso de envios pendentes (/funil?funil=<id>&abrir=hoje|cobrar): vai ao funil com a lista aberta
  useEffect(() => {
    const f = params.get('funil')
    if (!f || params.get('negocio')) return
    setPipelineId(f)
    const abrir = params.get('abrir')
    if (abrir === 'hoje') { setCobrarAberto(false); setHojeAberto(true) }
    if (abrir === 'cobrar') { setHojeAberto(false); setCobrarAberto(true) }
    setParams({}, { replace: true })
  }, [params]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const id = params.get('negocio')
    if (!id) return
    ;(async () => {
      const { data: d } = await supabase.from('deals').select('*, contact:contacts(name, phone, wa_id, source, tags, optin, marketing_opt_out), seller:calendar_sellers(name)').eq('id', id).maybeSingle()
      if (d) { if (d.pipeline_id) setPipelineId(d.pipeline_id); setModal({ deal: d }) }
      setParams({}, { replace: true })
    })()
  }, [params]) // eslint-disable-line react-hooks/exhaustive-deps
  // botão × na tag da capa: tira a tag do contato (pedido do Murilo em 09/12/2026)
  const tirarTag = async (d, t) => {
    if (!d.contact_id) return
    const { data: c, error: e1 } = await supabase.from('contacts').select('tags').eq('id', d.contact_id).single()
    if (e1) return toast(e1.message, 'err')
    const novas = (Array.isArray(c?.tags) ? c.tags : []).filter((x) => String(x || '').trim() !== t)
    const { error } = await supabase.from('contacts').update({ tags: novas }).eq('id', d.contact_id)
    if (error) return toast(error.message, 'err')
    setDeals((ds) => ds.map((x) => (x.contact_id === d.contact_id ? { ...x, contact: { ...(x.contact || {}), tags: novas } } : x)))
    toast(`Tag "${t}" removida`)
  }
  const openDeal = (d) => {
    if (d._externo) { const { _externo, _stage_real, _funil, ...real } = d; setModal({ deal: { ...real, stage_id: _stage_real } }); return }
    setModal({ deal: d })
    if (isUnread(d)) {
      const seen = new Date().toISOString()
      setDeals((all) => all.map((x) => (x.id === d.id ? { ...x, seen_at: seen } : x)))
      supabase.from('deals').update({ seen_at: seen }).eq('id', d.id).then(() => window.dispatchEvent(new Event('crm:unread')))
    }
  }

  const pipeStages = stages.filter((s) => s.pipeline_id === pipelineId)
  const pipe = pipelines.find((p) => p.id === pipelineId)
  const hasCadence = pipeStages.some((s) => s.role)
  useEffect(() => { if (hasCadence) sentLast24h().then(setSent24) }, [hasCadence, deals])
  const bulkMove = async () => {
    const inboxCount = deals.filter((d) => d.stage_id === pipeStages.find((s) => s.role === 'inbox')?.id).length
    // Cada lead recebe 1 modelo por dia em todos os Dias da sequência; por isso a cota diária de NOVOS
    // é o limite da Meta dividido pelo número de Dias (250 ÷ 5 = 50), menos quem já entrou no Dia 1 nas últimas 24h.
    const limit = pipe?.daily_limit ?? 250
    const dayStages = pipeStages.filter((s) => s.role === 'day')
    const perDay = Math.floor(limit / Math.max(1, dayStages.length))
    const day1 = dayStages.slice().sort((a, b) => a.position - b.position)[0]
    const enteredToday = deals.filter((d) => d.stage_id === day1?.id && Date.now() - new Date(d.stage_entered_at).getTime() < 86_400_000).length
    const suggested = Math.max(0, Math.min(inboxCount, perDay - enteredToday))
    const v = window.prompt(`Quantos leads mover de "Recebidos" para o Dia 1? (mais antigos primeiro)\n\nCota segura de novos por dia: ${perDay} (limite da Meta ${limit} ÷ ${dayStages.length} dias da sequência).\nJá entraram no Dia 1 nas últimas 24h: ${enteredToday} · Disponíveis em Recebidos: ${inboxCount}`, String(suggested))
    if (v === null) return
    const n = Number(v); if (!n || n < 1) return
    try { const moved = await moveInboxToDay1(pipelineId, n); toast(`${moved} lead(s) movido(s) para o Dia 1`); load() } catch (e) { toast(e.message, 'err') }
  }
  const filtered = useMemo(() => deals.filter((d) =>
    (!onlyMine || d.owner_id === profile.id) &&
    (!q.trim() || bateBusca(d, q))
  ), [deals, q, onlyMine, profile.id])

  const moveTo = async (dealId, stageId) => {
    const d = deals.find((x) => x.id === dealId)
    if (!d || d._externo || d.stage_id === stageId) return
    setDeals((ds) => ds.map((x) => (x.id === dealId ? { ...x, stage_id: stageId } : x)))
    const { error } = await supabase.from('deals').update({ stage_id: stageId }).eq('id', dealId)
    if (error) { toast(error.message, 'err'); load() } else load()
  }

  const userName = (id) => users.find((u) => u.id === id)?.full_name || ''
  // some sozinho quando a tarefa é concluída ou 1h depois do horário do encontro
  const encontroAindaVale = (d) => !d.meeting_date || !d.meeting_time || new Date(`${d.meeting_date}T${String(d.meeting_time).slice(0, 5)}:00-03:00`).getTime() > Date.now() - 3_600_000
  // reunião acontecendo agora (do horário marcado até 2h depois) ou começando nos próximos 30 min
  const DURACAO = 2 * 3_600_000
  const reuniao = (d) => {
    if (d.status !== 'open' || !d.meeting_date || !d.meeting_time) return null
    const ini = new Date(`${d.meeting_date}T${String(d.meeting_time).slice(0, 5)}:00-03:00`).getTime()
    const agora = Date.now()
    const hm = (t) => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).replace(':', 'h')
    if (agora >= ini && agora < ini + DURACAO) return { agora: true, ini: hm(ini), fim: hm(ini + DURACAO) }
    if (agora >= ini - 30 * 60_000 && agora < ini) return { agora: false, ini: hm(ini), falta: Math.ceil((ini - agora) / 60_000) }
    return null
  }
  const emReuniao = deals.filter((d) => reuniao(d)?.agora)
  // relatório da consultoria já pronto (feito sozinho a partir das Anotações do Gemini) e ainda não enviado ao lead
  const relatorioPend = (d) => !!d.relatorio_pronto_em && !d.relatorio_enviado_em
  const relatoriosProntos = deals.filter(relatorioPend)
  const lembretePend = (d) => encontroAindaVale(d) && pendLembretes.some((a) => a.deal_id === d.id)
  // celular: uma coluna por vez, escolhida nos botões de cima (lembra a última escolhida)
  const mobile = useMobile()
  const [colMob, setColMob] = useState(() => { try { return localStorage.getItem('funilColuna') || '' } catch { return '' } })
  const escolherCol = (id) => { setColMob(id); try { localStorage.setItem('funilColuna', id) } catch { /* sem armazenamento */ } }
  const colAtiva = pipeStages.find((s) => s.id === colMob) || pipeStages.find((s) => filtered.some((d) => d.stage_id === s.id)) || pipeStages[0]
  const paraHoje = manual ? devidos(deals.filter((d) => !onlyMine || d.owner_id === profile.id), pipeStages) : []

  return (
    <>
      <div className="page-head">
        <div className="row wrap" style={mobile ? { width: '100%' } : undefined}>
          {!mobile && <h1>{label('pipeline')}</h1>}
          {pipelines.length > 1 && (
            <select className="select" style={{ width: mobile ? '100%' : 'auto' }} value={pipelineId || ''} onChange={(e) => setPipelineId(e.target.value)}>
              {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
        </div>
        <div className="row wrap" style={mobile ? { width: '100%' } : undefined}>
          <input className="input" placeholder="Buscar…" value={q} onChange={(e) => setQ(e.target.value)} style={mobile ? { flex: '1 1 150px', width: 'auto' } : { width: 200 }} />
          <label className="check small"><input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} /> Só meus</label>
          {DEMO && pipeStages.some((s) => s.role) && <button className="btn" title="Simula uma mensagem no direct do Instagram contendo um celular" onClick={async () => { const r = await simulateInstagramDM(); toast(`DM recebida: ${r.name} entrou em Recebidos`); load() }}>📷 Simular DM do Instagram</button>}
          {DEMO && pipeStages.some((s) => s.role) && <button className="btn" title="Simula a passagem de 1 dia e roda o motor da cadência" onClick={async () => { const r = await runCadenceNow(); toast(`+1 dia: ${r.cadence.advanced} avançou, ${r.cadence.archived} perdido cadência, ${r.cadence.reactivated} reativado`); load() }}>⏩ Simular +1 dia</button>}
          {manual && hasCadence && <button className={'btn' + (mobile ? ' primary' : '')} style={mobile ? { flex: 1, justifyContent: 'center' } : undefined} onClick={() => setHojeAberto(true)} title="Quem precisa receber a mensagem da sequência hoje, pelo seu WhatsApp">📲 Para contatar hoje <b>{paraHoje.length}</b></button>}
          {PIPES_COBRANCA.includes(pipelineId) && <button className={'btn' + (mobile ? ' primary' : '')} style={mobile ? { flex: 1, justifyContent: 'center' } : undefined} onClick={() => setCobrarAberto(true)} title="Qual mensagem de cobrança mandar hoje para cada aluno">💰 {pipelineId === PIPES_COBRANCA[0] ? 'Cobrar hoje' : 'Lembrar hoje'} <b>{deals.filter((d) => proximaCobranca(d, pipeStages)).length}</b></button>}
          <button className={'btn' + (mobile ? '' : ' primary')} onClick={() => setModal({ deal: null, defaults: { pipeline_id: pipelineId } })} title="Novo negócio">{mobile ? '+' : '+ Negócio'}</button>
        </div>
      </div>

      {q.trim() ? (
        <div className="busca-resultados" role="status">
          <div className="busca-tit">🔎 {filtered.length === 0 ? `Nenhum card encontrado para "${q.trim()}"` : `${filtered.length} ${filtered.length === 1 ? 'card encontrado' : 'cards encontrados'} para "${q.trim()}"`}
            <button type="button" className="btn ghost sm" onClick={() => setQ('')}>Limpar busca</button></div>
          <div className="busca-lista">
            {filtered.slice(0, 30).map((d) => {
              const st = pipeStages.find((x) => x.id === d.stage_id)
              return (
                <button key={d.id} type="button" className="busca-item" onClick={() => openDeal(d)} style={{ '--stage-color': st?.color }}>
                  <b>{d.contact?.name || d.title}</b>
                  <span className="busca-col">{st?.name || '—'}</span>
                  <span className="small muted">{[d.contact?.phone, d.seller?.name].filter(Boolean).join(' · ')}</span>
                </button>
              )
            })}
          </div>
        </div>
      ) : (<>
      {/* indicadores (placar, metas, ranking e objeções) foram para o Painel em 14/11/2026: no funil ficam só os cards */}
      </>)}

      {emReuniao.length > 0 && (
        <div className="alert-reuniao" role="status">
          <b>🎥 Em reunião agora:</b>
          {emReuniao.map((d) => (
            <button key={d.id} type="button" className="btn sm" onClick={() => openDeal(d)}>
              {d.contact?.name || d.title}{d.seller?.name ? ` · com ${d.seller.name}` : ''} · até {reuniao(d).fim}
            </button>
          ))}
        </div>
      )}
      {relatoriosProntos.length > 0 && (
        <div className="alert-relatorio" role="status">
          <b>📝 Relatório da consultoria pronto para enviar:</b>
          {relatoriosProntos.map((d) => (
            <button key={d.id} type="button" className="btn sm" onClick={() => openDeal(d)}>
              {d.contact?.name || d.title}{d.seller?.name ? ` · ${d.seller.name}` : ''}
            </button>
          ))}
        </div>
      )}
      {mobile && pipeStages.length > 0 && (
        <div className="col-chips-wrap">
        <button type="button" className="col-chips-seta" aria-label="Colunas anteriores" onClick={() => chipsRef.current?.scrollBy({ left: -240, behavior: 'smooth' })}>‹</button>
        <div className="col-chips" role="tablist" aria-label="Colunas do funil" ref={chipsRef}
          onWheel={(e) => { const el = e.currentTarget; if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) el.scrollLeft += e.deltaY }}>
          {pipeStages.map((s) => {
            const n = filtered.filter((d) => d.stage_id === s.id).length
            const novas = filtered.filter((d) => d.stage_id === s.id && isUnread(d)).length
            return (
              <button key={s.id} type="button" role="tab" aria-selected={colAtiva?.id === s.id} className={'col-chip' + (colAtiva?.id === s.id ? ' on' : '')} style={{ '--stage-color': s.color }} onClick={() => escolherCol(s.id)}>
                {filtered.some((d) => d.stage_id === s.id && reuniao(d)?.agora) && '🎥 '}{s.name}<span className="n">{n}</span>{novas > 0 && <span className="unread-pill">{novas}</span>}
              </button>
            )
          })}
        </div>
        <button type="button" className="col-chips-seta" aria-label="Próximas colunas" onClick={() => chipsRef.current?.scrollBy({ left: 240, behavior: 'smooth' })}>›</button>
        </div>
      )}
      {pipeStages.length === 0 ? <Empty title="Nenhuma etapa" text="Configure as etapas deste funil em Configurações → Funis." /> : (
        <div className={'kanban' + (mobile ? ' one' : '')} ref={boardRef}>
          {(mobile ? pipeStages.filter((s) => s.id === colAtiva?.id) : q.trim() ? pipeStages.filter((s) => filtered.some((d) => d.stage_id === s.id)) : pipeStages).map((s) => {
            // Ordem: respostas não lidas primeiro. Nas etapas de fechamento (Ganho/Perdido, ex.: "Fechou mentoria"),
            // depois vem quem fechou por último (closed_at); nas demais, quem respondeu por último no topo.
            const fechamento = s.kind === 'won' || s.kind === 'lost'
            const ts = (v) => (v ? Date.parse(v) : 0)
            // Recebidos (entrada): sempre quem chegou por último no topo (pedido do Murilo em 30/11/2026).
            // "Chegou" = quando o card entrou nesta coluna (o mesmo dos "dias nesta coluna"); lead antigo que voltou conta como novo.
            const items = filtered.filter((d) => d.stage_id === s.id).sort(s.role === 'inbox' || s.role === 'responsive'
              ? (a, b) => ts(b.stage_entered_at || b.created_at) - ts(a.stage_entered_at || a.created_at) || ts(b.created_at) - ts(a.created_at)
              : (a, b) => (Number(isUnread(b)) - Number(isUnread(a)))
                || (fechamento ? ts(b.closed_at) - ts(a.closed_at) : ts(b.last_inbound_at) - ts(a.last_inbound_at)))
            const unreadN = items.filter(isUnread).length
            const sum = items.reduce((a, d) => a + Number(d.value), 0)
            return (
              <div key={s.id} className={'col' + (over === s.id ? ' over' : '')}
                onDragOver={(e) => { e.preventDefault(); if (over !== s.id) setOver(s.id) }}
                onDragLeave={() => setOver(null)}
                onDrop={(e) => { e.preventDefault(); setOver(null); moveTo(dragId, s.id); setDragId(null) }}>
                <div className="col-head" style={{ '--stage-color': s.color }}>
                  <div className="name"><span>{s.name}{unreadN > 0 && <span className="unread-pill" title="respostas não lidas">{unreadN} {unreadN === 1 ? 'nova' : 'novas'}</span>}</span><span className="muted">{items.length}</span></div>
                  <div className="small muted">{fmtMoney(sum, settings.currency)} · {s.probability}%{s.role === 'day' && s.advance_after_days ? ` · ${s.advance_after_days}d` : ''}</div>
                  {s.role && <div className="role-chip">{{ inbox: 'entrada automática · mover manualmente', day: s.auto_send ? 'envio automático' : 'mensagem manual', responsive: manual ? 'respondeu · fica aqui até você mover' : 'respondeu · volta à sequência após 24h parado', archived: pipe?.reactivate_enabled ? `volta ao Dia 1 em ${pipe.archive_months ?? 4} meses` : 'arquivado · sem reativação', reactivate: 'chamar de novo' }[s.role]}</div>}
                  {s.role === 'inbox' && items.length > 0 && <button className="btn sm" style={{ marginTop: 4, justifyContent: 'center' }} onClick={bulkMove}>Mover em lote para o Dia 1 →</button>}
                  {!manual && s.role === 'day' && s.id === pipeStages.find((x) => x.role === 'day')?.id && sent24 !== null && (
                    <div className="small" style={{ marginTop: 2, color: sent24 >= (pipe?.daily_limit ?? 250) ? 'var(--danger)' : 'var(--muted)' }} title="Conversas iniciadas pela empresa (templates) nas últimas 24h × limite da Meta">últimas 24h: <b>{sent24}</b> / {pipe?.daily_limit ?? 250} envios</div>
                  )}
                </div>
                <div className="col-body">
                  {items.map((d) => {
                    const overdue = d.status === 'open' && d.expected_close && new Date(d.expected_close) < new Date(new Date().toDateString())
                    return (
                      <div key={d.id} className={'deal' + (dragId === d.id ? ' dragging' : '') + (overdue ? ' overdue' : '') + (isUnread(d) ? ' unread' : '') + (reuniao(d)?.agora ? ' em-reuniao' : '')} draggable={!d._externo}
                        onDragStart={() => { if (!d._externo) setDragId(d.id) }} onDragEnd={() => { setDragId(null); setOver(null) }}
                        onClick={() => openDeal(d)}>
                        {isUnread(d) && <span className="unread-dot" title="Nova mensagem do lead" aria-label="Nova mensagem" />}
                        {reuniao(d) && (reuniao(d).agora
                          ? <div className="tag-reuniao" title="Reunião acontecendo agora (destaque por 2 horas a partir do horário marcado)">🎥 EM REUNIÃO até {reuniao(d).fim}{d.seller?.name ? ` · ${d.seller.name}` : ''}</div>
                          : <div className="tag-reuniao breve">🕒 Reunião em {reuniao(d).falta} min ({reuniao(d).ini}){d.seller?.name ? ` · ${d.seller.name}` : ''}</div>)}
                        {d._externo && <div className="tag-capa outro-funil" title="Card de outro funil: aparece aqui só no dia da reunião">{/esis/i.test(d._funil) ? 'Demonstração eSIS' : d._funil}</div>}
                        <div className="title">{d.title}</div>
                        {tagsDestaque(d).length > 0 && <div className="tags-capa">{tagsDestaque(d).map((t) => <span key={t} className={'tag-capa ' + tagCor(t)}>{t}<button type="button" className="tag-capa-x" title={`Tirar a tag "${t}"`} aria-label={`Tirar a tag ${t}`}
                          onClick={(e) => { e.stopPropagation(); tirarTag(d, t) }} onMouseDown={(e) => e.stopPropagation()} draggable={false}>×</button></span>)}</div>}
                        {d.contrato_status === 'assinado' && <div className="tag-contrato ok" title="Contrato assinado pelo Murilo e pelo lead">✅ Contrato assinado</div>}
                        {d.contrato_status === 'enviado' && (leadAssinouEm(d, settings)
                          ? <div className="tag-contrato lead" title="O lead já assinou na Autentique; falta a assinatura do Murilo">✍️ Lead assinou · falta o Murilo</div>
                          : <div className="tag-contrato" title="Contrato enviado para assinatura (Autentique)">📨 Contrato enviado</div>)}
                        {d.contrato_status === 'recusado' && <div className="tag-contrato no" title="O contrato foi recusado na Autentique">⛔ Contrato recusado</div>}
                        {d.custom?.material_aberto_em && <div className="tag-material" title={`Abriu o material do eSIS${d.custom.material_aberturas > 1 ? ` (${d.custom.material_aberturas} vezes)` : ''}`}>Abriu o material{d.custom.material_aberturas > 1 ? ` · ${d.custom.material_aberturas}x` : ''}</div>}
                        {relatorioPend(d) && <div className="tag-relatorio" title="O relatório da consultoria já está pronto: abra o card e envie ao lead">📝 Relatório pronto para enviar</div>}
                        {lembretePend(d) && <div className="tag-lembrete" title="O lembrete do encontro não saiu sozinho: envie à mão (texto pronto em Atividades, dentro do card)">⚠ lembrete não enviado</div>}
                        <div className="small muted">{d.contact?.name || '—'}</div>
                        <div className="between" style={{ marginTop: 6 }}>
                          <span className="val">{fmtMoney(d.value, settings.currency)}</span>
                          <span className="row small muted">{s.role ? <span title="dias nesta coluna">{daysIn(d.stage_entered_at)}d</span> : d.expected_close && <span>{fmtDate(d.expected_close)}</span>}<Avatar sm name={userName(d.owner_id)} src={users.find((u) => u.id === d.owner_id)?.avatar_url} /></span>
                        </div>
                      </div>
                    )
                  })}
                  <button className="btn ghost sm" style={{ justifyContent: 'center', color: 'var(--muted)' }} onClick={() => setModal({ deal: null, defaults: { pipeline_id: pipelineId, stage_id: s.id } })}>+ adicionar</button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {cobrarAberto && <CobrarHoje deals={deals.filter((d) => d.pipeline_id === pipelineId)} onRefresh={load} onClose={() => { setCobrarAberto(false); load(); window.dispatchEvent(new Event('crm:envios')) }} onOpen={(d) => { setCobrarAberto(false); openDeal(d) }} />}
      {hojeAberto && <ContatarHoje deals={deals.filter((d) => d.pipeline_id === pipelineId)} onClose={() => { setHojeAberto(false); load(); window.dispatchEvent(new Event('crm:envios')) }} onChanged={() => {}} onOpen={(d) => { setHojeAberto(false); openDeal(d) }} />}

      {modal && <DealModal deal={modal.deal} defaults={modal.defaults} onClose={async () => { const id = modal.deal?.id; setModal(null); if (id) { await supabase.from('deals').update({ seen_at: new Date().toISOString() }).eq('id', id); window.dispatchEvent(new Event('crm:unread')) } load() }} onSaved={load}
        onMarkUnread={async () => {
          const id = modal.deal?.id
          setModal(null)
          const { error } = await supabase.from('deals').update({ seen_at: null }).eq('id', id)
          if (error) toast(error.message, 'err'); else toast('Marcado como não lido')
          window.dispatchEvent(new Event('crm:unread')); load()
        }} />}
    </>
  )
}

import ContratoModal from './ContratoModal'
import AbrirEm from './AbrirEm'
import Secao from './Secao'
import { useMobile } from '../lib/useMobile'
import { useCallback, useEffect, useRef, useState } from 'react'
import { supabase, invokeFn } from '../lib/supabase'
import { useApp } from '../lib/store'
import { inWindow, sendWhatsApp, getMedia, MEDIA_TYPES, QUICK_STAGES, SITUATIONAL_STAGES, quickStageLabel, splitParts, pendingFields, fillMeeting, meetingDateLabel, meetingTimeLabel } from '../lib/wa'
import { fmtDateTime } from '../lib/utils'
import { Field } from './ui'
import { callCalendar, fillSlots, slotLabel } from '../lib/calendar'
import { leadAssinouEm } from '../lib/contrato'
// rótulo do botão do contrato: diferencia contrato novo de renovação e upgrade (Murilo, 17/12/2026)
const tipoContrato = (deal) => {
  const t = deal?.contrato?.tipo_contrato || (/renova/i.test(deal?.title || '') ? 'renovacao' : /upgrade/i.test(deal?.title || '') ? 'upgrade' : 'novo')
  return t === 'renovacao' ? 'Contrato de renovação' : t === 'upgrade' ? 'Contrato de upgrade' : 'Contrato'
}
const PIPE_ESIS = 'a465af9b-4756-47d0-9de5-8990ebe32f50' // funil eSIS (27/11/2026)
import { isManual, waLink, abrirWhatsApp, stageText, messageStage, podeReceber, marcarEnviado, desfazerEnviado, marcarRespondeu, fillRemetente, comNome, firstName as primeiroNome } from '../lib/manual'

/** Conversa de WhatsApp de um contato (com envio). deal opcional para vincular e calcular a janela de 24h. */
const TODOS = '__todos'

export default function WhatsAppPanel({ contactId, deal, onSent, onStageChanged, header, topo, stageId, onAbrirSessao }) {
  const { toast, settings, waNumbers, sellers, stages, profile } = useApp()
  const manual = isManual(settings)
  const via = waNumbers.find((n) => n.id === deal?.wa_number_id) || waNumbers.find((n) => n.is_default) || waNumbers[0]
  const [msgs, setMsgs] = useState([])
  const [text, setText] = useState('')
  const [mode, setMode] = useState('text')
  const [tpl, setTpl] = useState({ name: '', params: '' })
  const [busy, setBusy] = useState(false)
  const [quick, setQuick] = useState([])
  const [showQuick, setShowQuick] = useState(false)
  const [question, setQuestion] = useState({ body: '', options: [] })
  // Sequência: várias mensagens de uma mensagem pronta, enviadas em ordem. As opções vão na última.
  const [seq, setSeq] = useState({ parts: [], options: [] })
  const [stage, setStage] = useState('')
  const [progress, setProgress] = useState('')
  // envio manual de mensagem em partes: cada parte vai como uma mensagem separada no WhatsApp (índices já abertos)
  const [partesAbertas, setPartesAbertas] = useState([])
  // no celular, a conversa antiga fica escondida (a caixa de mensagem vem logo depois do aviso do dia)
  const mobile = useMobile()
  const [verHistorico, setVerHistorico] = useState(false)
  // Quais mensagens prontas já foram para este contato (✓) e qual foi escolhida agora.
  const [sends, setSends] = useState([])
  const [pickedId, setPickedId] = useState(null)
  const [secMsg, setSecMsg] = useState(0) // incrementa para abrir a seção "Escrever outra mensagem"
  const loadSends = useCallback(() => supabase.from('quick_reply_sends').select('*').eq('contact_id', contactId).then(({ data }) => setSends(data || [])), [contactId])
  useEffect(() => { loadSends() }, [loadSends])
  // Encontro confirmado (dia, hora e link): preenche [DATA], [HORA], [HOJE OU AMANHÃ] e [LINK] sozinho.
  const [meeting, setMeeting] = useState({ date: '', time: '', link: '' })
  const curStageRef = useRef(deal?.stage_id)
  useEffect(() => {
    setMeeting({ date: deal?.meeting_date || '', time: (deal?.meeting_time || '').slice(0, 5), link: deal?.meeting_link || '' })
  }, [deal?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  // Agenda Google: horários livres da vendedora → [DIA 1]/[HORA 1] e [DIA 2]/[HORA 2]; reserva com Meet.
  const [sellerId, setSellerId] = useState('')
  const [found, setFound] = useState(null)
  const [offered, setOffered] = useState([])
  const [booked, setBooked] = useState(null)
  const [calBusy, setCalBusy] = useState('')
  const activeSellers = (sellers || []).filter((s) => s.active)
  useEffect(() => {
    setOffered(Array.isArray(deal?.offered_slots) ? deal.offered_slots : [])
    setBooked(deal?.calendar_event_id ? { eventId: deal.calendar_event_id, sellerId: deal.seller_id } : null)
    setSellerId((sellers || []).filter((x) => x.active).length > 1 ? TODOS : (deal?.seller_id || ''))
    setFound(null)
  }, [deal?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  // padrão: buscar em todas as agendas (dá para oferecer um horário do Diego e outro da Carmem/Adriana)
  useEffect(() => { if (!sellerId && activeSellers.length) setSellerId(activeSellers.length > 1 ? TODOS : activeSellers[0].id) }, [activeSellers.length]) // eslint-disable-line react-hooks/exhaustive-deps
  const sellerName = (id) => activeSellers.find((s) => s.id === id)?.name || (sellers || []).find((s) => s.id === id)?.name || ''
  const aplicarNaMensagem = (fn) => {
    setText((t) => fn(t))
    setQuestion((q) => ({ ...q, body: fn(q.body) }))
    setSeq((sq) => ({ ...sq, parts: sq.parts.map(fn) }))
  }
  const oferecer = async (lista) => {
    const ord = [...lista].sort((a, b) => (a.start < b.start ? -1 : 1)).slice(0, 2)
    setOffered(ord)
    aplicarNaMensagem((t) => fillSlots(t, ord))
    if (deal?.id) { try { await callCalendar('offer', { deal_id: deal.id, slots: ord }) } catch (e) { toast(e.message, 'err') } }
  }
  const buscarHorarios = async () => {
    if (!sellerId) return toast('Escolha a vendedora', 'err')
    setCalBusy('buscar')
    try {
      // funil eSIS: a demonstração do sistema é sempre com o Diego (blocos "Demonstração eSIS" da agenda dele)
      const diego = activeSellers.find((s) => /^diego/i.test(s.name))
      const ids = deal?.pipeline_id === PIPE_ESIS && diego ? [diego.id] : sellerId === TODOS ? activeSellers.map((s) => s.id) : [sellerId]
      const res = await Promise.all(ids.map((id) => callCalendar('slots', { seller_id: id, deal_id: deal?.id }).catch((e) => { toast(`${sellerName(id)}: ${e.message}`, 'err'); return { slots: [] } })))
      // na busca em todas as agendas: até 5 horários de cada consultor
      const slots = res.flatMap((r) => (ids.length > 1 ? (r.slots || []).slice(0, 5) : (r.slots || []))).sort((a, b) => (a.start < b.start ? -1 : 1))
      setFound(slots)
      if (!slots.length) toast(`Nenhum horário livre nos próximos 30 dias${ids.length > 1 ? '' : ` da agenda de ${sellerName(ids[0])}`}.`, 'err')
      else {
        // por padrão: o primeiro horário livre + o primeiro de OUTRO dia (a mensagem oferece dois dias diferentes);
        // buscando em todas as agendas, o segundo vem de outro consultor
        const [a, ...resto] = slots
        const b = (ids.length > 1 && (resto.find((x) => x.seller_id !== a.seller_id && x.date !== a.date) || resto.find((x) => x.seller_id !== a.seller_id)))
          || resto.find((x) => x.date !== a.date) || resto[0]
        await oferecer(b ? [a, b] : [a])
      }
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  const alternarOferta = (s) => {
    const tem = offered.some((o) => o.event_id === s.event_id)
    const nova = tem ? offered.filter((o) => o.event_id !== s.event_id) : [...offered, s].slice(-2)
    oferecer(nova)
  }
  // "hoje", "amanhã" ou "daqui a N dias": evita reservar a terça da semana que vem achando que é amanhã
  const quandoRel = (date) => {
    const hoje = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' })); hoje.setHours(0, 0, 0, 0)
    const [y, m, d] = String(date || '').split('-').map(Number)
    const n = Math.round((new Date(y, m - 1, d) - hoje) / 86_400_000)
    return n === 0 ? 'HOJE' : n === 1 ? 'AMANHÃ' : n > 1 ? `daqui a ${n} dias` : ''
  }
  const reservar = async (s) => {
    if (!deal?.id) return
    const quem = deal.contact?.name || deal.title || 'o lead'
    if (!window.confirm(`Reservar ${quem} para ${slotLabel(s)} (${quandoRel(s.date)}) na agenda de ${sellerName(s.seller_id) || 'consultora'}?`)) return
    setCalBusy(s.event_id)
    try {
      const r = await callCalendar('book', { deal_id: deal.id, seller_id: s.seller_id, event_id: s.event_id })
      setBooked({ eventId: s.event_id, sellerId: s.seller_id })
      await saveMeeting({ date: r.date, time: r.time, link: r.link || '' })
      toast(`Reservado na agenda de ${r.seller}${r.link ? ' · Google Meet criado' : ''}${r.gravacao?.ok ? ' · gravação automática ligada 🎥' : ''}`)
      if (r.link && r.gravacao && !r.gravacao.ok) toast(`A gravação automática não foi ligada: ${r.gravacao.error}`, 'err')
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  const ligarGravacao = async () => {
    setCalBusy('grav')
    try {
      const r = await callCalendar('gravacao', { deal_id: deal.id })
      if (r?.gravacao?.ok) toast(`Gravação e transcrição automáticas ligadas 🎥${r.gravacao.anotacoes ? ' (com anotações do Gemini)' : ''}`)
      else toast(`Não deu para ligar a gravação: ${r?.gravacao?.error || r?.error || 'erro'}`, 'err')
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  // Consultoria interrompida (o lead precisou sair): continuação com a MESMA consultora e o MESMO link do Meet
  const [contOpen, setContOpen] = useState(false)
  const [contSlots, setContSlots] = useState(null)
  const [contData, setContData] = useState({ date: '', time: '' })
  const buscarContinuacao = async () => {
    if (!deal?.seller_id) return toast('Este card não tem consultora na agenda', 'err')
    setCalBusy('cont-buscar')
    try { const r = await callCalendar('slots', { seller_id: deal.seller_id }); setContSlots(r.slots || []); if (!(r.slots || []).length) toast(`Nenhum horário livre de ${sellerName(deal.seller_id)} nos próximos 30 dias. Escolha o dia e a hora à mão.`, 'err') }
    catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  const marcarContinuacao = async (slot) => {
    if (!deal?.id) return
    const quem = deal.contact?.name || deal.title || 'o lead'
    const quando = slot ? `${slotLabel(slot)} (${quandoRel(slot.date)})` : `${contData.date.split('-').reverse().join('/')} às ${contData.time}`
    if (!slot && (!contData.date || !contData.time)) return toast('Escolha o dia e a hora da continuação', 'err')
    if (!window.confirm(`Marcar a continuação da consultoria de ${quem} para ${quando}, com ${sellerName(deal.seller_id) || 'a mesma consultora'} e o mesmo link do Meet?`)) return
    setCalBusy(slot ? slot.event_id : 'cont-manual')
    try {
      const r = await callCalendar('continuar', slot ? { deal_id: deal.id, event_id: slot.event_id } : { deal_id: deal.id, date: contData.date, time: contData.time })
      setBooked({ eventId: 'continuacao', sellerId: deal.seller_id })
      await saveMeeting({ date: r.date, time: r.time, link: r.link || '' })
      setContOpen(false); setContSlots(null); setContData({ date: '', time: '' })
      toast(`Continuação marcada na agenda de ${r.seller}${r.mesmo_link ? ' · mesmo link do Meet' : ''}${r.gravacao?.ok ? ' · gravação ligada 🎥' : ''}`)
      if (!r.mesmo_link) toast('Atenção: o Google criou um link novo do Meet. Confira o link antes de enviar ao lead.', 'err')
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  const desfazerReserva = async () => {
    if (!deal?.id || !window.confirm('Desfazer a reserva? O horário volta a ficar disponível na agenda da vendedora.')) return
    setCalBusy('release')
    try {
      await callCalendar('release', { deal_id: deal.id })
      setBooked(null)
      await saveMeeting({ date: '', time: '', link: '' })
      toast('Reserva desfeita')
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  // Trocar de vendedora mantendo o horário (também acha encontros marcados direto na agenda do Google)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveFrom, setMoveFrom] = useState('')
  const [moveTo, setMoveTo] = useState('')
  const abrirTroca = () => {
    const de = booked?.sellerId || deal?.seller_id || sellerId || activeSellers[0]?.id || ''
    setMoveFrom(de)
    setMoveTo(activeSellers.find((s) => s.id !== de)?.id || '')
    setMoveOpen((v) => !v)
  }
  const trocarVendedora = async () => {
    if (!deal?.id || !moveFrom || !moveTo || moveFrom === moveTo) return toast('Escolha duas vendedoras diferentes', 'err')
    setCalBusy('transfer')
    try {
      const prev = await callCalendar('transfer', { deal_id: deal.id, from_seller_id: moveFrom, to_seller_id: moveTo, dry_run: true })
      if (!window.confirm(`Mover "${prev.event.summary}" (${prev.event.date.split('-').reverse().join('/')} às ${prev.event.time}) da agenda de ${prev.from} para a de ${prev.to}, no mesmo horário?\n\nO horário na agenda de ${prev.from} volta a ficar disponível e um novo link do Meet é criado.`)) return
      const r = await callCalendar('transfer', { deal_id: deal.id, from_seller_id: moveFrom, to_seller_id: moveTo })
      setBooked({ eventId: 'moved', sellerId: moveTo })
      setSellerId(moveTo)
      setMoveOpen(false)
      await saveMeeting({ date: r.date, time: r.time, link: r.link || '' })
      toast(`Encontro passado para a agenda de ${r.to}${r.link ? ' · novo link do Meet criado' : ''}${r.gravacao?.ok ? ' · gravação automática ligada 🎥' : ''}`)
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  const [curStageId, setCurStageId] = useState(deal?.stage_id)
  useEffect(() => { setCurStageId(deal?.stage_id); curStageRef.current = deal?.stage_id }, [deal?.id, deal?.stage_id])
  // etapa trocada no cabeçalho do card (fora deste painel)
  useEffect(() => { if (stageId) { setCurStageId(stageId); curStageRef.current = stageId } }, [stageId])
  const remarcarStage = stages.find((s) => s.pipeline_id === deal?.pipeline_id && /remarc/i.test(s.name))
  const naReuniao = /reuni/i.test(stages.find((s) => s.id === curStageId)?.name || '')
  const podeCancelar = !!deal?.id && !!remarcarStage && curStageId !== remarcarStage.id && (naReuniao || !!booked || !!meeting.date)
  const leadCancelou = async () => {
    if (!window.confirm('O lead cancelou? O card vai para "Remarcar", o horário é liberado na agenda da vendedora e a pergunta de remarcação fica pronta para enviar.')) return
    setCalBusy('cancel')
    try {
      if (booked) await callCalendar('release', { deal_id: deal.id })
      const { error } = await supabase.from('deals').update({ stage_id: remarcarStage.id, meeting_date: null, meeting_time: null, meeting_link: null, calendar_event_id: null, offered_slots: [] }).eq('id', deal.id)
      if (error) throw error
      setBooked(null); setOffered([]); setFound(null)
      setMeeting({ date: '', time: '', link: '' })
      setCurStageId(remarcarStage.id); curStageRef.current = remarcarStage.id
      onStageChanged?.(remarcarStage.id)
      const pergunta = [...quick].filter((q) => q.stage === 'remarcacao').sort((a, b) => a.position - b.position)[0]
      if (pergunta) pick(pergunta)
      toast(win ? 'Card movido para Remarcar. A pergunta de remarcação está pronta: confira e clique em Enviar.' : 'Card movido para Remarcar. Atenção: fora da janela de 24h só é possível enviar template.')
      onSent?.()
    } catch (e) { toast(e.message, 'err') } finally { setCalBusy('') }
  }
  const [firstName, setFirstName] = useState('')
  const [contato, setContato] = useState(null)
  // no modo manual não existe janela de 24h: o envio é pelo WhatsApp da equipe
  const win = manual || inWindow(deal)
  // Modo manual: mensagem da coluna (Dia 1…5; Recebidos usa a do Dia 1) e se já foi enviada
  const [enviado, setEnviado] = useState({ stage: deal?.manual_sent_stage || null, at: deal?.manual_sent_at || null })
  useEffect(() => { setEnviado({ stage: deal?.manual_sent_stage || null, at: deal?.manual_sent_at || null }) }, [deal?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const curStage = stages.find((s) => s.id === curStageId)
  const msgStage = manual && deal ? messageStage({ ...deal, stage_id: curStageId }, stages) : null
  const jaEnviada = !!msgStage && enviado.stage === msgStage.id
  const [ehDoDia, setEhDoDia] = useState(false)
  const [parteDia, setParteDia] = useState(0) // mensagem do dia em partes: índice da próxima parte a abrir
  const usarMensagemDoDia = () => {
    if (!msgStage) return
    setMode('text'); setPickedId(null)
    setText(stageText(msgStage, contato?.name || firstName, deal, profile)); setEhDoDia(true)
  }
  // ao abrir o card na sequência, a caixa já vem com a mensagem do dia (se ainda não foi enviada)
  useEffect(() => {
    if (manual && msgStage && !jaEnviada && podeReceber(contato) && !text.trim()) usarMensagemDoDia()
  }, [msgStage?.id, contato?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const respondeu = async () => {
    try {
      const id = await marcarRespondeu({ ...deal, stage_id: curStageId }, stages)
      setCurStageId(id); curStageRef.current = id
      onStageChanged?.(id); onSent?.()
      toast('Card movido para Responsivo')
    } catch (e) { toast(e.message, 'err') }
  }
  const desfazer = async () => {
    try { await desfazerEnviado(deal.id); setEnviado({ stage: null, at: null }); onSent?.(); toast('Marcação de enviada desfeita') } catch (e) { toast(e.message, 'err') }
  }

  const load = useCallback(async () => {
    const { data } = await supabase.from('wa_messages').select('*').eq('contact_id', contactId).order('created_at')
    setMsgs(data || [])
  }, [contactId])
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t) }, [load])
  useEffect(() => {
    // funil eSIS: só as mensagens do eSIS (as "eSIS · …" de agendamento, lembretes e remarcação, mais o grupo eSIS),
    // sem qualificação, pesquisa nem nada da mentoria; nos outros funis, as do eSIS não aparecem
    const ehEsis = deal?.pipeline_id === PIPE_ESIS
    supabase.from('quick_replies').select('*').order('position').then(({ data }) => setQuick((data || []).filter((q) => {
      const doEsis = q.stage === 'esis' || String(q.title || '').startsWith('eSIS · ')
      return ehEsis ? doEsis : !doEsis
    })))
    supabase.from('contacts').select('id,name,phone,wa_id,source,optin,marketing_opt_out').eq('id', contactId).single().then(({ data }) => { setContato(data || null); setFirstName(primeiroNome(data?.name || '')) })
  }, [contactId, deal?.pipeline_id]) // eslint-disable-line react-hooks/exhaustive-deps
  // {{consultora}}: quem fez a reunião (ex.: "a Carmem", "o Diego")
  const consultoraTxt = () => {
    const n = String(sellers.find((x) => x.id === deal?.seller_id)?.name || '').split(' ')[0]
    return n ? `${/^(diego|murilo)$/i.test(n) ? 'o' : 'a'} ${n}` : 'nossa consultora'
  }
  // {{link_material}}: link próprio do lead para o PDF do eSIS (o card registra quando ele abre)
  const linkMaterial = () => `${window.location.origin}/m/${String(deal?.id || '').slice(0, 8)}`
  const fill = (t = '') => fillSlots(fillMeeting(fillRemetente(comNome(t, firstName), profile).replace(/{{link_material}}/g, linkMaterial()).replace(/{{consultora}}/g, consultoraTxt()), meeting), offered)
  const pick = (q) => {
    setShowQuick(false)
    setPickedId(q.id)
    setEhDoDia(false)
    const parts = splitParts(q.body)
    if (parts.length > 1) { setSeq({ parts: parts.map(fill), options: [...(q.options || [])] }); setPartesAbertas([]); setMode('sequence'); return }
    if (q.options?.length) { setQuestion({ body: fill(q.body), options: [...q.options] }); setMode('interactive') }
    else { setText(fill(q.body)); setMode('text') }
  }
  const saveMeeting = async (patch) => {
    const novo = { ...meeting, ...patch }
    setMeeting(novo)
    // O que já estiver escrito na caixa de mensagem também recebe o dia e a hora na mesma hora.
    setText((t) => fillMeeting(t, novo))
    setQuestion((q) => ({ ...q, body: fillMeeting(q.body, novo) }))
    setSeq((sq) => ({ ...sq, parts: sq.parts.map((x) => fillMeeting(x, novo)) }))
    if (!deal?.id) return
    const { error } = await supabase.from('deals').update({ meeting_date: novo.date || null, meeting_time: novo.time || null, meeting_link: novo.link.trim() || null }).eq('id', deal.id)
    if (error) return toast(error.message, 'err')
    // Encontro marcado (dia e hora preenchidos): o card vai sozinho para "Reunião agendada".
    // nome exato: "Reunião hoje" também tem "reuni" e fica antes no funil (a passagem para "hoje" é automática, no dia)
    const reuniao = stages.find((s) => s.pipeline_id === deal.pipeline_id && /^reuni[aã]o agendada$/i.test(s.name.trim()))
      || stages.find((s) => s.pipeline_id === deal.pipeline_id && /reuni/i.test(s.name) && !/hoje/i.test(s.name))
    const atual = stages.find((s) => s.id === curStageRef.current)
    if (novo.date && novo.time && reuniao && atual && atual.id !== reuniao.id && atual.kind === 'open') {
      const { error: e2 } = await supabase.from('deals').update({ stage_id: reuniao.id }).eq('id', deal.id)
      if (e2) return toast(e2.message, 'err')
      curStageRef.current = reuniao.id
      setCurStageId(reuniao.id)
      onStageChanged?.(reuniao.id)
      toast('Card movido para Reunião agendada')
      onSent?.()
    }
  }
  const quickVisiveis = quick.filter((q) => !stage || (stage === 'outras' ? !q.stage : q.stage === stage))
  const enviadaEm = (q) => { const f = sends.filter((x) => x.quick_reply_id === q.id).map((x) => x.sent_at).sort(); return f.length ? f[f.length - 1] : null }
  const ORDEM_ETAPA = { agendamento: 1, qualificacao: 2, confirmacao: 3 }
  const sequencia = quick.filter((q) => !SITUATIONAL_STAGES.includes(q.stage)).sort((a, b) => (ORDEM_ETAPA[a.stage] || 9) - (ORDEM_ETAPA[b.stage] || 9) || a.position - b.position)
  const proxima = sequencia.find((q) => !enviadaEm(q))
  const totalEnviadas = sequencia.filter((q) => enviadaEm(q)).length
  const [contratoAberto, setContratoAberto] = useState(false)
  // chave Pix vai para a caixa de mensagem (no fim do que já estiver escrito); a vendedora só envia
  const inserirPix = () => {
    const chave = String(settings?.pix_key || '').trim()
    if (!chave) return
    setMode('text')
    setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n\n${chave}` : chave))
  }
  // botão Pix do topo do card: copia a chave e, se der para escrever ao lead, já põe na caixa de mensagem
  const pixTopo = async () => {
    const chave = String(settings?.pix_key || '').trim()
    if (!chave) return
    try { await navigator.clipboard?.writeText(chave) } catch { /* sem área de transferência */ }
    if (win) {
      inserirPix()
      setSecMsg((n) => n + 1)
      setTimeout(() => document.querySelector('.card-guiado textarea')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80)
      toast('Chave Pix copiada e colocada na mensagem')
    } else toast('Chave Pix copiada')
  }
  // (pesquisa de satisfação pós-consultoria desativada a pedido do Murilo em 10/11/2026)
  const abrirMensagens = () => {
    // Ao abrir, a lista já vai para a etapa da próxima mensagem.
    // Card na coluna "Remarcar": abre direto nas mensagens de Remarcação.
    const naRemarcar = /remarc/i.test(stages.find((s) => s.id === deal?.stage_id)?.name || '')
    // Card no funil "Inadimplentes" (criado em 24/11/2026): abre direto nas mensagens de Cobrança.
    const naCobranca = ['1731d20c-e32a-4a67-a537-b8bc653c1e1f', '2354ef40-0887-44f4-b584-e9c1c2bd2315'].includes(deal?.pipeline_id)
    // Card no funil "eSIS" (criado em 27/11/2026): abre direto nas mensagens do eSIS.
    const naEsis = deal?.pipeline_id === PIPE_ESIS
    if (!showQuick && naEsis) setStage('esis')
    else if (!showQuick && naCobranca) setStage('cobranca')
    else if (!showQuick && naRemarcar) setStage('remarcacao')
    else if (!showQuick && proxima?.stage) setStage(proxima.stage)
    setShowQuick((v) => !v)
  }
  // Rola só a caixa da conversa (nunca a janela inteira), e só se a pessoa já estava vendo o fim:
  // assim a tela não "pula" quando chega mensagem nova enquanto ela escreve ou escolhe outra mensagem.
  const chatRef = useRef(null)
  const stickRef = useRef(true)
  const onChatScroll = () => { const c = chatRef.current; if (c) stickRef.current = c.scrollHeight - c.scrollTop - c.clientHeight < 60 }
  useEffect(() => { const c = chatRef.current; if (c && stickRef.current) c.scrollTop = c.scrollHeight }, [msgs.length])
  useEffect(() => { setMode(win ? 'text' : 'template') }, [win])

  // Modo manual: abre o WhatsApp com o texto pronto. Só marca a mensagem do dia como enviada depois que
  // a pessoa confirma ("Sim, enviei"): abrir o WhatsApp não garante que a mensagem saiu.
  const [confirmar, setConfirmar] = useState(false)
  const abrirNoWhatsApp = async (escrito) => {
    const link = waLink(contato, escrito)
    if (!link) return toast('Este contato não tem telefone cadastrado.', 'err')
    abrirWhatsApp(link)
    if (msgStage && !jaEnviada) { setConfirmar(true); return }
    await registrarEnvio()
    setText(''); setQuestion({ body: '', options: [] }); setSeq({ parts: [], options: [] }); setMode('text')
  }
  // Um clique: a mensagem pronta dos dois horários (a primeira com [DIA 1] e [DIA 2]) já preenchida vai para o WhatsApp
  const msgHorarios = quick.find((q) => q.stage !== 'remarcacao' && /\[DIA 1\]/.test(q.body) && /\[DIA 2\]/.test(q.body))
    || quick.find((q) => /\[DIA 1\]/.test(q.body) && /\[DIA 2\]/.test(q.body))
  const enviarHorarios = async () => {
    const final = splitParts(fill(msgHorarios.body)).join('\n\n')
    const faltam = pendingFields(final)
    if (faltam.length) return toast(`Faltou preencher: ${faltam.join(', ')}`, 'err')
    const link = waLink(contato, final)
    if (!link) return toast('Este contato não tem telefone cadastrado.', 'err')
    abrirWhatsApp(link)
    await supabase.from('quick_reply_sends').insert({ contact_id: contactId, quick_reply_id: msgHorarios.id, deal_id: deal?.id || null })
    loadSends()
    toast('WhatsApp aberto com os 2 horários: é só apertar Enter por lá')
  }
  const confirmarEnvio = async () => {
    try {
      await registrarEnvio()
      const id = await marcarEnviado({ ...deal, stage_id: curStageId }, stages, profile?.id)
      setEnviado({ stage: id, at: new Date().toISOString() })
      if (id !== curStageId) { setCurStageId(id); curStageRef.current = id; onStageChanged?.(id) }
      toast(`${msgStage.name}: feito. Amanhã o card passa sozinho para o próximo dia.`)
      setConfirmar(false); setEhDoDia(false)
      setText(''); setQuestion({ body: '', options: [] }); setSeq({ parts: [], options: [] }); setMode('text')
      onSent?.()
    } catch (e) { toast(e.message, 'err') }
  }

  const registrarEnvio = async () => {
    if (!pickedId) return
    const id = pickedId
    setPickedId(null)
    await supabase.from('quick_reply_sends').insert({ contact_id: contactId, quick_reply_id: id, deal_id: deal?.id || null })
    loadSends()
  }
  // Marcar/desmarcar à mão (por exemplo, quando a mensagem foi mandada pelo celular).
  const toggleSent = async (q) => {
    const feitos = sends.filter((x) => x.quick_reply_id === q.id)
    if (feitos.length) await supabase.from('quick_reply_sends').delete().eq('contact_id', contactId).eq('quick_reply_id', q.id)
    else await supabase.from('quick_reply_sends').insert({ contact_id: contactId, quick_reply_id: q.id, deal_id: deal?.id || null })
    loadSends()
  }
  // opções viram lista no texto; se forem só números (ex.: nota de 1 a 10), a pergunta já diz isso e não repete
  // opções numeradas (1️⃣ 2️⃣ …): o lead responde só com o número. Se as opções já são números (nota de 1 a 10), só explica.
  const NUM = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟']
  const opcoesTexto = (lista) => {
    const l = lista.map((o) => o.trim()).filter(Boolean)
    if (!l.length) return ''
    if (l.every((o) => /^\d+$/.test(o))) return `_Responda com um número de ${Math.min(...l.map(Number))} a ${Math.max(...l.map(Number))}._`
    return `${l.map((o, i) => `${NUM[i] || `${i + 1})`} ${o}`).join('\n')}\n\n_Responda com o número._`
  }
  // Envio manual em partes: abre o WhatsApp só com a parte i (a última leva as opções, se houver).
  // Quando todas as partes foram abertas, a mensagem pronta fica marcada como enviada.
  const abrirParte = async (i) => {
    const faltam = pendingFields(seq.parts[i])
    if (faltam.length) return toast(`Preencha antes de enviar: ${faltam.join(', ')}`, 'err')
    const ultima = seq.parts.map((t) => t.trim()).reduce((u, t, j) => (t ? j : u), -1)
    const corpo = i === ultima ? [seq.parts[i].trim(), opcoesTexto(seq.options)].filter(Boolean).join('\n\n') : seq.parts[i].trim()
    const link = waLink(contato, corpo)
    if (!link) return toast('Este contato não tem telefone cadastrado.', 'err')
    abrirWhatsApp(link)
    const abertas = partesAbertas.includes(i) ? partesAbertas : [...partesAbertas, i]
    setPartesAbertas(abertas)
    const total = seq.parts.filter((t) => t.trim()).length
    if (abertas.length >= total) {
      await registrarEnvio()
      toast('Última parte aberta. Depois de enviar no WhatsApp, a mensagem pronta fica marcada ✓')
      // volta para a lista de mensagens prontas (como acontece com as mensagens de uma parte só),
      // sem precisar fechar e abrir o card de novo
      setSeq({ parts: [], options: [] }); setPartesAbertas([]); setMode('text')
    }
  }
  const send = async (e) => {
    e.preventDefault()
    // mensagem em partes no modo manual: abre a próxima parte que ainda não foi aberta (cada uma vira um envio separado)
    if (manual && mode === 'sequence') {
      const proxima = seq.parts.findIndex((t, i) => t.trim() && !partesAbertas.includes(i))
      return proxima >= 0 ? abrirParte(proxima) : toast('Todas as partes já foram abertas no WhatsApp')
    }
    const escrito = mode === 'text' ? text : mode === 'interactive' ? question.body : mode === 'sequence' ? seq.parts.join('\n') : ''
    const faltam = pendingFields(escrito)
    if (faltam.length) return toast(`Preencha antes de enviar: ${faltam.join(', ')}`, 'err')
    if (manual) {
      const final = mode === 'interactive' ? [question.body.trim(), opcoesTexto(question.options)].filter(Boolean).join('\n\n') : text
      if (!final.trim()) return toast('Escreva a mensagem', 'err')
      return abrirNoWhatsApp(final)
    }
    setBusy(true)
    let parouEm = ''
    try {
      const base = { contact_id: contactId, deal_id: deal?.id, wa_number_id: deal?.wa_number_id || undefined }
      if (mode === 'sequence') {
        const parts = seq.parts.map((t) => t.trim()).filter(Boolean)
        const opts = seq.options.filter((o) => o.trim())
        for (let i = 0; i < parts.length; i++) {
          parouEm = `${i + 1} de ${parts.length}`
          setProgress(`${i + 1}/${parts.length}`)
          const last = i === parts.length - 1
          await sendWhatsApp(last && opts.length ? { ...base, kind: 'interactive', body: parts[i], options: opts } : { ...base, kind: 'text', body: parts[i] })
          // Uma pequena pausa para as mensagens chegarem na ordem certa no celular do lead.
          if (!last) await new Promise((r) => setTimeout(r, 1200))
        }
        await registrarEnvio()
        setSeq({ parts: [], options: [] }); setMode('text'); setProgress('')
        toast(`${parts.length} mensagens enviadas`); load(); onSent?.()
        return
      }
      await sendWhatsApp(mode === 'text' ? { ...base, kind: 'text', body: text }
        : mode === 'interactive' ? { ...base, kind: 'interactive', body: question.body, options: question.options.filter((o) => o.trim()) }
        : { ...base, kind: 'template', template_name: tpl.name, template_params: tpl.params.split(',').map((s) => s.trim()).filter(Boolean) })
      await registrarEnvio()
      setText(''); setQuestion({ body: '', options: [] }); if (mode === 'interactive') setMode('text')
      toast('Mensagem enviada'); load(); onSent?.()
    } catch (err) { toast(parouEm ? `Parou na mensagem ${parouEm}: ${err.message}` : err.message, 'err'); load() } finally { setBusy(false); setProgress('') }
  }

  // ——— card guiado: o passo principal muda conforme a coluna; o resto fica em seções fechadas ———
  const inicioReuniao = meeting.date && meeting.time ? new Date(`${meeting.date}T${String(meeting.time).slice(0, 5)}:00-03:00`).getTime() : null
  const reuniaoPassou = !!inicioReuniao && Date.now() > inicioReuniao + 20 * 60_000
  const fase = !deal?.id ? 'livre'
    : curStage?.kind === 'won' ? 'vendido'
    : (curStage?.kind === 'lost' || curStage?.role === 'archived') ? 'encerrado'
    : reuniaoPassou ? 'pos'
    : (naReuniao || (meeting.date && meeting.time)) ? 'reuniao'
    : (manual && msgStage) ? 'sequencia'
    : 'agendar'
  const consultoraReuniao = sellerName(booked?.sellerId || deal?.seller_id)
  const abrirDia = () => {
    const t = text.trim() ? text : stageText(msgStage, contato?.name || firstName, deal, profile)
    if (!text.trim()) { setText(t); setEhDoDia(true) }
    setPickedId(null)
    // mensagem do dia em partes (linha só com ---): cada toque abre a próxima parte, como um balão separado;
    // na última parte pede a confirmação do envio
    const partes = splitParts(t)
    const i = Math.min(parteDia, Math.max(partes.length - 1, 0))
    if (partes.length > 1 && i < partes.length - 1) {
      const link = waLink(contato, partes[i])
      if (!link) return toast('Este contato não tem telefone cadastrado.', 'err')
      abrirWhatsApp(link)
      setParteDia(i + 1)
      return
    }
    setParteDia(0)
    abrirNoWhatsApp(partes[i] ?? t)
  }
  const usarPronta = (q) => { pick(q); setSecMsg((n) => n + 1) }
  // com a consultoria já marcada, a mensagem de agendamento não faz mais sentido como sugestão
  const sugerida = fase === 'reuniao' ? sequencia.find((q) => !enviadaEm(q) && q.stage !== 'agendamento') : proxima
  const proximaPronta = sugerida && (
    <div className="passo-prox small">
      <span>Mensagem pronta sugerida: <b>{sugerida.title}</b></span>
      <button type="button" className="btn sm" onClick={() => usarPronta(sugerida)}>Usar esta</button>
    </div>
  )
  // depois que a consultoria começou: marcar a continuação (mesma consultora, mesmo link do Meet)
  const podeContinuar = !!deal?.id && !!booked && !!deal?.seller_id && !!inicioReuniao && Date.now() >= inicioReuniao - 5 * 60_000 && ['reuniao', 'pos'].includes(fase)
  const continuacaoUI = podeContinuar && (
    <div className="stack" style={{ gap: 6 }}>
      <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setContOpen((v) => !v)}>⏸ Precisou parar → marcar continuação</button>
      {contOpen && (
        <div className="stack small" style={{ gap: 6, padding: 8, border: '1px solid var(--border)', borderRadius: 8 }}>
          <div>Continuação com <b>{sellerName(deal.seller_id) || 'a mesma consultora'}</b>, no <b>mesmo link do Meet</b>. A 1ª parte fica salva no card com a gravação e as anotações.</div>
          <div className="row wrap" style={{ gap: 6 }}>
            <button type="button" className="btn sm" onClick={buscarContinuacao} disabled={calBusy === 'cont-buscar'}>{calBusy === 'cont-buscar' ? 'Buscando…' : `Horários livres de ${sellerName(deal.seller_id) || 'a consultora'}`}</button>
          </div>
          {contSlots && contSlots.length > 0 && (
            <div className="row wrap" style={{ gap: 6 }}>
              {contSlots.map((s) => (
                <button key={s.event_id} type="button" className="slot-chip" onClick={() => marcarContinuacao(s)} disabled={!!calBusy}>{calBusy === s.event_id ? 'Marcando…' : `${slotLabel(s)}${['HOJE', 'AMANHÃ'].includes(quandoRel(s.date)) ? ` · ${quandoRel(s.date).toLowerCase()}` : ''}`}</button>
              ))}
            </div>
          )}
          <div className="row wrap" style={{ gap: 6, alignItems: 'center' }}>
            <span>ou outro horário:</span>
            <input type="date" className="input" style={{ width: 'auto' }} value={contData.date} onChange={(e) => setContData((c) => ({ ...c, date: e.target.value }))} aria-label="Dia da continuação" />
            <input type="time" className="input" style={{ width: 'auto' }} value={contData.time} onChange={(e) => setContData((c) => ({ ...c, time: e.target.value }))} aria-label="Hora da continuação" />
            <button type="button" className="btn primary sm" onClick={() => marcarContinuacao(null)} disabled={!!calBusy}>{calBusy === 'cont-manual' ? 'Marcando…' : 'Marcar'}</button>
          </div>
        </div>
      )}
    </div>
  )
  const agendaUI = deal?.id && (
    <div className="stack" style={{ gap: 6 }}>
            {activeSellers.length === 0 ? (
              <div className="small muted">Cadastre as vendedoras em Configurações → Agenda Google para buscar os horários automaticamente.</div>
            ) : booked ? (
              <div className="row wrap small" style={{ gap: 8 }}>
                <span style={{ color: 'var(--success)', fontWeight: 600 }}>✓ Reservado na agenda de {sellerName(booked.sellerId) || 'vendedora'}{meeting.link ? ' · com Google Meet' : ''}</span>
                <button type="button" className="btn ghost sm" onClick={desfazerReserva} disabled={calBusy === 'release'}>{calBusy === 'release' ? 'Desfazendo…' : 'Desfazer reserva'}</button>
                {meeting.link && <button type="button" className="btn ghost sm" onClick={ligarGravacao} disabled={calBusy === 'grav'} title="Deixa a reunião do Meet configurada para gravar e transcrever sozinha quando começar">{calBusy === 'grav' ? 'Ligando…' : '🎥 Ligar gravação automática'}</button>}
              </div>
            ) : (
              <>
                <div className="row wrap" style={{ gap: 6, alignItems: 'center' }}>
                  <select className="select" value={sellerId} onChange={(e) => { setSellerId(e.target.value); setFound(null) }} aria-label="Vendedora" style={{ width: 'auto', minWidth: 160 }}>
                    {activeSellers.length > 1 && <option value={TODOS}>Todos os consultores</option>}
                    {activeSellers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                  <button type="button" className="btn sm" onClick={buscarHorarios} disabled={calBusy === 'buscar'}>{calBusy === 'buscar' ? 'Buscando…' : 'Buscar horários livres'}</button>
                </div>
                {found && found.length > 0 && (
                  <div className="stack" style={{ gap: 4 }}>
                    <div className="small muted">Toque para escolher os 2 horários oferecidos (entram em [DIA 1]/[HORA 1] e [DIA 2]/[HORA 2]). Pode escolher de consultores diferentes:</div>
                    {[...new Set(found.map((s) => s.seller_id))].map((sid) => (
                      <div key={sid} className="stack" style={{ gap: 4 }}>
                        {sellerId === TODOS && <div className="small" style={{ fontWeight: 600 }}>{sellerName(sid)}</div>}
                        <div className="row wrap" style={{ gap: 6 }}>
                          {found.filter((s) => s.seller_id === sid).map((s) => {
                            const on = offered.some((o) => o.event_id === s.event_id)
                            return <button key={s.event_id} type="button" className={'slot-chip' + (on ? ' on' : '')} onClick={() => alternarOferta(s)} aria-pressed={on}>{on ? '✓ ' : ''}{slotLabel(s)}{['HOJE', 'AMANHÃ'].includes(quandoRel(s.date)) ? ` · ${quandoRel(s.date).toLowerCase()}` : ''}</button>
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {offered.length > 0 && (
                  <div className="stack" style={{ gap: 4 }}>
                    {manual && offered.length === 2 && msgHorarios && (
                      <button type="button" className="btn primary sm" style={{ alignSelf: 'flex-start' }} onClick={enviarHorarios}>📲 Enviar os 2 horários pelo WhatsApp</button>
                    )}
                    <div className="small">Oferecidos{offered.some((o) => o.seller_id) ? ` (agenda de ${[...new Set(offered.map((o) => sellerName(o.seller_id)).filter(Boolean))].join(' e ')})` : ''}. Quando o lead escolher, reserve:</div>
                    <div className="row wrap" style={{ gap: 6 }}>
                      {offered.map((s) => (
                        <button key={s.event_id} type="button" className="btn primary sm" onClick={() => reservar(s)} disabled={!!calBusy}>{calBusy === s.event_id ? 'Reservando…' : `Reservar ${slotLabel(s)} (${quandoRel(s.date)})${sellerName(s.seller_id) ? ` · ${sellerName(s.seller_id)}` : ''}`}</button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
            {activeSellers.length > 1 && (
              <div className="stack" style={{ gap: 4 }}>
                <button type="button" className="btn ghost sm" style={{ alignSelf: 'flex-start' }} onClick={abrirTroca}>⇄ Trocar de vendedora (mesmo horário)</button>
                {moveOpen && (
                  <div className="row wrap small" style={{ gap: 6, alignItems: 'center' }}>
                    Da agenda de
                    <select className="select" value={moveFrom} onChange={(e) => setMoveFrom(e.target.value)} aria-label="Agenda atual" style={{ width: 'auto' }}>
                      {activeSellers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                    para
                    <select className="select" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} aria-label="Nova agenda" style={{ width: 'auto' }}>
                      {activeSellers.filter((s) => s.id !== moveFrom).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                    <button type="button" className="btn primary sm" onClick={trocarVendedora} disabled={calBusy === 'transfer'}>{calBusy === 'transfer' ? 'Procurando…' : 'Mover encontro'}</button>
                  </div>
                )}
              </div>
            )}
              </div>
  )
  const camposReuniao = (
        <div className="row wrap" style={{ gap: 8, alignItems: 'flex-end' }}>
          <label className="small stack" style={{ gap: 2 }}>Dia
            <input className="input" type="date" value={meeting.date} onChange={(e) => saveMeeting({ date: e.target.value })} style={{ width: 160 }} />
          </label>
          <label className="small stack" style={{ gap: 2 }}>Hora
            <input className="input" type="time" value={meeting.time} onChange={(e) => saveMeeting({ time: e.target.value })} style={{ width: 120 }} />
          </label>
          <label className="small stack grow" style={{ gap: 2, minWidth: 180 }}>Link do Google Meet (opcional)
            <input className="input" value={meeting.link} placeholder="meet.google.com/..." onChange={(e) => setMeeting({ ...meeting, link: e.target.value })} onBlur={(e) => saveMeeting({ link: e.target.value })} />
          </label>
        </div>
  )

  return (
    <div className="card-guiado stack">
      {header}
      {topo}
      {deal?.id && (
        <div className="acoes-topo">
          <button type="button" className={`btn acao-topo${deal.contrato_status === 'assinado' ? ' ok' : ''}`} onClick={() => setContratoAberto(true)} title="Gerar, conferir e enviar o contrato da Mentoria Essência">
            📄 {tipoContrato(deal)}{deal.contrato_status === 'assinado' ? ' ✓ assinado' : deal.contrato_status === 'enviado' ? ' · enviado' : deal.contrato_url ? ' · gerado' : ''}
          </button>
          {settings?.pix_key && (
            <button type="button" className="btn acao-topo" onClick={pixTopo} title={win ? 'Copia a chave Pix e coloca na caixa de mensagem' : 'Copia a chave Pix'}>💠 Pix</button>
          )}
        </div>
      )}
      {deal?.id && <MeetingFiles deal={deal} contato={contato} firstName={firstName} modo="relatorio" />}

      {fase === 'sequencia' && (
        <div className="passo">
          <div className="passo-tit">👉 Agora: enviar a mensagem do {msgStage.name}</div>
          {confirmar && !jaEnviada ? (
            <div className="stack" style={{ gap: 8 }}>
              <div><b>Você enviou a mensagem lá no WhatsApp?</b></div>
              <div className="passo-acoes">
                <button type="button" className="btn primary" onClick={confirmarEnvio}>✓ Sim, enviei</button>
                <button type="button" className="btn" onClick={() => { setConfirmar(false); respondeu() }}>💬 Não: já tinha respondido</button>
                <button type="button" className="btn ghost" onClick={() => setConfirmar(false)}>Ainda não</button>
              </div>
            </div>
          ) : jaEnviada ? (
            <div className="stack" style={{ gap: 6 }}>
              <div style={{ color: 'var(--success)', fontWeight: 600 }}>✓ Mensagem do {msgStage.name} enviada{enviado.at ? ` em ${fmtDateTime(enviado.at)}` : ''}</div>
              <div className="small muted">Pronto por hoje. Amanhã o card passa sozinho para o próximo dia.</div>
              <div className="passo-acoes">
                <button type="button" className="btn" onClick={respondeu}>💬 Respondeu</button>
                <button type="button" className="btn ghost sm" onClick={desfazer}>desfazer</button>
              </div>
            </div>
          ) : !podeReceber(contato) ? (
            <div className="small">
              <b>Não enviar a sequência para este contato.</b>{' '}
              {contato?.marketing_opt_out ? 'Ele pediu para não receber mensagens.' : contato?.source === 'CRM antigo' && !contato?.optin ? 'É da lista antiga, sem autorização registrada.' : 'Contato sem telefone.'}
            </div>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              <div className="passo-acoes">
                <button type="button" className="btn primary" onClick={abrirDia}>📲 Abrir no WhatsApp{(() => { const n = splitParts(text.trim() ? text : stageText(msgStage, contato?.name || firstName, deal, profile)).length; return n > 1 ? ` (parte ${Math.min(parteDia + 1, n)} de ${n})` : '' })()}</button>
                <button type="button" className="btn" onClick={respondeu} title="O lead respondeu: o card vai para Responsivo e sai da sequência">💬 Já respondeu</button>
              </div>
              <div className="small muted">Abre o WhatsApp com a mensagem pronta: é só apertar enviar. Se a mensagem tiver partes, envie uma, volte aqui e toque de novo para abrir a próxima. Se na conversa a pessoa já tiver respondido, não envie e toque em <b>Já respondeu</b>.</div>
              <details className="passo-ver">
                <summary className="small">ver ou editar a mensagem</summary>
                <textarea className="textarea" style={{ minHeight: 110, marginTop: 6 }} value={text} onChange={(e) => setText(e.target.value)} />
                <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}><AbrirEm /></div>
              </details>
            </div>
          )}
        </div>
      )}

      {fase === 'agendar' && (
        <div className="passo">
          <div className="passo-tit">👉 Agora: agendar a consultoria gratuita</div>
          <div className="small muted">1. Escolha a consultora e toque em <b>Buscar horários livres</b>. 2. Envie os 2 horários. 3. Quando a pessoa escolher, toque em <b>Reservar</b>.</div>
          {agendaUI}
          {proximaPronta}
        </div>
      )}

      {fase === 'reuniao' && (
        <div className="passo">
          <div className="passo-tit">📅 Consultoria marcada</div>
          <div className="passo-destaque">
            <b>{meetingDateLabel(meeting.date)} às {meetingTimeLabel(meeting.time)}</b>{consultoraReuniao ? ` · com ${consultoraReuniao}` : ''}
          </div>
          {meeting.link && <a className="small" href={meeting.link} target="_blank" rel="noreferrer">{meeting.link}</a>}
        {deal?.id && meeting.date && meeting.time && quick.some((q) => q.auto_before) && (
          <div className="small" style={{ marginTop: 2 }}>⏰ {manual ? 'Lembretes (no horário viram tarefa com o texto pronto)' : 'Lembretes automáticos'}: {['4h', '1h', '15m'].filter((k) => quick.some((q) => q.auto_before === k)).map((k) => {
            const v = (deal?.reminders || {})[k]
            return <span key={k} style={{ marginRight: 10 }}>{AUTO_LABEL[k]} {v === 'tarefa' ? '⚠️ tarefa' : v === 'pulado' ? '— pulado' : v ? '✓' : '· agendado'}</span>
          })}</div>
        )}
          <div className="passo-acoes">
            {booked && meeting.link && <button type="button" className="btn sm" onClick={ligarGravacao} disabled={calBusy === 'grav'} title="Deixa o Meet configurado para gravar e transcrever sozinho">{calBusy === 'grav' ? 'Ligando…' : '🎥 Ligar gravação'}</button>}
            {podeCancelar && <button type="button" className="btn sm" onClick={leadCancelou} disabled={calBusy === 'cancel'}>{calBusy === 'cancel' ? 'Movendo…' : '↺ Cancelou → Remarcar'}</button>}
          </div>
          {continuacaoUI}
          {proximaPronta}
        </div>
      )}

      {fase === 'pos' && (
        <div className="passo">
          <div className="passo-tit">✅ Depois da consultoria</div>
          <div className="small muted">Envie o relatório, registre a sessão e, se ela fechar, gere o contrato.</div>
          <MeetingFiles deal={deal} contato={contato} firstName={firstName} />
          <div className="passo-acoes">
            {onAbrirSessao && <button type="button" className="btn" onClick={onAbrirSessao}>📝 Registrar a sessão</button>}
            <button type="button" className="btn" onClick={() => setContratoAberto(true)}>📄 {tipoContrato(deal)}{deal.contrato_status === 'assinado' ? ' ✓' : deal.contrato_url ? ' •' : ''}</button>
            {podeCancelar && <button type="button" className="btn ghost sm" onClick={leadCancelou} disabled={calBusy === 'cancel'}>↺ Não aconteceu → Remarcar</button>}
          </div>
          {continuacaoUI}
        </div>
      )}

      {fase === 'vendido' && (
        <div className="passo passo-ok">
          <div className="passo-tit">🎉 Vendido</div>
          <div className="small">{deal.contrato_status === 'assinado' ? '✅ Contrato assinado pelo lead e pelo Murilo.' : deal.contrato_status === 'enviado' ? (leadAssinouEm(deal, settings) ? '✍️ O lead já assinou o contrato. Falta só a assinatura do Murilo.' : '📨 Contrato enviado, aguardando a assinatura do lead.') : 'Contrato ainda não gerado.'}</div>
          <div className="passo-acoes">
            <button type="button" className="btn" onClick={() => setContratoAberto(true)}>📄 {tipoContrato(deal)}</button>
            {deal.contrato_arquivo_url && <a className="btn ghost sm" href={deal.contrato_arquivo_url} target="_blank" rel="noreferrer">📁 Contrato assinado no Drive</a>}
          </div>
        </div>
      )}

      {fase === 'encerrado' && (
        <div className="passo passo-off">
          <div className="passo-tit">Card encerrado: {curStage?.name}</div>
          <div className="small muted">{deal.lost_reason ? `Motivo: ${deal.lost_reason}. ` : ''}Para voltar a falar com esta pessoa, mude a coluna no topo do card.</div>
        </div>
      )}

      {fase !== 'livre' && (
        <Secao icone="📅" titulo="Reunião" resumo={meeting.date && meeting.time ? `${meetingDateLabel(meeting.date)} às ${meetingTimeLabel(meeting.time)}${consultoraReuniao ? ` · ${consultoraReuniao}` : ''}` : 'não marcada'}>
          <div className="stack" style={{ gap: 8 }}>
            {camposReuniao}
            {fase !== 'agendar' && agendaUI}
            {fase !== 'reuniao' && podeCancelar && <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={leadCancelou} disabled={calBusy === 'cancel'}>↺ Cancelou → Remarcar</button>}
            <div className="small muted">{meeting.date && meeting.time ? <>As mensagens prontas já saem com <b>{meetingDateLabel(meeting.date)} às {meetingTimeLabel(meeting.time)}</b>{meeting.link ? ' e o link' : ''}.</> : 'Depois que a pessoa escolher o horário, o dia e a hora entram sozinhos nas mensagens prontas.'}</div>
          </div>
        </Secao>
      )}

      <Secao icone="✉️" titulo={fase === 'livre' ? 'Mensagem' : 'Escrever outra mensagem'} resumo="mensagens prontas, Pix" aberta={fase === 'livre' || !manual} abrir={secMsg}>
      <form onSubmit={send} className="stack">
        <div className="pills">
          {!manual && <button type="button" className={mode === 'text' ? 'active' : ''} onClick={() => setMode('text')} disabled={deal && !win} title={deal && !win ? 'Texto livre só dentro das 24h após a última mensagem do lead' : ''}>Texto</button>}
          {!manual && <button type="button" className={mode === 'template' ? 'active' : ''} onClick={() => setMode('template')}>Template</button>}
          {mode === 'interactive' && <button type="button" className="active">Pergunta com opções</button>}
          {mode === 'sequence' && <button type="button" className="active">Sequência · {seq.parts.length} mensagens</button>}
          <span className="grow" />
          {deal?.id && (
            <button type="button" onClick={() => setContratoAberto(true)} title="Gerar o contrato (novo, renovação ou upgrade) para este card">
              📄 {tipoContrato(deal)}{deal.contrato_status === 'assinado' ? ' ✓' : deal.contrato_url ? ' •' : ''}
            </button>
          )}
          {settings?.pix_key && (
            <button type="button" onClick={inserirPix} disabled={deal && !win}
              title={deal && !win ? 'Texto livre só dentro das 24h após a última mensagem do lead' : 'Coloca a chave Pix na caixa de mensagem'}>💠 Chave Pix</button>
          )}
          <button type="button" onClick={abrirMensagens} disabled={deal && !win} title={deal && !win ? 'Mensagens prontas só dentro das 24h após a última mensagem do lead' : 'Escolher uma mensagem pronta'}>⚡ Mensagens prontas</button>
        </div>
        {mode === 'sequence' ? (
          <div className="stack" style={{ gap: 6 }}>
            {seq.parts.map((t, i) => (
              <div key={i} className="stack" style={{ gap: 2 }}>
                <div className="between">
                  <span className="small muted">Mensagem {i + 1}{i === seq.parts.length - 1 && seq.options.length > 0 ? (manual ? ' · com as opções' : ` · com ${seq.options.length <= 3 ? 'botões' : 'lista de opções'}`) : ''}</span>
                  {manual && t.trim() && (partesAbertas.includes(i)
                    ? <button type="button" className="btn ghost sm" style={{ color: 'var(--success)' }} onClick={() => abrirParte(i)} title="Abrir de novo no WhatsApp">✓ aberta · abrir de novo</button>
                    : <button type="button" className="btn sm" onClick={() => abrirParte(i)}>📲 Enviar esta</button>)}
                </div>
                <textarea className="textarea" style={{ minHeight: 48 }} value={t} onChange={(e) => setSeq({ ...seq, parts: seq.parts.map((x, j) => (j === i ? e.target.value : x)) })} />
              </div>
            ))}
            {seq.options.length > 0 && <div className="row wrap" style={{ gap: 6 }}>{seq.options.map((o, i) => <span key={i} className="chip">{o}</span>)}</div>}
            <div className="small muted">{manual ? 'Cada parte vai como uma mensagem separada: abra a parte, aperte Enter no WhatsApp e volte para a próxima.' : 'As mensagens saem uma depois da outra, nesta ordem.'} Troque o que estiver entre colchetes, como [DATA], antes de enviar. <button type="button" className="btn ghost sm" onClick={() => { setMode('text'); setSeq({ parts: [], options: [] }); setPickedId(null) }}>cancelar</button></div>
          </div>
        ) : mode === 'interactive' ? (
          <div className="stack" style={{ gap: 6 }}>
            <textarea className="textarea" style={{ minHeight: 60 }} value={question.body} onChange={(e) => setQuestion({ ...question, body: e.target.value })} required />
            <div className="row wrap" style={{ gap: 6 }}>
              {question.options.map((o, i) => (
                <span key={i} className="chip">{o} <button type="button" className="close" style={{ fontSize: 13 }} onClick={() => setQuestion({ ...question, options: question.options.filter((_, j) => j !== i) })} aria-label="Remover opção">×</button></span>
              ))}
            </div>
            <div className="small muted">{manual ? 'As opções vão numeradas no texto.' : question.options.length <= 3 ? 'O lead recebe as opções como botões.' : 'O lead recebe um botão "Ver opções" com a lista.'} <button type="button" className="btn ghost sm" onClick={() => { setMode('text'); setQuestion({ body: '', options: [] }); setPickedId(null) }}>cancelar</button></div>
          </div>
        ) : mode === 'text' ? (
          <textarea className="textarea" style={{ minHeight: 60 }} placeholder="Escreva a mensagem…" value={text} onChange={(e) => setText(e.target.value)} required />
        ) : (
          <div className="grid2">
            <Field label="Nome do template (aprovado na Meta)"><input className="input" value={tpl.name} onChange={(e) => setTpl({ ...tpl, name: e.target.value })} placeholder="mentoria_dia_2" required /></Field>
            <Field label="Variáveis ({{1}}, {{2}}…) separadas por vírgula"><input className="input" value={tpl.params} onChange={(e) => setTpl({ ...tpl, params: e.target.value })} placeholder="Fernanda" /></Field>
          </div>
        )}
        {manual ? (
          <div className="row wrap" style={{ justifyContent: 'flex-end', gap: 8 }}>
            <span className="small muted grow" style={{ minWidth: 220 }}>Abre o WhatsApp com o texto pronto: confira e toque em enviar por lá.</span>
            <AbrirEm />
            <button className="btn primary sm">{(() => {
              if (mode !== 'sequence') return '📲 Abrir no WhatsApp'
              const idx = seq.parts.map((t, i) => (t.trim() ? i : -1)).filter((i) => i >= 0)
              const pos = idx.findIndex((i) => !partesAbertas.includes(i))
              return pos < 0 ? '✓ Todas as partes abertas' : `📲 Abrir parte ${pos + 1} de ${idx.length}`
            })()}</button>
          </div>
        ) : (
          <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary sm" disabled={busy}>{busy ? (progress ? `Enviando ${progress}…` : 'Enviando…') : mode === 'sequence' ? `Enviar ${seq.parts.length} mensagens` : 'Enviar'}</button></div>
        )}
        {showQuick && (
          <div className="card" style={{ padding: 6, maxHeight: 340, overflowY: 'auto' }}>
            {quick.length > 0 && <div className="small muted" style={{ padding: '2px 4px 6px' }}>{totalEnviadas} de {sequencia.length} enviadas para este contato{proxima ? '' : ' · sequência completa ✓'}</div>}
            {quick.length > 0 && (
              <select className="select" style={{ marginBottom: 6 }} value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Etapa">
                <option value="">Todas as etapas</option>
                {QUICK_STAGES.filter(([k]) => quick.some((q) => q.stage === k)).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                {quick.some((q) => !q.stage) && <option value="outras">Outras</option>}
              </select>
            )}
            {quick.length === 0 && <div className="small muted" style={{ padding: 8 }}>Nenhuma mensagem pronta. Cadastre em Configurações → Mensagens prontas.</div>}
            {proxima && stage && stage !== 'outras' && proxima.stage !== stage && (
              <button type="button" className="btn ghost sm" style={{ display: 'block', width: '100%', textAlign: 'left', margin: '2px 0 6px' }} onClick={() => setStage(proxima.stage || 'outras')}>
                ✓ Etapa em dia. Próxima: <b>{proxima.title}</b> ({quickStageLabel(proxima.stage)}) →
              </button>
            )}
            {quickVisiveis.map((q) => {
              const em = enviadaEm(q)
              const eProxima = proxima?.id === q.id
              return (
              <div key={q.id} className="row" style={{ gap: 4, alignItems: 'flex-start', borderLeft: eProxima ? '3px solid var(--accent)' : '3px solid transparent', background: eProxima ? 'var(--surface-2)' : undefined, borderRadius: 6 }}>
              <button type="button" className="btn ghost sm" style={{ padding: '6px 6px', fontSize: 16, lineHeight: 1, color: em ? 'var(--success)' : 'var(--border-strong, #bbb)' }} onClick={() => toggleSent(q)} title={em ? 'Enviada. Clique para desmarcar' : 'Marcar como enviada'} aria-label={em ? 'Desmarcar como enviada' : 'Marcar como enviada'}>{em ? '✓' : '○'}</button>
              <button type="button" className="btn ghost grow" style={{ display: 'block', textAlign: 'left', whiteSpace: 'normal', padding: '6px 8px', opacity: em ? 0.6 : 1 }} onClick={() => pick(q)}>
                <b>{q.title}</b>{eProxima && <span className="chip" style={{ marginLeft: 6, '--chip-color': 'var(--accent)', color: 'var(--accent)', fontWeight: 600 }}>próxima</span>}{em && <span className="small" style={{ marginLeft: 6, color: 'var(--success)' }}>enviada {fmtDateTime(em)}</span>}{splitParts(q.body).length > 1 && <span className="chip" style={{ marginLeft: 6 }}>{splitParts(q.body).length} mensagens</span>}{q.options?.length > 0 && <span className="chip" style={{ marginLeft: 6 }}>{q.options.length} opções</span>}{q.auto_before && <span className="chip" style={{ marginLeft: 6 }} title="Sai sozinha antes do encontro">⏰ automática · {AUTO_LABEL[q.auto_before]}</span>}
                <div className="small muted">{splitParts(fill(q.body)).join(' · ').slice(0, 110)}{q.body.length > 110 ? '…' : ''}</div>
              </button>
              </div>
              )
            })}
          </div>
        )}
      </form>
      </Secao>

      {(!manual || msgs.length > 0) && (
        <Secao icone="💬" titulo={manual ? 'Conversa pelo número antigo' : 'Conversa'} resumo={`${msgs.length} mensagens`} aberta={!manual}>
      {<div className="chat" ref={chatRef} onScroll={onChatScroll}>
        {msgs.length === 0 && <div className="small muted" style={{ textAlign: 'center', padding: 12 }}>Nenhuma mensagem ainda.</div>}
        {msgs.map((m) => (
          <div key={m.id} className={'bubble ' + m.direction}>
            {MEDIA_TYPES.includes(m.type) && m.direction === 'in'
              ? <MediaContent m={m} />
              : <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>}
            <div className="meta">{m.channel === 'instagram' && '📷 Instagram · '}{fmtDateTime(m.created_at)}{m.direction === 'out' && ` · ${statusLabel(m.status)}`}{m.error && <span className="late"> · {m.error}</span>}</div>
          </div>
        ))}
      </div>}
        </Secao>
      )}
      {contratoAberto && <ContratoModal deal={deal} onClose={() => setContratoAberto(false)} onSaved={onSent} />}
    </div>
  )
}

const AUTO_LABEL = { '4h': '4h antes', '1h': '1h antes', '15m': '15 min antes' }
const statusLabel = (s) => ({ sent: 'enviado', delivered: 'entregue', read: 'lido', failed: 'falhou' }[s] || s || '')

const MEDIA_LABEL = { audio: '▶ Ouvir áudio', image: '🖼 Ver foto', video: '▶ Ver vídeo', document: '📄 Abrir documento', sticker: '🖼 Ver figurinha' }

/** Áudio/foto/vídeo/documento recebido: busca o arquivo só quando a pessoa clica. */
function MediaContent({ m }) {
  const [media, setMedia] = useState(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const caption = (m.body || '').replace(/^\[[^\]]+\]\s*/, '')
  const abrir = async () => {
    setLoading(true); setErr('')
    try { setMedia(await getMedia(m.id)) } catch (e) { setErr(e.message) } finally { setLoading(false) }
  }
  return (
    <div className="stack" style={{ gap: 6 }}>
      {!media && (
        <button type="button" className="btn sm" onClick={abrir} disabled={loading} style={{ alignSelf: 'flex-start' }}>
          {loading ? 'Carregando…' : MEDIA_LABEL[m.type] || 'Abrir arquivo'}
        </button>
      )}
      {media && m.type === 'audio' && (
        <div className="stack" style={{ gap: 2 }}>
          <audio controls autoPlay src={media.url} style={{ maxWidth: 260 }} />
          <a className="small" href={media.url} target="_blank" rel="noreferrer">baixar áudio</a>
        </div>
      )}
      {media && (m.type === 'image' || m.type === 'sticker') && (
        <a href={media.url} target="_blank" rel="noreferrer"><img src={media.url} alt="Foto enviada pelo lead" style={{ maxWidth: 240, maxHeight: 240, borderRadius: 8, display: 'block' }} /></a>
      )}
      {media && m.type === 'video' && <video controls src={media.url} style={{ maxWidth: 260, borderRadius: 8 }} />}
      {media && m.type === 'document' && <a href={media.url} target="_blank" rel="noreferrer">📄 Abrir documento</a>}
      {err && <div className="small late">{err}</div>}
      {caption && <div style={{ whiteSpace: 'pre-wrap' }}>{caption}</div>}
    </div>
  )
}

const FILE_LABEL = { gravacao: '🎥 Gravação', transcricao: '📝 Transcrição', anotacoes: '✨ Anotações do Gemini', arquivo: '📎 Arquivo' }

/** Depois da reunião: links da gravação, transcrição e anotações que o Google Meet anexa ao evento da agenda. */
function MeetingFiles({ deal, contato, firstName, modo }) {
  const { toast, profile } = useApp()
  const [resumo, setResumo] = useState(null) // texto da mensagem com o resumo, em edição
  const [lendo, setLendo] = useState(false)
  const [files, setFiles] = useState(Array.isArray(deal.meeting_files) ? deal.meeting_files : [])
  const [checkedAt, setCheckedAt] = useState(deal.meeting_files_checked_at || null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [enviadoEm, setEnviadoEm] = useState(deal.relatorio_enviado_em || null)
  // a mensagem diz "PDF (anexo)": a consultora baixa o PDF e anexa na conversa do WhatsApp
  // Mensagem do relatório (Murilo, 17/12/2026): sem parabéns e sem pergunta; o ponto que mais chamou a atenção
  // (relatorio_swot.destaque, escrito com o relatório, falando com o lead; sem ele, a linha não entra) e a frase padrão do processo de enfermagem.
  const abrirMensagemRelatorio = () => {
    const nome = primeiroNome(contato?.name || deal.title || '')
    const sw = deal.relatorio_swot || {}
    let destaque = String(sw.destaque || '').trim()
    destaque = destaque.replace(/\s*\.$/, '')
    setResumo([
      fillRemetente(`Oi${nome ? `, ${nome}` : ''}! Aqui é {{remetente}}, da equipe do Enfermeiro Murilo.`, profile),
      'Segue o seu *Relatório de Diagnóstico Profissional* 📄',
      ...(destaque ? [`O ponto que mais chamou a minha atenção: *${destaque}.*`] : []),
      'O que respalda a atuação da enfermagem vai além do cuidado. A diferenciação está em um processo de enfermagem claro, do diagnóstico aos resultados esperados. É isso que protege você e o seu consultório.',
    ].join('\n\n'))
  }
  const relatorioPronto = !!deal.relatorio_texto
  const inicio = deal.meeting_date && deal.meeting_time ? new Date(`${deal.meeting_date}T${String(deal.meeting_time).slice(0, 5)}:00-03:00`).getTime() : null
  const passou = inicio && Date.now() > inicio + 20 * 60_000
  const buscar = useCallback(async () => {
    setBusy(true); setErr('')
    try {
      const r = await callCalendar('files', { deal_id: deal.id })
      setFiles(r.files || []); setCheckedAt(new Date().toISOString())
      window.dispatchEvent(new CustomEvent('crm:meeting-files', { detail: { dealId: deal.id, files: r.files || [] } }))
      if (!r.found_event) setErr('Não achei o evento desta reunião na agenda das vendedoras.')
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }, [deal.id])
  // ao abrir o card depois da reunião: busca sozinho (no máximo a cada 30 min) enquanto os arquivos não aparecem
  useEffect(() => {
    const semArquivos = !files.length && (!checkedAt || Date.now() - new Date(checkedAt).getTime() > 30 * 60_000)
    // já tem gravação/anotações mas a sessão ainda não foi para o Essência Plat: busca de novo, que a função leva
    const faltaNoPlat = files.length > 0 && !deal.plat_sessao_id
    if (passou && (semArquivos || faltaNoPlat)) buscar()
  }, [deal.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const prepararResumo = async () => {
    setLendo(true); setErr('')
    try {
      const r = await callCalendar('resumo', { deal_id: deal.id })
      const nome = firstName || (contato?.name || '').split(' ')[0] || ''
      const corpo = r.resumo || r.texto || ''
      setResumo([
        `Olá${nome ? `, ${nome}` : ''}! Obrigada pela nossa conversa de hoje. 😊`,
        'Aqui está o resumo do que conversamos:',
        corpo,
        r.etapas ? `*Próximos passos:*\n${r.etapas}` : '',
        'Qualquer dúvida, é só me chamar por aqui!',
      ].filter(Boolean).join('\n\n'))
    } catch (e) { setErr(e.message) } finally { setLendo(false) }
  }
  // Baixar PDF: gera o PDF atualizado do relatório num link público (não depende de estar logado no Google)
  // Abre o PDF do relatório numa aba nova, já visível (sem forçar download: na aba dá para ver, baixar e compartilhar).
  // O PDF fica num link público gerado quando o relatório foi criado; sem ele, exporta direto do Google Docs.
  // Gera o PDF de novo a cada clique (23/12/2026): assim sai com as mudanças feitas no documento depois que ele foi criado.
  const baixarPdf = async (e) => {
    e?.preventDefault?.()
    const reserva = deal.relatorio_pdf_url || `https://docs.google.com/document/d/${deal.relatorio_doc_id}/export?format=pdf`
    const aba = window.open('', '_blank') // abre já no clique (senão o navegador bloqueia a aba)
    if (aba) { aba.opener = null; try { aba.document.title = 'Gerando o PDF…'; aba.document.body.innerHTML = '<p style="font-family:sans-serif;padding:24px">Gerando o PDF atualizado do relatório…</p>' } catch { /* ignore */ } }
    let url = reserva
    try {
      const { data } = await invokeFn('relatorio-run', { body: { acao: 'pdf', deal_id: deal.id } })
      if (data?.ok && data.url) { url = `${data.url}?v=${Date.now()}`; deal.relatorio_pdf_url = data.url }
    } catch { /* usa o PDF que já existe */ }
    if (aba) aba.location.href = url
    else window.location.href = url
  }
  const enviarResumo = () => {
    const link = waLink(contato, resumo || '')
    if (!link) return toast('Este contato não tem telefone cadastrado.', 'err')
    abrirWhatsApp(link)
    marcarRelatorioEnviado()
    toast('WhatsApp aberto com a mensagem. Confira e aperte Enter por lá.')
  }
  function marcarRelatorioEnviado() {
    const agora = new Date().toISOString()
    supabase.from('activities').insert({ type: 'whatsapp', title: 'Relatório da consultoria enviado ao lead (WhatsApp)', description: resumo, deal_id: deal.id, contact_id: deal.contact_id || null, done: true, done_at: agora }).then(() => {})
    // relatório automático: sai do aviso do funil e a tarefa "📝 Relatório… pronto" fica concluída
    supabase.from('deals').update({ relatorio_enviado_em: agora }).eq('id', deal.id).then(() => {})
    supabase.from('activities').update({ done: true, done_at: agora }).eq('deal_id', deal.id).eq('done', false).like('title', '📝 Relatório da consultoria pronto%').then(() => {})
    // o aviso azul "hora de enviar o relatório" some
    window.dispatchEvent(new Event('pesquisa-enviada'))
    deal.relatorio_enviado_em = agora
    setEnviadoEm(agora)
    window.dispatchEvent(new CustomEvent('crm:relatorio-enviado', { detail: { dealId: deal.id } }))
    setResumo(null)
  }
  // ——— relatório da consultoria: caixa própria, no topo do card, em qualquer coluna ———
  if (modo === 'relatorio') {
    if (!relatorioPronto) return null
    return (
      <div className={'passo relatorio-box' + (enviadoEm ? ' passo-off' : '')}>
        <div className="passo-tit">{enviadoEm ? '✓ Relatório da consultoria enviado' : '📝 Relatório pronto: enviar ao lead'}</div>
        <div className="small muted">{enviadoEm
          ? <>Enviado em {new Date(enviadoEm).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}.</>
          : <>1. Toque em <b>⬇️ Abrir PDF</b> e salve o arquivo. 2. Toque em <b>Enviar relatório ao lead</b> e abra no WhatsApp. 3. Na conversa, anexe o PDF e envie junto com a mensagem.</>}</div>
        {resumo === null && (
          <div className="passo-acoes">
            {deal.relatorio_doc_id && <button type="button" className="btn" onClick={baixarPdf}>⬇️ Abrir PDF</button>}
            <button type="button" className={'btn' + (enviadoEm ? '' : ' primary')} onClick={abrirMensagemRelatorio}>{enviadoEm ? '📲 Enviar de novo' : '📲 Enviar relatório ao lead'}</button>
            {deal.relatorio_doc_id && <a className="btn ghost sm" href={`https://docs.google.com/document/d/${deal.relatorio_doc_id}/edit`} target="_blank" rel="noreferrer">📄 Ver / editar o relatório</a>}
          </div>
        )}
      {resumo !== null && (
        <div className="stack" style={{ gap: 6, marginTop: 8 }}>
          <div className="small">{deal.relatorio_doc_id
            ? <><b>Mensagem para o lead</b> · depois de abrir no WhatsApp, anexe o PDF baixado (📎) na mesma conversa.</>
            : <><b>Relatório para o lead</b> · confira e ajuste o texto antes de enviar (nomes, números e exemplos vêm da reunião: confira se está tudo certo).</>}</div>
          <textarea className="textarea" style={{ minHeight: deal.relatorio_doc_id ? 120 : 220 }} value={resumo} onChange={(e) => setResumo(e.target.value)} />
          <div className="row wrap" style={{ gap: 8, justifyContent: 'flex-end' }}>
            {deal.relatorio_doc_id && <button type="button" className="btn sm" onClick={baixarPdf}>⬇️ Abrir PDF</button>}
            <button type="button" className="btn ghost sm" onClick={() => setResumo(null)}>cancelar</button>
            <AbrirEm />
            <button type="button" className="btn primary sm" onClick={enviarResumo}>📲 Abrir no WhatsApp</button>
          </div>
        </div>
      )}
      </div>
    )
  }
  // arquivos de partes anteriores (reunião remarcada) aparecem mesmo antes da nova reunião
  if (!passou && !files.length) return null
  return (
    <div className="card" style={{ padding: 10, background: 'var(--surface-2, #f6f5f1)' }}>
      <div className="between" style={{ gap: 8 }}>
        <div className="small" style={{ fontWeight: 600 }}>🎥 Reunião gravada</div>
        <button type="button" className="btn ghost sm" onClick={buscar} disabled={busy}>{busy ? 'Buscando…' : '↻ Buscar na agenda'}</button>
      </div>
      {files.length > 0 ? (
        <div className="stack" style={{ gap: 4, marginTop: 6 }}>
          {files.map((f, i) => <a key={i} className="small" href={f.url} target="_blank" rel="noreferrer">{FILE_LABEL[f.kind] || FILE_LABEL.arquivo}{f.reuniao ? ` (${f.reuniao.split('-').reverse().slice(0, 2).join('/')})` : ''}: {f.title}</a>)}
        </div>
      ) : (
        <div className="small muted" style={{ marginTop: 4 }}>
          {busy ? 'Procurando a gravação e a transcrição no evento da agenda…'
            : 'Ainda não há gravação nem transcrição no evento da agenda. O Google costuma anexar alguns minutos (às vezes horas) depois da reunião, se ela foi gravada ou transcrita no Meet.'}
        </div>
      )}
      {!relatorioPronto && resumo === null && (
        <div className="small" style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: 'var(--surface-2)' }}>
          📝 <b>Relatório em preparação.</b>{' '}
          {deal.relatorio_fonte_em
            ? 'A transcrição já foi lida; o relatório fica pronto em até 1 hora. Quando ficar, aparece aqui o botão “Mensagem para o lead” e um aviso verde no Funil.'
            : deal.relatorio_erro && /insuficiente/i.test(deal.relatorio_erro)
              ? 'A transcrição do Gemini veio curta demais para gerar o relatório.'
              : 'O CRM lê a transcrição do Gemini cerca de 1h30 depois do início da reunião e gera o relatório em seguida.'}
        </div>
      )}
      {err && <div className="small late" style={{ marginTop: 4 }}>{err}</div>}
    </div>
  )
}

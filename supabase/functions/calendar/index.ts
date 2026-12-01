// Agenda Google das vendedoras (Google Workspace da empresa).
// Uma conta de serviço do Google com "delegação em todo o domínio" age em nome de cada vendedora,
// só com o escopo de eventos da agenda (calendar.events).
//
// Ações (body.action):
//   status  (admin)         → testa o acesso à agenda de cada vendedora cadastrada
//   slots   { seller_id, deal_id? } → próximos blocos com o título de disponibilidade (até 8)
//                             e, com deal_id, grava no negócio quais horários foram oferecidos
//   book    { deal_id, seller_id, event_id } → reserva o bloco: renomeia para "Vendedora | Consultoria | Nome",
//                             cria o Google Meet e preenche o Encontro confirmado do negócio
//   release { deal_id }     → desfaz a reserva: o bloco volta a ser "disponível" e o encontro é apagado
//   files   { deal_id }     → depois da reunião: lê os anexos que o Google Meet coloca no evento
//                             (gravação, transcrição, anotações do Gemini) e guarda os links no card
//   transfer { deal_id, from_seller_id, to_seller_id, dry_run? } → passa o encontro para outra vendedora no
//                             mesmo horário (acha também encontros marcados direto na agenda, pelo nome do lead)
//   continuar { deal_id, event_id? | date, time } → consultoria interrompida: marca a continuação com a mesma
//                             consultora e o MESMO link do Meet (num bloco livre dela ou num horário escolhido)
//   gravacao { deal_id }     → liga de novo a gravação/transcrição automática do Meet do encontro
//   resumo   { deal_id }     → lê as "Anotações do Gemini" da reunião (Resumo e Próximas etapas) para mandar ao lead
//                             (escopo documents.readonly na delegação; API do Google Docs ativada no projeto)
//
// Funil eSIS (30/11/2026): os blocos livres da demonstração na agenda do Diego se chamam "Demo eSIS"
// (o nome antigo "Demonstração eSIS" continua aceito) e, reservados, viram "Demo eSIS | Nome do lead",
// o mesmo padrão do agendamento pelo site (função esis-demo).
//
// Gravação automática: ao reservar (ou trocar de vendedora), a reunião do Meet já fica configurada para
// gravar, transcrever e fazer anotações sozinha quando começar (Google Meet REST API, escopo
// meetings.space.settings na delegação em todo o domínio). Se o Google recusar, a reserva vale do mesmo jeito.
//
// Blocos com etiqueta (rodadas com a Adriana): extendedProperties.private { ecrm_slot: 'tag', ecrm_titulo, ecrm_etiqueta?, ecrm_desc? }.
// ecrm_titulo = título do bloco livre (ex.: "Disponível para agendamento (Carmem e Adriana)");
// ecrm_etiqueta = como fica depois de reservado (ex.: "Carmem e Adriana (14:30h) | Nome do lead").
// ecrm_convidar = e-mail que entra como convidado só quando o lead é reservado (ex.: a Adriana nos horários
// do Diego e da Carmem) e sai quando a reserva é desfeita: na agenda dela só aparecem reuniões confirmadas.
// Ex.: "Carmem e Adriana (14:30h)" na agenda da Carmem com a Adriana convidada (mesmo evento = mesmo link do Meet),
// "Somente Adriana (15h)", "Diego e Adriana (17h)" (Diego convidado, conduz). Enquanto o título for o da etiqueta,
// o bloco é reservável; ao reservar vira "<etiqueta> | Nome do lead" e ao liberar volta à etiqueta.
//
// Secret: GOOGLE_SERVICE_ACCOUNT_JSON (o arquivo .json da conta de serviço, inteiro)
import { createClient } from 'npm:@supabase/supabase-js@2'
import { cors, json } from '../_shared/wa.ts'
import { levarArquivosParaSessao } from '../_shared/plat.ts'

const TZ = 'America/Sao_Paulo'
const PIPE_ESIS = 'a465af9b-4756-47d0-9de5-8990ebe32f50'
const ESIS_TITULO = 'Demo eSIS'
const ESIS_TITULO_ANTIGO = 'Demonstração eSIS'
const SCOPE = 'https://www.googleapis.com/auth/calendar.events'
const MEET_SCOPE = 'https://www.googleapis.com/auth/meetings.space.settings'
const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents.readonly'
const API = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'

type SA = { client_email: string; private_key: string; token_uri?: string }

function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function googleToken(sa: SA, subject: string, scope = SCOPE): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const aud = sa.token_uri || 'https://oauth2.googleapis.com/token'
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss: sa.client_email, sub: subject, scope, aud, iat: now, exp: now + 3600 }))}`
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned))
  const res = await fetch(aud, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${b64url(sig)}` }),
  })
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) {
    const e = String(data.error_description || data.error || res.status)
    if (/unauthorized_client/i.test(e) || /not authorized/i.test(e)) throw new Error('A conta de serviço ainda não foi autorizada no Google Workspace (delegação em todo o domínio).')
    if (/invalid_grant/i.test(e)) throw new Error(`O Google não reconheceu a agenda de ${subject}. Confira o e-mail da vendedora.`)
    throw new Error('Google: ' + e)
  }
  return data.access_token
}

async function gcal(token: string, path: string, init: RequestInit = {}) {
  const res = await fetch(API + path, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } })
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(res.status === 404 ? 'Evento não encontrado na agenda.' : 'Google Agenda: ' + (data?.error?.message || res.status))
  return data
}

/** Liga a gravação, a transcrição e as anotações automáticas da sala do Meet (quem age é a dona da reunião). */
async function gravarAutomatico(sa: SA, subject: string, link: string | null): Promise<{ ok: boolean; error?: string; anotacoes?: boolean }> {
  const code = String(link || '').match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i)?.[1]
  if (!code) return { ok: false, error: 'reunião sem link do Meet' }
  try {
    const tk = await googleToken(sa, subject, MEET_SCOPE)
    const h = { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' }
    const meet = async (ver: string, path: string, init: RequestInit = {}) => {
      const r = await fetch(`https://meet.googleapis.com/${ver}/${path}`, { ...init, headers: h })
      const d: any = await r.json().catch(() => ({}))
      return { ok: r.ok, d, err: d?.error?.message || String(r.status) }
    }
    let ver = 'v2'
    let sp = await meet(ver, `spaces/${code}`)
    if (!sp.ok) return { ok: false, error: 'Meet: ' + sp.err }
    const patch = (mask: string, cfg: unknown) => meet(ver, `${sp.d.name}?updateMask=${encodeURIComponent(mask)}`, { method: 'PATCH', body: JSON.stringify({ config: { artifactConfig: cfg } }) })
    const base = { recordingConfig: { autoRecordingGeneration: 'ON' }, transcriptionConfig: { autoTranscriptionGeneration: 'ON' } }
    const mask = 'config.artifactConfig.recordingConfig.autoRecordingGeneration,config.artifactConfig.transcriptionConfig.autoTranscriptionGeneration'
    let r = await patch(mask, base)
    if (!r.ok && /unknown name|invalid json|cannot find field|not found/i.test(r.err)) { ver = 'v2beta'; sp = await meet(ver, `spaces/${code}`); if (sp.ok) r = await patch(mask, base) }
    if (!r.ok) return { ok: false, error: 'Meet: ' + r.err }
    // anotações do Gemini: só se a conta tiver o Gemini; se não tiver, a gravação continua ligada
    const n = await patch('config.artifactConfig.smartNotesConfig.autoSmartNotesGeneration', { smartNotesConfig: { autoSmartNotesGeneration: 'ON' } })
    return { ok: true, anotacoes: n.ok }
  } catch (e) {
    const m = (e as Error).message
    return { ok: false, error: /não foi autorizada/.test(m) ? 'falta autorizar o escopo do Meet (meetings.space.settings) na delegação do Google Workspace' : m }
  }
}

// lead indicado (tag "indicação Geziel - para Diego ou Carmem", "indicação Cibele Crochi" ou origem "Indicação Geziel"):
// aparece no título e na descrição do encontro, para o consultor saber na agenda que é indicação
function indicacao(contact: any): string {
  const t = [...(Array.isArray(contact?.tags) ? contact.tags : []), contact?.source].map((x) => String(x ?? '').trim()).find((x) => /^indica[cç][aã]o\b/i.test(x))
  if (!t) return ''
  const quem = t.replace(/^indica[cç][aã]o\s*(de|do|da)?\s*/i, '').split(/\s+-\s+|\s+\(/)[0].trim()
  return quem ? `Indicação ${quem}` : 'Indicação'
}
const norm = (s = '') => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase().replace(/\s+/g, ' ')

function spParts(iso: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const auth = req.headers.get('Authorization') ?? ''
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const userClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } })
  const { data: { user } } = await userClient.auth.getUser()
  if (!user) return json({ error: 'Não autenticado' }, 401)
  const { data: me } = await admin.from('profiles').select('role, active').eq('id', user.id).single()
  if (!me?.active) return json({ error: 'Usuário inativo' }, 403)

  const raw = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON')
  let sa: SA | null = null
  try { sa = raw ? JSON.parse(raw) : null } catch { sa = null }
  if (!sa?.client_email || !sa?.private_key) return json({ ok: false, error: 'A agenda Google ainda não foi conectada (falta a chave da conta de serviço no Supabase).' })

  const b = await req.json().catch(() => ({}))
  const { data: settings } = await admin.from('org_settings').select('slot_title').eq('id', 1).single()
  // funil eSIS: a demonstração do sistema é com o Diego, nos blocos "Demo eSIS" da agenda dele
  let esis = false
  if (b.deal_id) { const { data: dp } = await admin.from('deals').select('pipeline_id').eq('id', String(b.deal_id)).maybeSingle(); esis = dp?.pipeline_id === PIPE_ESIS }
  const TITLE = esis ? ESIS_TITULO : (settings?.slot_title || 'DISPONÍVEL PARA AGENDAMENTO')
  const TIPO = esis ? ESIS_TITULO : 'Consultoria'
  // título do encontro reservado: no eSIS "Demo eSIS | Nome"; nas consultorias "Vendedora | Consultoria | Nome"
  const tituloReserva = (vendedora: string, nome: string) => esis ? `${ESIS_TITULO} | ${nome}` : `${vendedora} | ${TIPO} | ${nome}`

  // blocos reserváveis: o título de disponibilidade ou um bloco com etiqueta ainda sem lead
  const priv = (e: any) => e?.extendedProperties?.private ?? {}
  const ehDupla = (e: any) => priv(e).ecrm_slot === 'tag' && !!priv(e).ecrm_titulo
  const etiqueta = (e: any) => priv(e).ecrm_etiqueta || priv(e).ecrm_titulo
  const livre = (e: any) => norm(e?.summary) === norm(TITLE) || (esis && norm(e?.summary) === norm(ESIS_TITULO_ANTIGO)) || (ehDupla(e) && norm(e?.summary) === norm(priv(e).ecrm_titulo))
  // devolve o bloco à agenda como disponível (o de etiqueta mantém os convidados e volta ao título da etiqueta)
  // convidados do evento com quem acompanha (ecrm_convidar) incluído ou retirado
  const comConvidado = (ev: any, incluir: boolean) => {
    const quem = String(priv(ev).ecrm_convidar || '').toLowerCase()
    const outros = (ev?.attendees ?? []).filter((a: any) => String(a.email).toLowerCase() !== quem)
      .map((a: any) => ({ email: a.email, responseStatus: a.responseStatus, ...(a.optional ? { optional: true } : {}) }))
    if (!quem) return null
    return incluir ? [...outros, { email: quem, responseStatus: 'accepted' }] : outros
  }
  const liberar = async (tk: string, id: string, extra: Record<string, unknown> = {}) => {
    const ev = await gcal(tk, `/${encodeURIComponent(id)}`).catch(() => null)
    const sem = ev && ehDupla(ev) ? comConvidado(ev, false) : null
    const body = ev && ehDupla(ev)
      ? { summary: priv(ev).ecrm_titulo, description: '', conferenceData: null, ...(sem ? { attendees: sem } : {}) }
      : { summary: TITLE, description: '', conferenceData: null, ...extra }
    return gcal(tk, `/${encodeURIComponent(id)}?conferenceDataVersion=1&sendUpdates=none`, { method: 'PATCH', body: JSON.stringify(body) })
  }

  // Reunião que já começou NÃO volta a ficar disponível: o Meet anexa a gravação e as anotações no próprio evento
  // (às vezes horas depois). O evento fica como está na agenda e entra no histórico do card (reunioes_anteriores),
  // para o CRM continuar juntando os arquivos de todas as partes da consultoria. Só horário futuro é liberado.
  const jaComecou = (ev: any) => !!ev?.start?.dateTime && Date.now() >= new Date(ev.start.dateTime).getTime() - 5 * 60_000
  const guardarOuLiberar = async (tk: string, dealId: string, sellerId: string | null, eventId: string, extra: Record<string, unknown> = {}) => {
    const ev = await gcal(tk, `/${encodeURIComponent(eventId)}`).catch(() => null)
    if (ev && jaComecou(ev)) {
      const { data } = await admin.from('deals').select('reunioes_anteriores').eq('id', dealId).single()
      const lista: any[] = Array.isArray(data?.reunioes_anteriores) ? data.reunioes_anteriores : []
      if (!lista.some((r) => r?.event_id === eventId)) lista.push({ event_id: eventId, seller_id: sellerId, ...spParts(ev.start.dateTime), guardado_em: new Date().toISOString() })
      await admin.from('deals').update({ reunioes_anteriores: lista }).eq('id', dealId)
      return { guardado: true }
    }
    await liberar(tk, eventId, extra)
    return { guardado: false }
  }

  const seller = async (id: string) => {
    const { data } = await admin.from('calendar_sellers').select('id, name, email, active').eq('id', id).maybeSingle()
    if (!data?.active) throw new Error('Vendedora não encontrada ou inativa.')
    return data
  }
  // O negócio precisa ser visível para quem pede (regras de acesso do banco).
  const dealFor = async (id: string) => {
    const { data } = await userClient.from('deals').select('id, title, seller_id, calendar_event_id, meeting_date, meeting_time, reunioes_anteriores, contact:contacts(name, phone, wa_id, tags, source)').eq('id', id).maybeSingle()
    if (!data) throw new Error('Negócio não encontrado.')
    return data as any
  }

  try {
    if (b.action === 'status') {
      if (me.role !== 'admin') return json({ error: 'Apenas administradores' }, 403)
      const { data: list } = await admin.from('calendar_sellers').select('id, name, email').eq('active', true).order('position')
      const out = []
      for (const s of list ?? []) {
        try {
          const tk = await googleToken(sa, s.email)
          const r = await gcal(tk, `?singleEvents=true&orderBy=startTime&maxResults=50&timeMin=${encodeURIComponent(new Date().toISOString())}&q=${encodeURIComponent(TITLE)}`)
          out.push({ name: s.name, email: s.email, ok: true, free: (r.items ?? []).filter((e: any) => norm(e.summary) === norm(TITLE)).length })
        } catch (e) { out.push({ name: s.name, email: s.email, ok: false, error: (e as Error).message }) }
      }
      return json({ ok: true, service_account: sa.client_email, sellers: out })
    }

    if (b.action === 'slots') {
      const s = await seller(b.seller_id)
      const tk = await googleToken(sa, s.email)
      const from = new Date(Date.now() + 30 * 60_000).toISOString()
      const to = new Date(Date.now() + 30 * 86_400_000).toISOString()
      const faixa = `?singleEvents=true&orderBy=startTime&maxResults=100&timeMin=${encodeURIComponent(from)}&timeMax=${encodeURIComponent(to)}`
      const r = await gcal(tk, `${faixa}&q=${encodeURIComponent(TITLE)}`)
      const rAntigo = esis ? await gcal(tk, `${faixa}&q=${encodeURIComponent(ESIS_TITULO_ANTIGO)}`).catch(() => ({ items: [] })) : { items: [] }
      const rd = await gcal(tk, `${faixa}&privateExtendedProperty=${encodeURIComponent('ecrm_slot=tag')}`).catch(() => ({ items: [] }))
      // a busca por texto também acha os blocos com etiqueta ("Disponível para agendamento (…)"): um por evento
      const slots = [...new Map([...(r.items ?? []), ...(rAntigo.items ?? []), ...(rd.items ?? [])].map((e: any) => [e.id, e])).values()]
        .filter((e: any) => livre(e) && e.start?.dateTime && e.status !== 'cancelled')
        .sort((a: any, b: any) => new Date(a.start.dateTime).getTime() - new Date(b.start.dateTime).getTime())
        .slice(0, 8)
        .map((e: any) => ({ event_id: e.id, seller_id: s.id, start: e.start.dateTime, end: e.end?.dateTime, ...spParts(e.start.dateTime), ...(ehDupla(e) ? { com: etiqueta(e) } : {}) }))
      if (b.deal_id && Array.isArray(b.offer)) {
        // grava os horários oferecidos ao lead (para reservar depois com um clique)
        await dealFor(b.deal_id)
        const offered = slots.filter((x: any) => b.offer.includes(x.event_id))
        await admin.from('deals').update({ seller_id: s.id, offered_slots: offered }).eq('id', b.deal_id)
      }
      return json({ ok: true, seller: s.name, slots })
    }

    if (b.action === 'offer') {
      // só grava a escolha dos horários oferecidos (sem consultar o Google de novo)
      await dealFor(b.deal_id)
      const offered = (Array.isArray(b.slots) ? b.slots : []).slice(0, 4).map((x: any) => ({ event_id: String(x.event_id), seller_id: String(x.seller_id), start: String(x.start), end: x.end ? String(x.end) : null, date: String(x.date), time: String(x.time), ...(x.com ? { com: String(x.com) } : {}) }))
      await admin.from('deals').update({ seller_id: offered[0]?.seller_id ?? null, offered_slots: offered }).eq('id', b.deal_id)
      return json({ ok: true })
    }

    if (b.action === 'book') {
      const deal = await dealFor(b.deal_id)
      const s = await seller(b.seller_id)
      const tk = await googleToken(sa, s.email)
      // se o negócio já tinha outro horário reservado, libera o anterior
      if (deal.calendar_event_id && deal.calendar_event_id !== b.event_id && deal.seller_id) {
        try {
          const old = await seller(deal.seller_id)
          const tkOld = old.email === s.email ? tk : await googleToken(sa, old.email)
          await guardarOuLiberar(tkOld, deal.id, deal.seller_id, deal.calendar_event_id)
        } catch { /* o anterior pode ter sido apagado na agenda; segue */ }
      }
      const ev = await gcal(tk, `/${encodeURIComponent(b.event_id)}`)
      if (!livre(ev) && ev.id !== deal.calendar_event_id) return json({ ok: false, error: 'Esse horário já foi reservado por outra pessoa. Busque os horários de novo.' })
      const nome = deal.contact?.name || deal.title
      const fone = deal.contact?.wa_id ? '+' + deal.contact.wa_id : (deal.contact?.phone || '')
      const dupla = ehDupla(ev)
      const ind = indicacao(deal.contact)
      const convidados = dupla ? comConvidado(ev, true) : null
      const patched = await gcal(tk, `/${encodeURIComponent(b.event_id)}?conferenceDataVersion=1&sendUpdates=none`, {
        method: 'PATCH',
        body: JSON.stringify({
          summary: (dupla ? `${etiqueta(ev)} | ${nome}` : tituloReserva(s.name, nome)) + (ind ? ` | ⭐ ${ind}` : ''),
          description: `Lead: ${nome}\nWhatsApp: ${fone}${ind ? `\n⭐ ${ind}` : ''}\nAgendado pelo eCRM (https://ecrm.digital)`,
          ...(convidados ? { attendees: convidados } : {}),
          // sala do Meet própria para cada lead: só reaproveita a do evento quando é o mesmo encontro deste negócio
          // (blocos repetidos criados com Meet compartilham a mesma sala entre todas as semanas)
          conferenceData: ev.id === deal.calendar_event_id && ev.conferenceData?.entryPoints?.length ? ev.conferenceData : { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } },
        }),
      })
      const link = patched.hangoutLink || patched.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === 'video')?.uri || null
      const when = spParts(patched.start.dateTime)
      await admin.from('deals').update({ seller_id: s.id, calendar_event_id: patched.id, meeting_date: when.date, meeting_time: when.time, meeting_link: link }).eq('id', deal.id)
      const gravacao = await gravarAutomatico(sa, s.email, link)
      if (!gravacao.ok) console.warn('calendar gravacao', gravacao.error)
      return json({ ok: true, date: when.date, time: when.time, link, seller: dupla ? `${s.name} · ${etiqueta(ev)}` : s.name, gravacao })
    }

    if (b.action === 'release') {
      const deal = await dealFor(b.deal_id)
      if (deal.calendar_event_id && deal.seller_id) {
        const s = await seller(deal.seller_id)
        const tk = await googleToken(sa, s.email)
        await guardarOuLiberar(tk, deal.id, deal.seller_id, deal.calendar_event_id)
      }
      await admin.from('deals').update({ calendar_event_id: null, meeting_date: null, meeting_time: null, meeting_link: null }).eq('id', deal.id)
      return json({ ok: true })
    }

    if (b.action === 'files') {
      const deal = await dealFor(b.deal_id)
      const nome = deal.contact?.name || deal.title
      // 1) o evento reservado pelo CRM, na agenda da vendedora
      let ev: any = null
      if (deal.calendar_event_id && deal.seller_id) {
        const s = await seller(deal.seller_id).catch(() => null)
        if (s) ev = await gcal(await googleToken(sa, s.email), `/${encodeURIComponent(deal.calendar_event_id)}`).catch(() => null)
      }
      // 2) encontro marcado direto na agenda: procura pelo nome do lead no dia da reunião, em todas as vendedoras
      if (!ev && deal.meeting_date) {
        const words = norm(nome).split(' ').filter((w) => w.length > 2)
        const key = (w: string) => w.replace(/Z/g, 'S')
        const ini = new Date(`${deal.meeting_date}T00:00:00-03:00`).toISOString()
        const fim = new Date(`${deal.meeting_date}T23:59:59-03:00`).toISOString()
        const { data: list } = await admin.from('calendar_sellers').select('id, email').eq('active', true)
        for (const s of list ?? []) {
          const r = await gcal(await googleToken(sa, s.email), `?singleEvents=true&timeMin=${encodeURIComponent(ini)}&timeMax=${encodeURIComponent(fim)}`).catch(() => null)
          ev = (r?.items ?? []).find((e: any) => e.status !== 'cancelled' && norm(e.summary) !== norm(TITLE)
            && words.filter((w) => key(norm(`${e.summary} ${e.description ?? ''}`)).includes(key(w))).length >= Math.min(2, words.length))
          if (ev) break
        }
      }
      const tipo = (a: any) => /^video\//.test(a.mimeType || '') ? 'gravacao'
        : /transcri/i.test(a.title || '') ? 'transcricao'
        : /anota|notes|gemini/i.test(a.title || '') ? 'anotacoes' : 'arquivo'
      const mapa = (e: any) => (e?.attachments ?? []).map((a: any) => ({ kind: tipo(a), title: a.title || 'Arquivo', url: a.fileUrl, mime: a.mimeType || null, ...(e?.start?.dateTime ? { reuniao: spParts(e.start.dateTime).date } : {}) }))
      // partes anteriores da consultoria (reunião que começou e foi remarcada): os arquivos delas ficam no card também
      const antigos: any[] = []
      for (const r of Array.isArray(deal.reunioes_anteriores) ? deal.reunioes_anteriores : []) {
        if (!r?.event_id || r.event_id === ev?.id) continue
        const s = r.seller_id ? await seller(r.seller_id).catch(() => null) : null
        if (!s) continue
        const e = await gcal(await googleToken(sa, s.email), `/${encodeURIComponent(r.event_id)}`).catch(() => null)
        if (e) antigos.push(...mapa(e))
      }
      if (!ev && !antigos.length) {
        await admin.from('deals').update({ meeting_files_checked_at: new Date().toISOString() }).eq('id', deal.id)
        return json({ ok: true, files: [], found_event: false })
      }
      const vistos = new Set<string>()
      const files = [...antigos, ...mapa(ev)].filter((f: any) => f.url && !vistos.has(f.url) && vistos.add(f.url))
      await admin.from('deals').update({ meeting_files: files, meeting_files_checked_at: new Date().toISOString() }).eq('id', deal.id)
      // gravação e transcrição entram também no registro da sessão 1:1 (e no Essência Plat, se já registrada)
      const sessao = await levarArquivosParaSessao(admin, deal.id, files)
      return json({ ok: true, files, found_event: true, sessao_atualizada: sessao.atualizado })
    }

    if (b.action === 'transfer') {
      // Passa o encontro para outra vendedora no MESMO horário.
      // Acha o evento pelo calendar_event_id do negócio ou, se foi marcado direto na agenda, pelo nome do lead.
      const deal = await dealFor(b.deal_id)
      const fromId = b.from_seller_id || deal.seller_id
      if (!fromId) return json({ ok: false, error: 'Não sei em qual agenda o encontro está.' })
      const from = await seller(fromId)
      const to = await seller(b.to_seller_id)
      if (from.id === to.id) return json({ ok: false, error: 'O encontro já está na agenda dessa vendedora.' })
      const tkFrom = await googleToken(sa, from.email)
      const nome = deal.contact?.name || deal.title
      let ev: any = null
      if (deal.calendar_event_id && deal.seller_id === from.id) ev = await gcal(tkFrom, `/${encodeURIComponent(deal.calendar_event_id)}`).catch(() => null)
      if (!ev) {
        const words = norm(nome).split(' ').filter((w) => w.length > 2)
        const key = (w: string) => w.replace(/Z/g, 'S') // Luiz / Luis
        const r = await gcal(tkFrom, `?singleEvents=true&orderBy=startTime&maxResults=250&timeMin=${encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString())}&timeMax=${encodeURIComponent(new Date(Date.now() + 90 * 86_400_000).toISOString())}`)
        const found = (r.items ?? []).filter((e: any) => e.status !== 'cancelled' && e.start?.dateTime && norm(e.summary) !== norm(TITLE)
          && words.filter((w) => key(norm(`${e.summary} ${e.description ?? ''}`)).includes(key(w))).length >= Math.min(2, words.length))
        if (!found.length) return json({ ok: false, error: `Não achei o encontro de ${nome} na agenda de ${from.name}.` })
        if (found.length > 1) return json({ ok: false, error: 'Achei mais de um encontro com esse nome.', candidates: found.map((e: any) => ({ id: e.id, summary: e.summary, ...spParts(e.start.dateTime) })) })
        ev = found[0]
      }
      const when = spParts(ev.start.dateTime)
      if (b.dry_run) return json({ ok: true, dry_run: true, from: from.name, to: to.name, event: { id: ev.id, summary: ev.summary, ...when, end: ev.end?.dateTime } })

      const tkTo = await googleToken(sa, to.email)
      const fone = deal.contact?.wa_id ? '+' + deal.contact.wa_id : (deal.contact?.phone || '')
      const ind = indicacao(deal.contact)
      const body = {
        summary: tituloReserva(to.name, nome) + (ind ? ` | ⭐ ${ind}` : ''),
        description: `Lead: ${nome}\nWhatsApp: ${fone}${ind ? `\n⭐ ${ind}` : ''}\nAgendado pelo eCRM (https://ecrm.digital)`,
      }
      // usa o bloco "disponível" da nova vendedora que começa no mesmo horário; se não tiver, cria o evento
      const r2 = await gcal(tkTo, `?singleEvents=true&timeMin=${encodeURIComponent(new Date(new Date(ev.start.dateTime).getTime() - 60_000).toISOString())}&timeMax=${encodeURIComponent(new Date(new Date(ev.start.dateTime).getTime() + 60_000).toISOString())}`)
      const same = (r2.items ?? []).find((e: any) => livre(e) && e.start?.dateTime && new Date(e.start.dateTime).getTime() === new Date(ev.start.dateTime).getTime())
      const conf = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } }
      // convidados do evento antigo (ex.: e-mail do lead) vão junto, sem a vendedora anterior
      const guests = (ev.attendees ?? []).filter((a: any) => !a.self && !a.organizer && norm(a.email) !== norm(from.email)).map((a: any) => ({ email: a.email }))
      const extra = guests.length ? { attendees: guests } : {}
      const created = same
        ? await gcal(tkTo, `/${encodeURIComponent(same.id)}?conferenceDataVersion=1&sendUpdates=none`, { method: 'PATCH', body: JSON.stringify({ ...body, ...extra, conferenceData: conf }) })
        : await gcal(tkTo, `?conferenceDataVersion=1&sendUpdates=none`, { method: 'POST', body: JSON.stringify({ ...body, ...extra, start: ev.start, end: ev.end, conferenceData: conf }) })

      // a agenda antiga: o horário volta a ficar disponível
      await guardarOuLiberar(tkFrom, deal.id, from.id, ev.id, guests.length ? { attendees: [] } : {})

      const link = created.hangoutLink || created.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === 'video')?.uri || null
      await admin.from('deals').update({ seller_id: to.id, calendar_event_id: created.id, meeting_date: when.date, meeting_time: when.time, meeting_link: link }).eq('id', deal.id)
      const gravacao = await gravarAutomatico(sa, to.email, link)
      if (!gravacao.ok) console.warn('calendar gravacao', gravacao.error)
      return json({ ok: true, from: from.name, to: to.name, date: when.date, time: when.time, link, reused_free_slot: !!same, gravacao })
    }

    if (b.action === 'continuar') {
      // Consultoria interrompida (o lead precisou sair no meio): marca a CONTINUAÇÃO com a mesma consultora e o
      // mesmo link do Meet. A 1ª parte fica na agenda como está (com gravação e anotações) e entra no histórico do
      // card (reunioes_anteriores); a continuação é um evento novo na agenda da consultora, num bloco livre dela
      // (event_id) ou num horário escolhido à mão (date + time), com a mesma sala do Meet.
      const deal = await dealFor(b.deal_id)
      if (!deal.calendar_event_id || !deal.seller_id) return json({ ok: false, error: 'Este card não tem consultoria reservada pelo CRM na agenda.' })
      const s = await seller(deal.seller_id)
      const tk = await googleToken(sa, s.email)
      const orig = await gcal(tk, `/${encodeURIComponent(deal.calendar_event_id)}`)
      if (!jaComecou(orig)) return json({ ok: false, error: 'A consultoria ainda não começou. Para mudar o horário, use "Desfazer reserva" e reserve outro.' })
      const cd = orig.conferenceData
      if (!cd?.conferenceId || !cd?.entryPoints?.length) return json({ ok: false, error: 'A 1ª parte não tem link do Meet para reaproveitar.' })
      const conf = { conferenceId: cd.conferenceId, conferenceSolution: cd.conferenceSolution, entryPoints: cd.entryPoints }
      const linkOrig = orig.hangoutLink || cd.entryPoints.find((p: any) => p.entryPointType === 'video')?.uri || null
      const nome = deal.contact?.name || deal.title
      const fone = deal.contact?.wa_id ? '+' + deal.contact.wa_id : (deal.contact?.phone || '')
      const ind = indicacao(deal.contact)
      const anteriores: any[] = Array.isArray(deal.reunioes_anteriores) ? [...deal.reunioes_anteriores] : []
      const p1 = spParts(orig.start.dateTime)
      const parte = anteriores.filter((r) => r?.event_id !== orig.id).length + 2
      const descricao = `Lead: ${nome}\nWhatsApp: ${fone}${ind ? `\n⭐ ${ind}` : ''}\nContinuação da consultoria de ${p1.date.split('-').reverse().join('/')} (parte ${parte}), no mesmo link do Meet.\nAgendado pelo eCRM (https://ecrm.digital)`
      // convidados da 1ª parte (ex.: quem acompanha a consultora) vão junto
      const guests = (orig.attendees ?? []).filter((a: any) => !a.self && !a.organizer).map((a: any) => ({ email: a.email, responseStatus: a.responseStatus || 'needsAction' }))
      let criado: any
      if (b.event_id) {
        const ev = await gcal(tk, `/${encodeURIComponent(b.event_id)}`)
        if (!livre(ev)) return json({ ok: false, error: 'Esse horário já foi reservado. Busque os horários de novo.' })
        const dupla = ehDupla(ev)
        const conv = dupla ? (comConvidado(ev, true) ?? []) : []
        const todos = [...new Map([...conv, ...guests].map((a: any) => [String(a.email).toLowerCase(), a])).values()]
        criado = await gcal(tk, `/${encodeURIComponent(b.event_id)}?conferenceDataVersion=1&sendUpdates=none`, {
          method: 'PATCH',
          body: JSON.stringify({
            summary: (dupla ? `${etiqueta(ev)} | ${nome} (continuação)` : tituloReserva(s.name, nome) + ' (continuação)') + (ind ? ` | ⭐ ${ind}` : ''),
            description: descricao, conferenceData: conf, ...(todos.length ? { attendees: todos } : {}),
          }),
        })
      } else {
        const date = String(b.date ?? ''), time = String(b.time ?? '').slice(0, 5)
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) return json({ ok: false, error: 'Escolha o dia e a hora da continuação.' })
        const ini = new Date(`${date}T${time}:00-03:00`)
        if (ini.getTime() < Date.now() + 5 * 60_000) return json({ ok: false, error: 'Escolha um horário no futuro.' })
        // mesma duração da 1ª parte (sem ela, 1 hora)
        const dur = orig.end?.dateTime ? Math.max(30 * 60_000, new Date(orig.end.dateTime).getTime() - new Date(orig.start.dateTime).getTime()) : 60 * 60_000
        criado = await gcal(tk, `?conferenceDataVersion=1&sendUpdates=none`, {
          method: 'POST',
          body: JSON.stringify({
            summary: tituloReserva(s.name, nome) + ' (continuação)' + (ind ? ` | ⭐ ${ind}` : ''),
            description: descricao, conferenceData: conf,
            start: { dateTime: ini.toISOString(), timeZone: TZ }, end: { dateTime: new Date(ini.getTime() + dur).toISOString(), timeZone: TZ },
            ...(guests.length ? { attendees: guests } : {}),
          }),
        })
      }
      // a 1ª parte entra no histórico do card: o CRM continua juntando a gravação e as anotações dela
      if (!anteriores.some((r) => r?.event_id === orig.id)) anteriores.push({ event_id: orig.id, seller_id: s.id, ...p1, guardado_em: new Date().toISOString(), continuada: true })
      const link = criado.hangoutLink || criado.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === 'video')?.uri || linkOrig
      const when = spParts(criado.start.dateTime)
      await admin.from('deals').update({ calendar_event_id: criado.id, meeting_date: when.date, meeting_time: when.time, meeting_link: link, reunioes_anteriores: anteriores }).eq('id', deal.id)
      await admin.from('activities').insert({
        type: 'note', title: `Consultoria interrompida: continuação marcada para ${when.date.split('-').reverse().join('/')} às ${when.time} com ${s.name}`,
        description: `1ª parte em ${p1.date.split('-').reverse().join('/')} às ${p1.time}. Mesmo link do Meet: ${link ?? '—'}`,
        deal_id: deal.id, done: true, done_at: new Date().toISOString(), created_by: user.id, assigned_to: user.id,
      })
      const gravacao = await gravarAutomatico(sa, s.email, link)
      if (!gravacao.ok) console.warn('calendar gravacao', gravacao.error)
      return json({ ok: true, date: when.date, time: when.time, link, seller: s.name, mesmo_link: !!link && link === linkOrig, gravacao })
    }

    if (b.action === 'resumo') {
      // Resumo da reunião para mandar ao lead: lê o documento "Anotações do Gemini" anexado ao evento
      // (na conta da consultora, escopo documents.readonly) e devolve as seções Resumo e Próximas etapas.
      const deal = await dealFor(b.deal_id)
      const { data: d2 } = await admin.from('deals').select('seller_id, meeting_files').eq('id', deal.id).single()
      const doc = (Array.isArray(d2?.meeting_files) ? d2.meeting_files : []).find((f: any) => f?.kind === 'anotacoes' && f?.url)
      const docId = String(doc?.url ?? '').match(/\/document\/d\/([\w-]+)/)?.[1]
      if (!docId) return json({ ok: false, error: 'O resumo do Gemini ainda não apareceu no evento da reunião. Clique em "Buscar na agenda" daqui a alguns minutos.' })
      if (!d2?.seller_id) return json({ ok: false, error: 'O encontro não tem consultora.' })
      const s = await seller(d2.seller_id)
      let tk: string
      try { tk = await googleToken(sa, s.email, DOCS_SCOPE) } catch (e) {
        const m = (e as Error).message
        return json({ ok: false, error: /não foi autorizada/.test(m) ? 'Falta autorizar a leitura dos documentos (escopo documents.readonly) na delegação do Google Workspace.' : m })
      }
      const res = await fetch(`https://docs.googleapis.com/v1/documents/${docId}`, { headers: { Authorization: `Bearer ${tk}` } })
      const data: any = await res.json().catch(() => ({}))
      if (!res.ok) return json({ ok: false, error: 'Google Docs: ' + (data?.error?.message || res.status) })
      // texto do documento, parágrafo por parágrafo: negrito vira *texto* (WhatsApp), quebra de linha interna vira \n,
      // listas viram "• " e os links de minutagem do Gemini, como (00:05:37), saem
      const linhas: string[] = []
      for (const el of data?.body?.content ?? []) {
        const p = el.paragraph
        if (!p) continue
        const t = (p.elements ?? []).map((x: any) => {
          const c = String(x.textRun?.content ?? '').replace(/\u000b/g, '\n')
          const nu = c.trim()
          if (!nu) return c
          return x.textRun?.textStyle?.bold && !/^#|^\d{2}:\d{2}/.test(nu) ? c.replace(nu, `*${nu}*`) : c
        }).join('').replace(/\s*\(\d{2}:\d{2}:\d{2}\)/g, '').replace(/[ \t]+\n/g, '\n').trim()
        if (t) linhas.push((p.bullet ? '• ' : '') + t)
      }
      const sem = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\*/g, '').trim().toLowerCase()
      const idx = (re: RegExp, from = 0) => linhas.findIndex((l, i) => i >= from && re.test(sem(l)) && l.length < 60)
      const iResumo = idx(/^resumo$|^summary$/)
      const iDetalhes = idx(/^detalhes$|^details$/, iResumo + 1)
      const iEtapas = idx(/^proximas etapas|^next steps|^proximos passos/)
      const fimEtapas = (() => { const j = linhas.findIndex((l, i) => i > iEtapas && /revise as anotacoes|voce deve revisar|gemini pode cometer|transcricao$|^transcript/.test(sem(l))); return j < 0 ? linhas.length : j })()
      const resumo = iResumo >= 0 ? linhas.slice(iResumo + 1, iDetalhes > iResumo ? iDetalhes : (iEtapas > iResumo ? iEtapas : linhas.length)).join('\n\n') : ''
      const etapas = iEtapas >= 0 ? linhas.slice(iEtapas + 1, fimEtapas).join('\n') : ''
      return json({ ok: true, resumo: resumo.slice(0, 3000), etapas: etapas.slice(0, 1500), doc_url: doc.url, texto: resumo || etapas ? '' : linhas.join('\n').slice(0, 3000) })
    }

    if (b.action === 'gravacao') {
      const deal = await dealFor(b.deal_id)
      const { data: d2 } = await admin.from('deals').select('meeting_link, seller_id').eq('id', deal.id).single()
      if (!d2?.seller_id || !d2?.meeting_link) return json({ ok: false, error: 'O encontro não tem vendedora ou link do Meet.' })
      const s = await seller(d2.seller_id)
      const gravacao = await gravarAutomatico(sa, s.email, d2.meeting_link)
      return json({ ok: gravacao.ok, error: gravacao.error, gravacao })
    }

    return json({ ok: false, error: 'Ação desconhecida' }, 400)
  } catch (e) {
    console.error('calendar', b.action, (e as Error).message)
    return json({ ok: false, error: (e as Error).message })
  }
})

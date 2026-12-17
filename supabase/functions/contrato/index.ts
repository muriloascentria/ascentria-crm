// Contrato da Mentoria Essência a partir do card do lead.
//
// Ações (body.action):
//   gerar    { deal_id, dados } → copia o modelo (Google Docs) para o Drive da vendedora, troca os campos
//                                {{...}} pelos dados do lead (valores também por extenso), tira o destaque
//                                amarelo dos campos e guarda o link no card.
//                                Com AUTENTIQUE_TOKEN: gera o PDF e envia para assinatura na Autentique
//                                (Murilo + lead, por e-mail); a Autentique avisa o CRM pela função autentique-webhook.
//   status   { deal_id }        → consulta na Autentique quem já assinou (se o aviso não tiver chegado)
//   assinado { deal_id }        → marca o contrato como assinado à mão e leva o link para o registro da sessão
//                                (e para o "Link do contrato" no Essência Plat, se a sessão já estiver lá).
//
// Sem AUTENTIQUE_TOKEN, as assinaturas são pedidas à mão no Google Docs (Ferramentas → Assinatura eletrônica).
//
// Conta de serviço do Google (a mesma da agenda), com delegação em todo o domínio e os escopos
// drive + documents. Secret: GOOGLE_SERVICE_ACCOUNT_JSON
import { createClient } from 'npm:@supabase/supabase-js@2'
import { cors, json } from '../_shared/wa.ts'
import { platClient } from '../_shared/plat.ts'
import { aplicarAndamento, apagarDocumento, autentiqueOn, buscarDocumento, criarDocumento, resumo } from '../_shared/autentique.ts'
import { arquivarContrato } from '../_shared/arquivar.ts'

const SCOPES = 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/documents'
const DRIVE = 'https://www.googleapis.com/drive/v3/files'
const DOCS = 'https://docs.googleapis.com/v1/documents'
const PASTA = 'Contratos eCRM'
const PIPE_ESIS = 'a465af9b-4756-47d0-9de5-8990ebe32f50' // funil eSIS
const ESIS_MODELO = '1sLhcV734QXzgwXUoxs6RwkCE29ME1sYKKUd6iToAZls' // Modelo eCRM - Contrato de Licença de Uso eSIS (campos automáticos)

type SA = { client_email: string; private_key: string; token_uri?: string }

function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function googleToken(sa: SA, subject: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const aud = sa.token_uri || 'https://oauth2.googleapis.com/token'
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iss: sa.client_email, sub: subject, scope: SCOPES, aud, iat: now, exp: now + 3600 }))}`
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
    if (/unauthorized_client|not authorized/i.test(e)) throw new Error('O Google ainda não liberou o Drive para o CRM. No admin.google.com, a delegação da conta de serviço precisa dos escopos drive e documents (além de calendar.events).')
    if (/invalid_grant/i.test(e)) throw new Error(`O Google não reconheceu a conta ${subject}.`)
    throw new Error('Google: ' + e)
  }
  return data.access_token
}

async function g(token: string, url: string, init: RequestInit = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } })
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok) { const err: any = new Error(data?.error?.message || `Google ${res.status}`); err.status = res.status; throw err }
  return data
}

// ---------- números por extenso (pt-BR) ----------
const UN = ['zero', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez', 'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove']
const DZ = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa']
const CT = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos', 'setecentos', 'oitocentos', 'novecentos']
function ate999(n: number): string {
  if (n === 0) return ''
  if (n === 100) return 'cem'
  const c = Math.floor(n / 100), r = n % 100, p: string[] = []
  if (c) p.push(CT[c])
  if (r) p.push(r < 20 ? UN[r] : DZ[Math.floor(r / 10)] + (r % 10 ? ' e ' + UN[r % 10] : ''))
  return p.join(' e ')
}
export function extenso(n: number): string {
  n = Math.floor(Math.abs(n))
  if (n === 0) return 'zero'
  const grupos = [['', ''], ['mil', 'mil'], ['milhão', 'milhões'], ['bilhão', 'bilhões']]
  const partes: { txt: string; v: number }[] = []
  let i = 0
  while (n > 0 && i < grupos.length) {
    const v = n % 1000
    if (v) {
      const nome = i === 0 ? '' : i === 1 ? 'mil' : (v === 1 ? grupos[i][0] : grupos[i][1])
      const num = i === 1 && v === 1 ? '' : ate999(v)
      partes.unshift({ txt: [num, nome].filter(Boolean).join(' '), v })
    }
    n = Math.floor(n / 1000); i++
  }
  // "e" antes do último grupo quando ele é < 100 ou centena redonda (ex.: mil e quinhentos, dois mil e vinte)
  return partes.map((p, k) => (k > 0 && k === partes.length - 1 && (p.v < 100 || p.v % 100 === 0) ? 'e ' : '') + p.txt).join(' ').replace(/\s+/g, ' ').trim()
}
function reaisExtenso(v: number): string {
  const inteiro = Math.floor(v + 1e-9), cent = Math.round((v - inteiro) * 100)
  const p: string[] = []
  if (inteiro) p.push(`${extenso(inteiro)}${inteiro % 1000000 === 0 && inteiro >= 1000000 ? ' de' : ''} ${inteiro === 1 ? 'real' : 'reais'}`)
  if (cent) p.push(`${extenso(cent)} ${cent === 1 ? 'centavo' : 'centavos'}`)
  return p.length ? p.join(' e ') : 'zero reais'
}
function valorNum(t: unknown): number | null {
  let s = String(t ?? '').replace(/[^\d,.-]/g, '')
  if (!s) return null
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.')
  else if ((s.match(/\./g) ?? []).length > 1 || /\.\d{3}$/.test(s)) s = s.replace(/\./g, '')
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}
const brl = (v: number) => 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const dataExtenso = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return `${String(d).padStart(2, '0')} de ${MESES[m - 1]} de ${y}` }
const mesAno = (ym: string) => { const [y, m] = ym.split('-').map(Number); const n = MESES[m - 1] ?? ''; return `${n.charAt(0).toUpperCase()}${n.slice(1)} de ${y}` }
const txt = (v: unknown, max = 500) => String(v ?? '').trim().slice(0, max)

// ---------- cláusulas incluídas em todo contrato gerado ----------
export const GARANTIA = [
  { rotulo: '12.5. Garantia de entrega.', texto: ' O CONTRATADO garante que todas as entregas apresentadas ao CONTRATANTE na Consultoria Gratuita que deu origem a esta contratação, tais como o sistema tecnológico, os encontros, os conteúdos, os materiais e o suporte, serão efetivamente cumpridas e disponibilizadas dentro dos 12 (doze) meses de vigência da Mentoria.' },
  { rotulo: '12.6.', texto: ' A garantia de entrega refere-se ao cumprimento das entregas da Mentoria e não a resultados financeiros. Metas, exemplos e projeções de faturamento mencionados na Consultoria Gratuita têm caráter ilustrativo, nos termos das cláusulas 12.1 a 12.4.' },
  { rotulo: '12.7.', texto: ' Caso alguma das entregas apresentadas não seja cumprida dentro do prazo de vigência, o CONTRATANTE terá direito ao reembolso integral dos valores pagos, mediante solicitação por escrito pelos canais oficiais do CONTRATADO.' },
]
// renovação e upgrade (Murilo, 17/12/2026): a garantia se refere à proposta de renovação/upgrade, não à Consultoria Gratuita
export const TIPOS_CONTRATO: Record<string, { titulo: string; nome: string; proposta: string }> = {
  renovacao: { titulo: 'CONTRATO DE RENOVAÇÃO', nome: 'Contrato de Renovação', proposta: 'na proposta de renovação' },
  upgrade: { titulo: 'CONTRATO DE UPGRADE', nome: 'Contrato de Upgrade', proposta: 'na proposta de upgrade' },
}
const garantiaDo = (tipo: string) => {
  const t = TIPOS_CONTRATO[tipo]
  if (!t) return GARANTIA
  return [
    { rotulo: '12.5. Garantia de entrega.', texto: ` O CONTRATADO garante que todas as entregas apresentadas ao CONTRATANTE ${t.proposta} que deu origem a esta contratação, tais como o sistema tecnológico, os encontros, os conteúdos, os materiais e o suporte, serão efetivamente cumpridas e disponibilizadas dentro dos 12 (doze) meses de vigência deste contrato.` },
    { rotulo: '12.6.', texto: ` A garantia de entrega refere-se ao cumprimento das entregas da Mentoria e não a resultados financeiros. Metas, exemplos e projeções de faturamento mencionados ${t.proposta} têm caráter ilustrativo, nos termos das cláusulas 12.1 a 12.4.` },
    GARANTIA[2],
  ]
}

/**
 * Acrescenta ao contrato (depois de trocar os campos):
 *  - a garantia de entrega, logo depois do parágrafo 12.4;
 *  - a cláusula especial (se preenchida) como seção "20. DA CLÁUSULA ESPECIAL", antes de "E, por estarem de acordo".
 * Se o modelo mudar e o parágrafo de referência não for achado, a garantia entra antes das assinaturas.
 */
async function inserirClausulas(tk: string, docId: string, especial: string, tipo = 'novo') {
  const GAR = garantiaDo(tipo)
  const d = await g(tk, `${DOCS}/${docId}?fields=body(content(startIndex,endIndex,paragraph(elements(textRun(content)))))`)
  const pars = (d.body?.content ?? []).filter((el: any) => el.paragraph).map((el: any) => ({
    s: el.startIndex as number, e: el.endIndex as number,
    t: (el.paragraph.elements ?? []).map((x: any) => x.textRun?.content ?? '').join('').trim(),
  }))
  const fecho = pars.find((p: any) => /^E,\s*por estarem de acordo/i.test(p.t))
  const p124 = pars.find((p: any) => /^12\.4\./.test(p.t))
  const reqs: any[] = []
  // de trás para frente: inserir mais adiante no documento não muda as posições anteriores
  const ancoraFecho = fecho ? fecho.s : null
  const antesFecho: { titulo?: string; rotulo: string; texto: string }[] = []
  if (especial) antesFecho.push({ titulo: '20. DA CLÁUSULA ESPECIAL', rotulo: '20.1.', texto: ` Além das condições acima, as Partes acordam expressamente o seguinte: ${especial.replace(/\s*\n\s*/g, ' ')}` })
  if (!p124 && ancoraFecho != null) GAR.forEach((c) => antesFecho.unshift({ rotulo: c.rotulo, texto: c.texto }))
  if (ancoraFecho != null && antesFecho.length) {
    let pos = ancoraFecho
    for (const c of antesFecho) {
      if (c.titulo) {
        reqs.push({ insertText: { location: { index: pos }, text: c.titulo + '\n' } })
        reqs.push({ updateParagraphStyle: { range: { startIndex: pos, endIndex: pos + c.titulo.length + 1 }, paragraphStyle: { namedStyleType: 'HEADING_1' }, fields: 'namedStyleType' } })
        reqs.push({ updateTextStyle: { range: { startIndex: pos, endIndex: pos + c.titulo.length }, textStyle: { bold: true }, fields: 'bold' } })
        pos += c.titulo.length + 1
      }
      const bloco = c.rotulo + c.texto + '\n\n'
      reqs.push({ insertText: { location: { index: pos }, text: bloco } })
      reqs.push({ updateParagraphStyle: { range: { startIndex: pos, endIndex: pos + bloco.length }, paragraphStyle: { namedStyleType: 'NORMAL_TEXT' }, fields: 'namedStyleType' } })
      reqs.push({ updateTextStyle: { range: { startIndex: pos, endIndex: pos + bloco.length }, textStyle: { bold: false }, fields: 'bold' } })
      reqs.push({ updateTextStyle: { range: { startIndex: pos, endIndex: pos + c.rotulo.length }, textStyle: { bold: true }, fields: 'bold' } })
      pos += bloco.length
    }
  }
  if (p124) {
    // novo parágrafo logo depois do 12.4 (antes da quebra de linha que fecha o parágrafo)
    let pos = p124.e - 1
    for (const c of GAR) {
      const bloco = '\n\n' + c.rotulo + c.texto
      reqs.push({ insertText: { location: { index: pos }, text: bloco } })
      reqs.push({ updateTextStyle: { range: { startIndex: pos + 2, endIndex: pos + bloco.length }, textStyle: { bold: false }, fields: 'bold' } })
      reqs.push({ updateTextStyle: { range: { startIndex: pos + 2, endIndex: pos + 2 + c.rotulo.length }, textStyle: { bold: true }, fields: 'bold' } })
      pos += bloco.length
    }
  }
  // as inserções do fecho (mais adiante) vão primeiro, para não deslocar a posição do 12.4
  if (reqs.length) await g(tk, `${DOCS}/${docId}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: reqs }) })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const auth = req.headers.get('Authorization') ?? ''
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const userClient = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } })
  const { data: { user } } = await userClient.auth.getUser()
  if (!user) return json({ error: 'Não autenticado' }, 401)
  const { data: me } = await admin.from('profiles').select('email, active').eq('id', user.id).single()
  if (!me?.active) return json({ error: 'Usuário inativo' }, 403)

  const b = await req.json().catch(() => ({}))
  // o negócio é lido com as permissões de quem pede
  const { data: deal } = await userClient.from('deals')
    .select('id, title, pipeline_id, seller_id, contrato_doc_id, contrato_url, contrato_status, contrato_autentique_id, sessao_registro, plat_sessao_id, seller:calendar_sellers(name, email)')
    .eq('id', String(b.deal_id ?? '')).maybeSingle()
  if (!deal) return json({ ok: false, error: 'Negócio não encontrado.' })
  const d: any = deal

  try {
    if (b.action === 'assinado') {
      const agora = new Date().toISOString()
      const patch: Record<string, unknown> = { contrato_status: b.desfazer ? 'gerado' : 'assinado', contrato_assinado_em: b.desfazer ? null : agora }
      // o link do contrato vai para o registro da sessão e para o Plat
      if (!b.desfazer && d.contrato_url) {
        if (d.sessao_registro) patch.sessao_registro = { ...d.sessao_registro, contrato: d.contrato_url }
        const plat = platClient()
        if (plat && d.plat_sessao_id) await plat.from('venda_sessoes').update({ contrato_texto: d.contrato_url }).eq('id', d.plat_sessao_id)
      }
      const { error } = await userClient.from('deals').update(patch).eq('id', d.id)
      if (error) return json({ ok: false, error: error.message })
      // marcado como assinado à mão: o contrato (PDF do Google Docs) vai para a pasta dos contratos assinados
      const arquivo = b.desfazer ? null : await arquivarContrato(admin, d.id)
      return json({ ok: true, status: patch.contrato_status, arquivo })
    }

    if (b.action === 'status') {
      if (!d.contrato_autentique_id) return json({ ok: false, error: 'Este contrato não foi enviado pela Autentique.' })
      const doc = await buscarDocumento(d.contrato_autentique_id)
      if (!doc) return json({ ok: false, error: 'Documento não encontrado na Autentique.' })
      const r = await aplicarAndamento(admin, d.id, doc)
      return json({ ok: true, ...r })
    }

    // ---------- contrato pronto (ex.: aceite do eSIS no ePLAT): trazer para o CRM, editar no Google Docs e reenviar ----------
    //   importar_plat { deal_id }        → baixa o PDF guardado no ePLAT (custom.contrato_plat), salva uma cópia em PDF e
    //                                      uma versão editável (Google Docs) na pasta "Contratos eCRM" do Murilo e liga as duas ao card
    //   reenviar      { deal_id, email } → transforma o Google Docs (editado) em PDF e envia para assinatura na Autentique
    if (b.action === 'importar_plat' || b.action === 'reenviar') {
      const raw = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON')
      let sa: SA | null = null
      try { sa = raw ? JSON.parse(raw) : null } catch { sa = null }
      if (!sa?.client_email || !sa?.private_key) return json({ ok: false, error: 'A conta do Google ainda não foi conectada ao CRM.' })
      const { data: full } = await admin.from('deals')
        .select('id, title, pipeline_id, custom, contrato, contrato_doc_id, contrato_status, contrato_autentique_id, contrato_arquivo_url, contact:contacts(name, email)')
        .eq('id', d.id).single()
      const fd: any = full
      const { data: st } = await admin.from('org_settings').select('contract_signer_email').eq('id', 1).single()
      const signatario = String(st?.contract_signer_email || 'murilo@ascentria.com.br')
      const produto = fd.pipeline_id === PIPE_ESIS ? 'eSIS' : 'Mentoria Essência'
      const nome = String(fd.contrato?.nome || fd.contact?.name || fd.title || 'Cliente').trim()
      const agora = new Date().toISOString()

      if (b.action === 'importar_plat') {
        const cp = fd.custom?.contrato_plat
        if (!cp?.path) return json({ ok: false, error: 'Este card não tem contrato guardado no ePLAT.' })
        const plat = platClient()
        if (!plat) return json({ ok: false, error: 'A ligação com o ePLAT não está configurada.' })
        const { data: blob, error: dErr } = await plat.storage.from(String(cp.bucket || 'clientes-documentos')).download(String(cp.path))
        if (dErr || !blob) return json({ ok: false, error: 'Não consegui baixar o contrato do ePLAT: ' + (dErr?.message || 'arquivo não encontrado') })
        const pdf = new Uint8Array(await blob.arrayBuffer())
        const tk = await googleToken(sa, signatario)
        const q = encodeURIComponent(`name='${PASTA}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`)
        const achou = await g(tk, `${DRIVE}?q=${q}&fields=files(id)&pageSize=1`)
        const pasta = achou.files?.[0]?.id ?? (await g(tk, `${DRIVE}?fields=id`, { method: 'POST', body: JSON.stringify({ name: PASTA, mimeType: 'application/vnd.google-apps.folder' }) })).id
        const base = String(cp.nome || `Contrato ${produto} - ${nome}`).replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|]+/g, ' ').trim()
        const subir = async (meta: Record<string, unknown>) => {
          const limite = 'ecrm' + crypto.randomUUID().replace(/-/g, '')
          const enc = new TextEncoder()
          const corpo = new Uint8Array([
            ...enc.encode(`--${limite}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${limite}\r\nContent-Type: application/pdf\r\n\r\n`),
            ...pdf,
            ...enc.encode(`\r\n--${limite}--`),
          ])
          const up = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', {
            method: 'POST', headers: { Authorization: `Bearer ${tk}`, 'Content-Type': `multipart/related; boundary=${limite}` }, body: corpo,
          })
          const f: any = await up.json().catch(() => ({}))
          if (!up.ok) throw new Error('Drive: ' + (f?.error?.message || up.status))
          return f
        }
        const arquivoPdf = await subir({ name: `${base}.pdf`, parents: [pasta], mimeType: 'application/pdf' })
        // o Google converte o PDF em documento editável (Google Docs)
        const editavel = await subir({ name: `${base} (editável)`, parents: [pasta], mimeType: 'application/vnd.google-apps.document' })
        const patch: Record<string, unknown> = {
          contrato: { ...(fd.contrato || {}), nome, email: fd.contrato?.email || fd.contact?.email || '', dono: signatario, produto, origem: 'eplat', plat_pdf_url: arquivoPdf.webViewLink ?? null },
          contrato_doc_id: editavel.id, contrato_url: editavel.webViewLink || `https://docs.google.com/document/d/${editavel.id}/edit`,
          contrato_status: 'assinado', contrato_gerado_em: cp.aceito_em || agora, contrato_assinado_em: cp.aceito_em || agora,
          contrato_arquivo_id: arquivoPdf.id, contrato_arquivo_url: arquivoPdf.webViewLink ?? null,
        }
        const { error } = await admin.from('deals').update(patch).eq('id', d.id)
        if (error) return json({ ok: false, error: error.message })
        await admin.from('activities').insert({ type: 'note', title: `Contrato ${produto} trazido do ePLAT para o CRM`, description: `PDF: ${arquivoPdf.webViewLink ?? ''}\nEditável: ${patch.contrato_url}`, deal_id: d.id, done: true, done_at: agora, created_by: user.id, assigned_to: user.id })
        return json({ ok: true, url: patch.contrato_url, pdf: arquivoPdf.webViewLink ?? null })
      }

      // reenviar
      if (!fd.contrato_doc_id) return json({ ok: false, error: 'Ainda não há contrato editável neste card.' })
      if (!autentiqueOn()) return json({ ok: false, error: 'A Autentique não está ligada ao CRM.' })
      const emailLead = txt(b.email || fd.contrato?.email || fd.contact?.email, 200).toLowerCase()
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailLead)) return json({ ok: false, error: 'Informe um e-mail válido do cliente para a assinatura.' })
      const tk = await googleToken(sa, String(fd.contrato?.dono || signatario))
      const pdfRes = await fetch(`${DRIVE}/${fd.contrato_doc_id}/export?mimeType=application/pdf`, { headers: { Authorization: `Bearer ${tk}` } })
      if (!pdfRes.ok) return json({ ok: false, error: 'Não consegui gerar o PDF do contrato (Google ' + pdfRes.status + ').' })
      const pdf = new Uint8Array(await pdfRes.arrayBuffer())
      if (fd.contrato_autentique_id && fd.contrato_status !== 'assinado') await apagarDocumento(fd.contrato_autentique_id).catch(() => null)
      const titulo = `Contrato ${produto} - ${nome} - ${agora.slice(0, 10).split('-').reverse().join('/')}`
      const criado = await criarDocumento(pdf, titulo, [
        { email: signatario, name: 'Murilo Pedroso Alves' },
        { email: emailLead, name: nome },
      ], `Olá! Segue o contrato do ${produto} atualizado, para assinatura eletrônica. Qualquer dúvida, é só responder pelo WhatsApp. — Ascentria`)
      const r = resumo(criado)
      const patch: Record<string, unknown> = {
        contrato: { ...(fd.contrato || {}), email: emailLead, produto, reenviado_em: agora },
        contrato_autentique_id: criado.id, contrato_status: 'enviado', contrato_assinaturas: r.assinaturas,
        contrato_assinado_em: null, contrato_pdf_url: null, contrato_arquivo_id: null, contrato_arquivo_url: null,
      }
      const { error } = await admin.from('deals').update(patch).eq('id', d.id)
      if (error) return json({ ok: false, error: error.message })
      await admin.from('activities').insert({ type: 'note', title: `Contrato ${produto} editado reenviado para assinatura (Autentique)`, description: `${titulo}\nAssinam: ${signatario} e ${emailLead}`, deal_id: d.id, done: true, done_at: agora, created_by: user.id, assigned_to: user.id })
      return json({ ok: true, enviado: true, assinaturas: r.assinaturas })
    }

    if (b.action !== 'gerar') return json({ ok: false, error: 'Ação desconhecida' }, 400)

    const raw = Deno.env.get('GOOGLE_SERVICE_ACCOUNT_JSON')
    let sa: SA | null = null
    try { sa = raw ? JSON.parse(raw) : null } catch { sa = null }
    if (!sa?.client_email || !sa?.private_key) return json({ ok: false, error: 'A conta do Google ainda não foi conectada ao CRM.' })

    // ---------- contrato do eSIS (licença de uso): mesmo fluxo da Mentoria, com o modelo próprio ----------
    if (d.pipeline_id === PIPE_ESIS) {
      const { data: st2 } = await admin.from('org_settings').select('contract_signer_email').eq('id', 1).single()
      const x = b.dados ?? {}
      const nome = txt(x.nome, 200)
      if (!nome) return json({ ok: false, error: 'Informe o nome completo do cliente.' })
      const mensal = String(x.plano || '').toLowerCase() === 'mensal'
      const oficial = valorNum(x.valor_oficial), especial = valorNum(x.valor_especial)
      const condicao = txt(x.condicao_pagamento, 1500).replace(/[.\s]+$/, '')
      if (oficial == null || oficial <= 0) return json({ ok: false, error: 'Informe o valor oficial do plano.' })
      if (!condicao) return json({ ok: false, error: 'Informe a condição de pagamento (ex.: 12 × R$ 150,00 no cartão de crédito).' })
      const hoje = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10)
      const dataIso = /^\d{4}-\d{2}-\d{2}$/.test(txt(x.data)) ? txt(x.data) : hoje
      const clausula21 = mensal
        ? '2.1. O presente contrato vigorará pelo prazo de 1 (um) mês, contado da data de liberação do acesso ao(à) CONTRATANTE, renovando-se automaticamente por iguais períodos mediante o pagamento da mensalidade.'
        : '2.1. O presente contrato vigorará pelo prazo de 12 (doze) meses, contados da data de liberação do acesso ao(à) CONTRATANTE.'
      const clausula22 = mensal
        ? '2.2. Qualquer das partes poderá encerrar a renovação mediante comunicação por escrito com antecedência mínima de 7 (sete) dias do vencimento da próxima mensalidade, ressalvado o disposto na Cláusula 6.'
        : '2.2. Ao final da vigência, a renovação poderá ser feita mediante novo acordo entre as partes, conforme os valores e condições vigentes à época.'
      const c3: string[] = []
      c3.push(`O valor oficial da licença ${mensal ? 'mensal' : 'anual'} do eSIS é de ${brl(oficial)} (${reaisExtenso(oficial)})${mensal ? ' por mês' : ''}.`)
      if (especial != null && especial > 0 && especial < oficial) c3.push(`Por liberalidade da CONTRATADA, é concedido ao(à) CONTRATANTE o valor especial de ${brl(especial)} (${reaisExtenso(especial)}) ${mensal ? 'por mês' : 'pela licença anual'}.`)
      c3.push(`As partes acordam a seguinte forma de pagamento: ${condicao}.`)
      c3.push('O não pagamento de qualquer valor na forma acordada autoriza a CONTRATADA, após comunicação prévia ao(à) CONTRATANTE, a suspender o acesso ao sistema até a regularização, sem prejuízo do acesso aos dados para exportação previsto na Cláusula 8.')
      const campos: Record<string, string> = {
        NOME_COMPLETO: nome, CPF: txt(x.cpf, 30) || '—', REGISTRO: txt(x.registro, 60) || '—', ENDERECO: txt(x.endereco, 300) || '—',
        EMAIL: txt(x.email, 200) || '—', TELEFONE: txt(x.telefone, 40) || '—',
        CLAUSULA_2_1: clausula21, CLAUSULA_2_2: clausula22, CLAUSULA_3: c3.map((t, i) => `3.${i + 1}. ${t}`).join('\n'),
        DATA_CONTRATO: dataExtenso(dataIso),
      }
      const { data: vendedoras } = await admin.from('calendar_sellers').select('email').eq('active', true)
      const emails = (vendedoras ?? []).map((s: any) => String(s.email).toLowerCase())
      const eu = String(me.email ?? '').toLowerCase()
      const dono = emails.includes(eu) ? eu : (d.seller?.email ? String(d.seller.email).toLowerCase() : eu)
      if (!dono.endsWith('@ascentria.com.br')) return json({ ok: false, error: 'Não sei em qual Drive criar o contrato (quem vende precisa ter e-mail @ascentria.com.br).' })
      const tk = await googleToken(sa, dono)
      const q = encodeURIComponent(`name='${PASTA}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`)
      const achou = await g(tk, `${DRIVE}?q=${q}&fields=files(id)&pageSize=1`)
      const pasta = achou.files?.[0]?.id ?? (await g(tk, `${DRIVE}?fields=id`, { method: 'POST', body: JSON.stringify({ name: PASTA, mimeType: 'application/vnd.google-apps.folder' }) })).id
      const titulo = `Contrato eSIS - ${nome} - ${dataIso.split('-').reverse().join('/')}`
      const copiar = () => g(tk, `${DRIVE}/${ESIS_MODELO}/copy?fields=id,webViewLink&supportsAllDrives=true`, { method: 'POST', body: JSON.stringify({ name: titulo, parents: [pasta] }) })
      let doc: any
      try { doc = await copiar() } catch (e) {
        if ((e as any).status !== 404 && (e as any).status !== 403) throw e
        const tkModelo = await googleToken(sa, String(st2?.contract_signer_email || 'murilo@ascentria.com.br'))
        await g(tkModelo, `${DRIVE}/${ESIS_MODELO}/permissions?sendNotificationEmail=false&supportsAllDrives=true`, { method: 'POST', body: JSON.stringify({ type: 'user', role: 'reader', emailAddress: dono }) })
        doc = await copiar()
      }
      await g(tk, `${DOCS}/${doc.id}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: Object.entries(campos).map(([k, v]) => ({ replaceAllText: { containsText: { text: `{{${k}}}`, matchCase: true }, replaceText: v } })) }) })
      if (d.contrato_doc_id && d.contrato_status !== 'assinado' && d.contrato_doc_id !== doc.id) {
        await g(tk, `${DRIVE}/${encodeURIComponent(d.contrato_doc_id)}?supportsAllDrives=true`, { method: 'PATCH', body: JSON.stringify({ trashed: true }) }).catch(() => null)
      }
      const url = doc.webViewLink || `https://docs.google.com/document/d/${doc.id}/edit`
      const agora = new Date().toISOString()
      const signatario = String(st2?.contract_signer_email || 'murilo@ascentria.com.br')
      const patch: Record<string, unknown> = {
        contrato: { ...x, nome, produto: 'eSIS', plano: mensal ? 'mensal' : 'anual', data: dataIso, dono },
        contrato_doc_id: doc.id, contrato_url: url, contrato_status: 'gerado', contrato_gerado_em: agora, contrato_assinado_em: null,
        contrato_autentique_id: null, contrato_assinaturas: null, contrato_pdf_url: null, contrato_arquivo_id: null, contrato_arquivo_url: null,
      }
      let envio: string | null = null, erroEnvio: string | null = null
      const emailLead = txt(x.email, 200).toLowerCase()
      if (autentiqueOn() && b.enviar !== false) {
        try {
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailLead)) throw new Error('Informe um e-mail válido do cliente para a assinatura.')
          if (d.contrato_autentique_id && d.contrato_status !== 'assinado') await apagarDocumento(d.contrato_autentique_id).catch(() => null)
          const pdfRes = await fetch(`${DRIVE}/${doc.id}/export?mimeType=application/pdf`, { headers: { Authorization: `Bearer ${tk}` } })
          if (!pdfRes.ok) throw new Error('Não consegui gerar o PDF do contrato (Google ' + pdfRes.status + ').')
          const pdf = new Uint8Array(await pdfRes.arrayBuffer())
          const criado = await criarDocumento(pdf, titulo, [
            { email: signatario, name: 'Murilo Pedroso Alves' },
            { email: emailLead, name: nome },
          ], 'Olá! Segue o contrato de licença de uso do eSIS para assinatura eletrônica. Qualquer dúvida, é só responder pelo WhatsApp. — Ascentria')
          const r = resumo(criado)
          Object.assign(patch, { contrato_autentique_id: criado.id, contrato_status: 'enviado', contrato_assinaturas: r.assinaturas })
          envio = criado.id
        } catch (e) { erroEnvio = (e as Error).message }
      }
      const { error: uErr } = await userClient.from('deals').update(patch).eq('id', d.id)
      if (uErr) return json({ ok: false, error: 'O contrato foi criado, mas não consegui salvar no card: ' + uErr.message, url })
      await admin.from('activities').insert({
        type: 'note', title: envio ? 'Contrato eSIS gerado e enviado para assinatura (Autentique)' : 'Contrato eSIS gerado',
        description: `${titulo}\n${url}${envio ? `\nAssinam: ${signatario} e ${emailLead}` : ''}`,
        deal_id: d.id, done: true, done_at: agora, created_by: user.id, assigned_to: user.id,
      })
      return json({ ok: true, url, doc_id: doc.id, dono, enviado: !!envio, erro_envio: erroEnvio, assinaturas: patch.contrato_assinaturas })
    }

    const { data: st } = await admin.from('org_settings').select('contract_template_id, contract_signer_email').eq('id', 1).single()
    const modelo = st?.contract_template_id
    if (!modelo) return json({ ok: false, error: 'Modelo de contrato não configurado.' })

    // ---------- dados ----------
    const x = b.dados ?? {}
    const nome = txt(x.nome, 200)
    if (!nome) return json({ ok: false, error: 'Informe o nome completo do lead.' })
    // entrada dividida em pagamentos com data (ex.: R$ 1.000 até 11/11 e R$ 1.500 até 30/11): a entrada é a soma
    const entradas = Array.isArray(x.entradas)
      ? x.entradas.map((e: any) => ({ valor: Math.round((valorNum(e?.valor) ?? 0) * 100) / 100, data: /^\d{4}-\d{2}-\d{2}$/.test(txt(e?.data)) ? txt(e?.data) : '' })).filter((e: any) => e.valor > 0)
      : []
    if (entradas.some((e: any) => !e.data)) return json({ ok: false, error: 'Entrada dividida: informe a data de cada pagamento da entrada.' })
    const total = valorNum(x.valor_total), parcela = valorNum(x.valor_parcela) ?? 0
    const entrada = entradas.length ? Math.round(entradas.reduce((a: number, e: any) => a + e.valor, 0) * 100) / 100 : (valorNum(x.entrada) ?? 0)
    const dataBR = (iso: string) => iso.split('-').reverse().join('/')
    const textoEntrada = entradas.length
      ? `${entradas.map((e: any) => `${brl(e.valor)} (${reaisExtenso(e.valor)}) até ${dataBR(e.data)}`).join(entradas.length > 2 ? '; ' : ' e ')}${entradas.length > 1 ? `, totalizando ${brl(entrada)} (${reaisExtenso(entrada)})` : ''}, via Pix`
      : ''
    let nParc = Math.max(0, Math.floor(Number(String(x.num_parcelas ?? '').replace(/\D/g, '')) || 0))
    if (total == null) return json({ ok: false, error: 'Informe o valor total.' })
    // número de parcelas em branco: deduz pela conta (total − entrada) ÷ parcela; sem como deduzir, não gera
    // (antes o contrato saía com "0 (zero) parcelas")
    const restante = Math.round((total - entrada) * 100) / 100
    if (!nParc && parcela > 0 && restante > 0 && Math.abs(restante / parcela - Math.round(restante / parcela)) < 0.01) nParc = Math.round(restante / parcela)
    // à vista (forma de pagamento "à vista" ou nº de parcelas digitado como 0): 0 parcelas é o certo
    const aVista = /vista/i.test(String(x.forma_pagamento ?? '')) || String(x.num_parcelas ?? '').trim() === '0'
    // parcelas a definir (acordo com o lead): o texto escrito vai como está no lugar do número e do valor das parcelas
    const textual = (v: unknown) => /[a-zà-ú]{3,}/i.test(String(v ?? '').replace(/R\$/gi, '').replace(/\b(vezes|parcelas?)\b/gi, ''))
    const aDefinir = textual(x.num_parcelas) || textual(x.valor_parcela)
    const txtNum = aDefinir ? (txt(x.num_parcelas, 160) || 'a definir') : ''
    const txtValor = aDefinir ? (txt(x.valor_parcela, 160) || 'a definir') : ''
    if (aDefinir) nParc = 0
    if (!aDefinir && !nParc && restante > 0.01 && !aVista) return json({ ok: false, error: 'Informe o número de parcelas (o valor total é maior que a entrada). Se o pagamento for à vista, coloque 0.' })
    // cronograma (parcela final diferente ou parcelas escalonadas): [{ qtd, valor }] em ordem
    const cron = Array.isArray(x.cronograma)
      ? x.cronograma.map((c: any) => ({ qtd: Math.floor(Number(c?.qtd) || 0), valor: Math.round((Number(c?.valor) || 0) * 100) / 100 })).filter((c: any) => c.qtd > 0 && c.valor > 0)
      : []
    let textoParcelas = ''
    if (cron.length) {
      const soma = cron.reduce((a: number, c: any) => a + c.qtd * c.valor, 0)
      // diferença de centavos (arredondamento) não trava; acima de R$ 1,00 a conta está errada
      if (Math.abs(entrada + soma - total) >= 1) return json({ ok: false, error: `As parcelas (${brl(soma)}) mais a entrada (${brl(entrada)}) não fecham o total de ${brl(total)}. Recalcule as parcelas.` })
      nParc = cron.reduce((a: number, c: any) => a + c.qtd, 0)
      if (cron.length > 1) {
        let i = 1
        const partes = cron.map((c: any) => {
          const de = i, ate = i + c.qtd - 1; i += c.qtd
          return `${c.qtd} ${c.qtd === 1 ? 'parcela' : 'parcelas'} de ${brl(c.valor)} (${reaisExtenso(c.valor)}), ${de === ate ? `a ${de}ª` : `da ${de}ª à ${ate}ª`}`
        })
        textoParcelas = `${x.parcelamento === 'escalonado' ? 'escalonadas: ' : ''}${partes.slice(0, -1).join('; ')}; e ${partes[partes.length - 1]}`
      }
    }
    const hoje = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10)
    const dataIso = /^\d{4}-\d{2}-\d{2}$/.test(txt(x.data)) ? txt(x.data) : hoje
    const ini = /^\d{4}-\d{2}$/.test(txt(x.vigencia_inicio)) ? txt(x.vigencia_inicio) : dataIso.slice(0, 7)
    const fim = /^\d{4}-\d{2}$/.test(txt(x.vigencia_fim)) ? txt(x.vigencia_fim) : `${Number(ini.slice(0, 4)) + 1}${ini.slice(4)}`
    const campos: Record<string, string> = {
      NOME_COMPLETO: nome,
      CPF: txt(x.cpf, 20),
      ENDERECO: txt(x.endereco, 300),
      BAIRRO: txt(x.bairro, 120),
      CIDADE_UF: txt(x.cidade_uf, 120),
      VALOR_TOTAL: brl(total), VALOR_TOTAL_EXTENSO: reaisExtenso(total),
      FORMA_PAGAMENTO: txt(x.forma_pagamento, 120) || '—',
      ENTRADA: brl(entrada), ENTRADA_EXTENSO: reaisExtenso(entrada),
      // "vezes" é feminino: uma/duas (ex.: vinte e uma vezes)
      NUM_PARCELAS: String(nParc), NUM_PARCELAS_EXTENSO: extenso(nParc).replace(/\bum\b/g, 'uma').replace(/\bdois\b/g, 'duas'),
      VALOR_PARCELA: textoParcelas || brl(cron[0]?.valor ?? parcela), VALOR_PARCELA_EXTENSO: textoParcelas ? 'sem juros' : reaisExtenso(cron[0]?.valor ?? parcela),
      VENCIMENTOS: txt(x.vencimentos, 300) || '—',
      VIGENCIA_INICIO: mesAno(ini), VIGENCIA_FIM: mesAno(fim),
      DATA_CONTRATO: dataExtenso(dataIso),
    }

    // ---------- em nome de quem (o contrato fica no Drive dela e o pedido de assinatura sai do e-mail dela) ----------
    const { data: vendedoras } = await admin.from('calendar_sellers').select('email').eq('active', true)
    const emails = (vendedoras ?? []).map((s: any) => String(s.email).toLowerCase())
    const eu = String(me.email ?? '').toLowerCase()
    const dono = emails.includes(eu) ? eu : (d.seller?.email ? String(d.seller.email).toLowerCase() : eu)
    if (!dono.endsWith('@ascentria.com.br')) return json({ ok: false, error: 'Não sei em qual Drive criar o contrato (a vendedora do encontro precisa ter e-mail @ascentria.com.br).' })
    const tk = await googleToken(sa, dono)

    // pasta "Contratos eCRM" no Drive da vendedora
    const q = encodeURIComponent(`name='${PASTA}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`)
    const achou = await g(tk, `${DRIVE}?q=${q}&fields=files(id)&pageSize=1`)
    const pasta = achou.files?.[0]?.id ?? (await g(tk, `${DRIVE}?fields=id`, { method: 'POST', body: JSON.stringify({ name: PASTA, mimeType: 'application/vnd.google-apps.folder' }) })).id

    // cópia do modelo (se a vendedora ainda não tem acesso ao modelo, o dono do modelo libera leitura para ela)
    // prévia (botão "Ver o contrato"): só cria o documento para ler; não mexe no card nem envia para assinatura
    const previa = b.previa === true
    const tipo = TIPOS_CONTRATO[txt(x.tipo_contrato, 20)] ? txt(x.tipo_contrato, 20) : 'novo'
    const tipoInfo = TIPOS_CONTRATO[tipo]
    const titulo = `${previa ? 'PRÉVIA - ' : ''}${tipoInfo ? `${tipoInfo.nome} - ` : 'Contrato '}Mentoria Essência - ${nome} - ${dataIso.split('-').reverse().join('/')}`
    const copiar = () => g(tk, `${DRIVE}/${encodeURIComponent(modelo)}/copy?fields=id,webViewLink&supportsAllDrives=true`, { method: 'POST', body: JSON.stringify({ name: titulo, parents: [pasta] }) })
    let doc: any
    try { doc = await copiar() } catch (e) {
      if ((e as any).status !== 404 && (e as any).status !== 403) throw e
      const donoModelo = String(st?.contract_signer_email || 'murilo@ascentria.com.br')
      const tkModelo = await googleToken(sa, donoModelo)
      await g(tkModelo, `${DRIVE}/${encodeURIComponent(modelo)}/permissions?sendNotificationEmail=false&supportsAllDrives=true`, { method: 'POST', body: JSON.stringify({ type: 'user', role: 'reader', emailAddress: dono }) })
      doc = await copiar()
    }

    // troca os campos e tira o destaque amarelo
    await g(tk, `${DOCS}/${doc.id}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [
        // parcelas diferentes: o texto completo entra no lugar de "valor (extenso)"
        ...(textoParcelas ? [{ replaceAllText: { containsText: { text: '{{VALOR_PARCELA}} ({{VALOR_PARCELA_EXTENSO}})', matchCase: true }, replaceText: `${textoParcelas}, sem juros` } }] : []),
        // entrada dividida: os pagamentos com as datas entram no lugar de "valor (extenso) - via pix na data de hoje"
        ...(textoEntrada ? [{ replaceAllText: { containsText: { text: '\\{\\{ENTRADA\\}\\} \\(\\{\\{ENTRADA_EXTENSO\\}\\}\\)\\s*[-–—]?\\s*via pix na data de hoje', matchCase: false, searchByRegex: true }, replaceText: textoEntrada } }] : []),
        // sem entrada: não escreve "R$ 0,00 (zero reais) - via pix na data de hoje"
        ...(entrada <= 0 ? [{ replaceAllText: { containsText: { text: '\\{\\{ENTRADA\\}\\} \\(\\{\\{ENTRADA_EXTENSO\\}\\}\\)\\s*[-–—]?\\s*via pix na data de hoje', matchCase: false, searchByRegex: true }, replaceText: 'sem entrada' } }] : []),
        // parcelas a definir: o texto combinado com o lead no lugar do número e do valor
        ...(aDefinir ? [
          { replaceAllText: { containsText: { text: '{{NUM_PARCELAS}} ({{NUM_PARCELAS_EXTENSO}} vezes)', matchCase: true }, replaceText: txtNum } },
          { replaceAllText: { containsText: { text: '{{VALOR_PARCELA}} ({{VALOR_PARCELA_EXTENSO}})', matchCase: true }, replaceText: txtValor } },
        ] : []),
        // à vista (sem parcelas): não escreve "0 (zero vezes)" nem "R$ 0,00 (zero reais)"
        ...(!nParc && !aDefinir ? [
          { replaceAllText: { containsText: { text: '{{NUM_PARCELAS}} ({{NUM_PARCELAS_EXTENSO}} vezes)', matchCase: true }, replaceText: 'pagamento à vista, sem parcelas' } },
          { replaceAllText: { containsText: { text: '{{VALOR_PARCELA}} ({{VALOR_PARCELA_EXTENSO}})', matchCase: true }, replaceText: 'não se aplica' } },
        ] : []),
        ...Object.entries(campos).map(([k, v]) => ({ replaceAllText: { containsText: { text: `{{${k}}}`, matchCase: true }, replaceText: v } })),
        // renovação / upgrade: título e abertura próprios (o resto do contrato é o mesmo do contrato novo)
        ...(tipoInfo ? [
          { replaceAllText: { containsText: { text: 'CONTRATO DE PRESTAÇÃO DE SERVIÇOS', matchCase: true }, replaceText: tipoInfo.titulo } },
          { replaceAllText: { containsText: { text: 'Resolvem celebrar o presente Contrato de Prestação de Serviços, mediante as cláusulas e condições seguintes.', matchCase: false },
            replaceText: `Considerando que o(a) CONTRATANTE já participa da Mentoria Essência, ${/^\d{4}-\d{2}-\d{2}$/.test(txt(x.contrato_anterior_data)) ? `nos termos do contrato celebrado em ${dataBR(txt(x.contrato_anterior_data))}` : 'nos termos de contrato anteriormente celebrado entre as Partes'}, resolvem celebrar o presente ${tipoInfo.nome}, ${tipo === 'upgrade' ? 'que amplia a sua participação no programa' : 'que dá continuidade à sua participação no programa por um novo período de vigência'}, mediante as cláusulas e condições seguintes.` } },
        ] : []),
      ] }),
    })
    // garantia de entrega (12.5 a 12.7) e cláusula especial (20, opcional, antes das assinaturas)
    await inserirClausulas(tk, doc.id, txt(x.clausula_especial, 3000), tipo)
    const conteudo = await g(tk, `${DOCS}/${doc.id}?fields=body(content(startIndex,endIndex,paragraph(elements(startIndex,endIndex,textRun(textStyle(backgroundColor))))))`)
    const ranges: { s: number; e: number }[] = []
    for (const el of conteudo.body?.content ?? []) for (const pe of el.paragraph?.elements ?? []) {
      const bg = pe.textRun?.textStyle?.backgroundColor?.color?.rgbColor
      if (bg && pe.startIndex != null && pe.endIndex > pe.startIndex) ranges.push({ s: pe.startIndex, e: pe.endIndex })
    }
    if (ranges.length) {
      await g(tk, `${DOCS}/${doc.id}:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({ requests: ranges.map((r) => ({ updateTextStyle: { range: { startIndex: r.s, endIndex: r.e }, textStyle: {}, fields: 'backgroundColor' } })) }),
      })
    }

    if (previa) return json({ ok: true, previa: true, url: doc.webViewLink || `https://docs.google.com/document/d/${doc.id}/edit`, doc_id: doc.id })
    // a prévia lida antes deste envio vai para a lixeira
    if (txt(b.previa_doc_id, 100) && b.previa_doc_id !== doc.id) {
      await g(tk, `${DRIVE}/${encodeURIComponent(txt(b.previa_doc_id, 100))}?supportsAllDrives=true`, { method: 'PATCH', body: JSON.stringify({ trashed: true }) }).catch(() => null)
    }
    // contrato anterior ainda não assinado: vai para a lixeira (o novo substitui)
    if (d.contrato_doc_id && d.contrato_status !== 'assinado' && d.contrato_doc_id !== doc.id) {
      await g(tk, `${DRIVE}/${encodeURIComponent(d.contrato_doc_id)}?supportsAllDrives=true`, { method: 'PATCH', body: JSON.stringify({ trashed: true }) }).catch(() => null)
    }

    const url = doc.webViewLink || `https://docs.google.com/document/d/${doc.id}/edit`
    const agora = new Date().toISOString()
    const dados = { ...x, nome, entrada: brl(entrada), entradas: entradas.length ? entradas : null, cronograma: cron.length ? cron : null, num_parcelas: aDefinir ? txtNum : (nParc ? String(nParc) : (aVista ? '0' : '')), ...(aDefinir ? { valor_parcela: txtValor } : {}), data: dataIso, vigencia_inicio: ini, vigencia_fim: fim, dono }
    const signatario = String(st?.contract_signer_email || 'murilo@ascentria.com.br')
    const patch: Record<string, unknown> = {
      contrato: dados, contrato_doc_id: doc.id, contrato_url: url, contrato_status: 'gerado', contrato_gerado_em: agora, contrato_assinado_em: null,
      contrato_autentique_id: null, contrato_assinaturas: null, contrato_pdf_url: null,
      // novo contrato depois de um já assinado: o novo também vai para a pasta dos assinados quando for assinado
      // (o PDF do anterior continua lá)
      ...(d.contrato_status === 'assinado' ? { contrato_arquivo_id: null, contrato_arquivo_url: null } : {}),
    }

    // envio automático para assinatura (Autentique): PDF do contrato → Murilo + lead recebem o e-mail na hora
    let envio: string | null = null, erroEnvio: string | null = null
    const emailLead = txt(x.email, 200).toLowerCase()
    if (autentiqueOn() && b.enviar !== false) {
      try {
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailLead)) throw new Error('Informe um e-mail válido do lead para a assinatura.')
        // o contrato anterior que ainda não foi assinado é cancelado na Autentique (o lead não assina a versão velha)
        if (d.contrato_autentique_id && d.contrato_status !== 'assinado') await apagarDocumento(d.contrato_autentique_id).catch(() => null)
        const pdfRes = await fetch(`${DRIVE}/${doc.id}/export?mimeType=application/pdf`, { headers: { Authorization: `Bearer ${tk}` } })
        if (!pdfRes.ok) throw new Error('Não consegui gerar o PDF do contrato (Google ' + pdfRes.status + ').')
        const pdf = new Uint8Array(await pdfRes.arrayBuffer())
        const criado = await criarDocumento(pdf, titulo, [
          { email: signatario, name: 'Murilo Pedroso Alves' },
          { email: emailLead, name: nome },
        ], `Olá! Segue o contrato da Mentoria Essência para assinatura eletrônica. Qualquer dúvida, é só responder pelo WhatsApp. — Ascentria`)
        const r = resumo(criado)
        Object.assign(patch, { contrato_autentique_id: criado.id, contrato_status: 'enviado', contrato_assinaturas: r.assinaturas })
        envio = criado.id
      } catch (e) { erroEnvio = (e as Error).message }
    }

    const { error: uErr } = await userClient.from('deals').update(patch).eq('id', d.id)
    if (uErr) return json({ ok: false, error: 'O contrato foi criado, mas não consegui salvar no card: ' + uErr.message, url })
    await admin.from('activities').insert({
      type: 'note', title: envio ? 'Contrato gerado e enviado para assinatura (Autentique)' : 'Contrato gerado',
      description: `${titulo}\n${url}${envio ? `\nAssinam: ${signatario} e ${emailLead}` : ''}`,
      deal_id: d.id, done: true, done_at: agora, created_by: user.id, assigned_to: user.id,
    })
    return json({ ok: true, url, doc_id: doc.id, dono, signatario_contratado: signatario, enviado: !!envio, erro_envio: erroEnvio, assinaturas: patch.contrato_assinaturas })
  } catch (e) {
    console.error('contrato', (e as Error).message)
    return json({ ok: false, error: (e as Error).message })
  }
})

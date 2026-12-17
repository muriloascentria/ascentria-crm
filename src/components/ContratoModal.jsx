import { useEffect, useState } from 'react'
import { invokeFn, supabase } from '../lib/supabase'
import { useApp } from '../lib/store'
import { fmtDateTime } from '../lib/utils'
import { Field, Modal } from './ui'

export const TIPO_NOME = { novo: 'Contrato novo', renovacao: 'Renovação', upgrade: 'Upgrade' }
const FORMAS = ['Pix', 'Pix + cartão de crédito', 'Cartão de crédito', 'Boleto', 'Pix + boleto']
const hojeISO = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10)
const maisUmAno = (ym) => `${Number(ym.slice(0, 4)) + 1}${ym.slice(4)}`
const num = (t) => {
  let s = String(t ?? '').replace(/[^\d,.-]/g, '')
  if (!s) return null
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.')
  else if ((s.match(/\./g) ?? []).length > 1 || /\.\d{3}$/.test(s)) s = s.replace(/\./g, '')
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}
const brl = (v) => (v == null ? '' : v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }))

const r2 = (v) => Math.round(v * 100) / 100
// cronograma de parcelas: [{ qtd, valor }] em ordem (parcelas de mesmo valor agrupadas)
const nCron = (c) => (c || []).reduce((a, x) => a + x.qtd, 0)
const somaCron = (c) => r2((c || []).reduce((a, x) => a + x.qtd * x.valor, 0))
function descCron(c) {
  let i = 1
  return (c || []).map((x) => { const de = i, ate = i + x.qtd - 1; i += x.qtd; return `${x.qtd} × ${brl(x.valor)} (${de === ate ? `${de}ª` : `${de}ª a ${ate}ª`})` }).join(' + ')
}
/** Parcelas iguais: quantas parcelas de `valor` cabem no restante (a sobra vira uma última parcela menor). */
function calcIguais(restante, valor) {
  const k = Math.floor((restante + 0.005) / valor), sobra = r2(restante - k * valor)
  return { k, sobra }
}
/** Escalonadas: começa em `inicial` e sobe `aumento` a cada `meses` parcelas, até fechar o restante (a última é o que faltar). */
function calcEscalonado(restante, inicial, aumento, meses) {
  const c = []
  let falta = r2(restante), i = 0
  while (falta > 0.009 && i < 120) {
    const v = r2(Math.min(inicial + Math.floor(i / meses) * aumento, falta))
    if (c.length && Math.abs(c[c.length - 1].valor - v) < 0.005) c[c.length - 1].qtd++
    else c.push({ qtd: 1, valor: v })
    falta = r2(falta - v); i++
  }
  return falta > 0.009 ? null : c
}

async function chamar(body) {
  const { data, error } = await invokeFn('contrato', { body })
  let msg = error?.message
  if (error) { try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch { /* mantém */ } }
  if (!msg && data?.ok === false) msg = data.error
  if (msg) throw new Error(msg)
  return data
}

function Copiar({ label, valor }) {
  const [ok, setOk] = useState(false)
  if (!valor) return null
  return (
    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
      <span className="small muted" style={{ minWidth: 92 }}>{label}</span>
      <code className="small" style={{ background: 'var(--surface-2)', padding: '3px 8px', borderRadius: 6 }}>{valor}</code>
      <button type="button" className="btn ghost sm" onClick={() => { navigator.clipboard?.writeText(valor); setOk(true); setTimeout(() => setOk(false), 1500) }}>{ok ? '✓ copiado' : 'Copiar'}</button>
    </div>
  )
}

/**
 * Contrato da Mentoria Essência: a vendedora preenche os dados do lead, o CRM cria o contrato no Google Docs
 * (Drive dela), gera o PDF e envia para assinatura pela Autentique (Murilo + lead, por e-mail).
 * A Autentique avisa o CRM a cada assinatura; quando todos assinam, o card fica "assinado".
 */
function ContratoMentoria({ deal, contato, onClose, onSaved }) { // contato opcional: { name }
  const { settings, toast } = useApp()
  const signatario = settings?.contract_signer_email || 'murilo@ascentria.com.br'
  const salvo = deal.contrato || null
  const [estado, setEstado] = useState({ url: deal.contrato_url, status: deal.contrato_status, em: deal.contrato_gerado_em, assinaturas: deal.contrato_assinaturas || null, pdf: deal.contrato_pdf_url || null, autentique: !!deal.contrato_autentique_id })
  const [busy, setBusy] = useState(false)
  const [erro, setErro] = useState('')
  const [f, setF] = useState(() => {
    const hoje = hojeISO()
    return {
      nome: contato?.name || deal.title || '', email: '', cpf: '', endereco: '', bairro: '', cidade_uf: '',
      // condição oficial da Mentoria (Murilo, 04/12/2026): entrada de R$ 2.500 + 6x de R$ 1.582,83 (já vem preenchida; dá para mudar)
      valor_total: 'R$ 11.997,00', forma_pagamento: 'Pix + cartão de crédito', entrada: 'R$ 2.500,00', num_parcelas: '6', valor_parcela: 'R$ 1.582,83', parcelamento: 'iguais', vencimentos: '', clausula_especial: '',
      data: hoje, vigencia_inicio: hoje.slice(0, 7), vigencia_fim: maisUmAno(hoje.slice(0, 7)),
      // tipo de contrato (Murilo, 17/12/2026): novo, renovação ou upgrade; card com "Renovação"/"Upgrade" no nome já abre no tipo certo
      tipo_contrato: /renova/i.test(deal.title || '') ? 'renovacao' : /upgrade/i.test(deal.title || '') ? 'upgrade' : 'novo',
      ...(salvo || {}),
    }
  })
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }))
  // mudou algo do pagamento em parcelas iguais: a conta feita antes (com última parcela diferente) deixa de valer
  const setPag = (k, v) => setF((x) => ({ ...x, [k]: v, ...(x.parcelamento !== 'escalonado' ? { cronograma: null } : {}) }))
  const [opcoes, setOpcoes] = useState(null) // escolhas quando a conta das parcelas iguais não fecha exata
  const escalonado = f.parcelamento === 'escalonado'
  const personalizado = f.parcelamento === 'personalizado'
  // entrada dividida em mais de um pagamento (ex.: R$ 1.000 até 11/11 e R$ 1.500 até 30/11): o campo "entrada" guarda a soma
  const entradas = Array.isArray(f.entradas) && f.entradas.length ? f.entradas : [{ valor: '', data: '' }, { valor: '', data: '' }]
  const setEntradas = (lista) => setF((x) => {
    const soma = r2(lista.reduce((a, e) => a + (num(e.valor) ?? 0), 0))
    return { ...x, entradas: lista, entrada: soma > 0 ? brl(soma) : '', ...(x.parcelamento !== 'escalonado' && x.parcelamento !== 'personalizado' ? { cronograma: null } : {}) }
  })
  // parcelas personalizadas: a consultora escreve cada grupo (ex.: 4 × R$ 650,00 e depois 8 × R$ 862,12)
  const grupos = Array.isArray(f.grupos) && f.grupos.length ? f.grupos : [{ qtd: '', valor: '' }, { qtd: '', valor: '' }]
  const setGrupos = (lista) => setF((x) => ({ ...x, grupos: lista }))
  const cronPers = grupos.map((g) => ({ qtd: Number(String(g.qtd || '').replace(/\D/g, '')) || 0, valor: num(g.valor) ?? 0 })).filter((g) => g.qtd > 0 && g.valor > 0)

  // renovação/upgrade: puxa os dados do último contrato assinado da mentorada (mesmo contato ou mesmo nome no contrato)
  const [anterior, setAnterior] = useState(null)
  const renov = f.tipo_contrato === 'renovacao' || f.tipo_contrato === 'upgrade'
  useEffect(() => {
    if (!renov || anterior) return
    let vivo = true
    ;(async () => {
      const cols = 'id, title, contrato, contrato_assinado_em'
      let { data } = deal.contact_id
        ? await supabase.from('deals').select(cols).eq('contact_id', deal.contact_id).eq('contrato_status', 'assinado').neq('id', deal.id).order('contrato_assinado_em', { ascending: false }).limit(1)
        : { data: [] }
      if (!data?.length && f.nome) {
        ({ data } = await supabase.from('deals').select(cols).ilike('contrato->>nome', f.nome.trim()).eq('contrato_status', 'assinado').neq('id', deal.id).order('contrato_assinado_em', { ascending: false }).limit(1))
      }
      const a = data?.[0]
      if (!vivo || !a?.contrato) { if (vivo) setAnterior({ nada: true }); return }
      setAnterior(a)
      const c = a.contrato
      const dataAnt = /^\d{4}-\d{2}-\d{2}$/.test(c.data || '') ? c.data : (a.contrato_assinado_em || '').slice(0, 10)
      // vigência sugerida: começa no mês seguinte ao fim da vigência anterior
      const prox = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}` }
      setF((x) => ({
        ...x,
        nome: x.nome || c.nome || '', email: x.email || c.email || '', cpf: x.cpf || c.cpf || '',
        endereco: x.endereco || c.endereco || '', bairro: x.bairro || c.bairro || '', cidade_uf: x.cidade_uf || c.cidade_uf || '',
        contrato_anterior_data: x.contrato_anterior_data || dataAnt,
        ...(!salvo && /^\d{4}-\d{2}$/.test(c.vigencia_fim || '') ? { vigencia_inicio: prox(c.vigencia_fim), vigencia_fim: maisUmAno(prox(c.vigencia_fim)) } : {}),
      }))
    })()
    return () => { vivo = false }
  }, [renov]) // eslint-disable-line react-hooks/exhaustive-deps

  // nome e e-mail do lead vêm do contato, se já estiverem cadastrados
  useEffect(() => {
    if (!deal.contact_id) return
    supabase.from('contacts').select('name, email').eq('id', deal.contact_id).single().then(({ data }) => {
      if (!data) return
      setF((x) => ({ ...x, email: x.email || data.email || '', nome: salvo?.nome || x.nome || data.name || '' }))
    })
  }, [deal.contact_id]) // eslint-disable-line react-hooks/exhaustive-deps

  // conta das parcelas: (total − entrada) ÷ parcelas
  const total = num(f.valor_total), entrada = num(f.entrada) ?? 0, nParc = Number(String(f.num_parcelas).replace(/\D/g, '')) || 0
  const sugestaoParcela = total != null && nParc > 0 ? Math.round(((total - entrada) / nParc) * 100) / 100 : null
  // número de parcelas em branco, mas com o valor da parcela: deduz pela conta (ex.: 9.497 ÷ 949,70 = 10)
  const vParc = num(f.valor_parcela)
  const restante = total != null ? Math.round((total - entrada) * 100) / 100 : null
  // à vista: forma de pagamento "à vista" ou nº de parcelas digitado como 0 → 0 parcelas é permitido
  const aVista = /vista/i.test(String(f.forma_pagamento || '')) || String(f.num_parcelas ?? '').trim() === '0'
  const nDeduzido = !nParc && vParc && restante > 0 && Math.round(restante / vParc) >= 1 && Math.abs(restante - Math.round(restante / vParc) * vParc) < 1 ? Math.round(restante / vParc) : null
  const cron = personalizado ? (cronPers.length ? cronPers : null) : (f.cronograma?.length ? f.cronograma : null)
  // até R$ 1,00 de diferença é arredondamento das parcelas (ex.: 2.500 + 6 × 1.582,83 = 11.996,98): conta como fechado, sem aviso
  const cronFecha = cron && total != null && Math.abs(entrada + somaCron(cron) - total) < 1
  // diferença de centavos (arredondamento): só avisa, não trava a emissão
  const cronDif = cron && total != null ? r2(total - entrada - somaCron(cron)) : 0
  const cronQuase = cron && total != null && Math.abs(cronDif) < 1
  const calcular = () => {
    setErro(''); setOpcoes(null)
    if (total == null) return setErro('Informe o valor total antes de calcular.')
    if (!(restante > 0.009)) return setErro('A entrada já cobre o valor total: não há parcelas.')
    if (!escalonado) {
      if (!(vParc > 0)) return setErro('Informe o valor de cada parcela para calcular.')
      const { k, sobra } = calcIguais(restante, vParc)
      if (k < 1) return setErro(`A parcela de ${brl(vParc)} é maior que o valor que falta (${brl(restante)}).`)
      // diferença de até R$ 1,00 é arredondamento de centavos (Murilo, 04/12/2026): fecha com parcelas iguais, sem perguntar
      const nPerto = Math.round(restante / vParc)
      if (nPerto >= 1 && Math.abs(restante - nPerto * vParc) < 1) { setF((x) => ({ ...x, num_parcelas: String(nPerto), cronograma: null })); return }
      if (sobra < 0.01) { setF((x) => ({ ...x, num_parcelas: String(k), cronograma: null })); return }
      setOpcoes({ k, sobra, v: vParc })
      return
    }
    const ini = num(f.esc_inicial), aum = num(f.esc_aumento) ?? 0, meses = Number(String(f.esc_meses || '').replace(/\D/g, '')) || 0
    if (!(ini > 0)) return setErro('Informe o valor da primeira parcela.')
    if (aum < 0) return setErro('O aumento não pode ser negativo.')
    if (!(meses > 0)) return setErro('Informe a cada quantos meses a parcela sobe.')
    const c = calcEscalonado(restante, ini, aum, meses)
    if (!c) return setErro('Com esses valores passaria de 120 parcelas. Aumente a parcela inicial ou o aumento.')
    setF((x) => ({ ...x, cronograma: c, num_parcelas: String(nCron(c)), valor_parcela: brl(c[0].valor) }))
  }
  const parcelaConfere = sugestaoParcela == null || !f.valor_parcela || Math.abs(((num(f.valor_parcela) ?? 0) - sugestaoParcela) * (nParc || 1)) < 1

  // 1º passo: confere os dados e mostra o resumo para a consultora revisar com o lead (nada é enviado ainda)
  const [revisar, setRevisar] = useState(null)
  const [conferi, setConferi] = useState(false)
  // prévia: gera o documento no Drive sem enviar para assinatura, para ler o contrato como vai ficar
  const [previa, setPrevia] = useState(null)
  const verPrevia = async () => {
    if (!revisar) return
    setErro(''); setBusy(true)
    const aba = window.open('', '_blank')
    try {
      const r = await chamar({ action: 'gerar', deal_id: deal.id, dados: revisar.dados, enviar: false, previa: true })
      setPrevia({ url: r.url, id: r.doc_id })
      if (aba) aba.location.href = r.url
    } catch (err) { if (aba) aba.close(); setErro(err.message); toast(err.message, 'err') } finally { setBusy(false) }
  }
  const gerar = (e) => {
    e.preventDefault()
    setErro('')
    // número de parcelas: obrigatório quando sobra valor depois da entrada (sem ele o contrato saía com "0 parcelas")
    if (total == null) return setErro('Informe o valor total.')
    // texto no lugar do número ou do valor das parcelas (ex.: "A ser definido até 10/02/2027"): acordo com o lead,
    // vai como está para o contrato, sem conta (pedido do Murilo em 09/12/2026)
    const textual = (v) => /[a-zà-ú]{3,}/i.test(String(v || '').replace(/R\$/gi, '').replace(/\b(vezes|parcelas?)\b/gi, ''))
    if (textual(f.num_parcelas) || textual(f.valor_parcela)) {
      // acordo com o lead: parcelas ainda não definidas; o texto escrito vai como está para o contrato
      const dados = { ...f, parcelas_a_definir: true, cronograma: null, parcelamento: 'iguais', num_parcelas: String(f.num_parcelas || '').trim() || 'a definir', valor_parcela: String(f.valor_parcela || '').trim() || 'a definir' }
      if (f.entrada_dividida) {
        const ok = entradas.filter((e) => num(e.valor) > 0)
        if (ok.length < 1) return setErro('Entrada dividida: informe o valor de cada pagamento da entrada.')
        if (ok.some((e) => !e.data)) return setErro('Entrada dividida: informe a data de cada pagamento da entrada.')
        dados.entradas = ok.map((e) => ({ valor: num(e.valor), data: e.data }))
      } else delete dados.entradas
      const avisos = ['O número ou o valor das parcelas está em texto: o contrato sai com esse texto, como está.']
      if (String(f.cpf || '').replace(/\D/g, '').length !== 11) avisos.push('O CPF não tem 11 números.')
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(f.email || '').trim())) avisos.push('O e-mail parece incompleto: é para ele que vai o pedido de assinatura.')
      if (estado.status === 'assinado') avisos.push('Já existe um contrato assinado neste card. Este novo contrato passa a ser o do card; o assinado continua no Drive e na Autentique.')
      setConferi(false); setPrevia(null)
      return setRevisar({ dados, n: 0, avisos })
    }
    if (escalonado && !cron) return setErro('Parcelas escalonadas: preencha os campos e clique em "Calcular parcelas".')
    if (personalizado && !cron) return setErro('Parcelas personalizadas: preencha a quantidade e o valor de cada grupo de parcelas.')
    if (f.entrada_dividida) {
      const ok = entradas.filter((e) => num(e.valor) > 0)
      if (ok.length < 1) return setErro('Entrada dividida: informe o valor de cada pagamento da entrada.')
      if (ok.some((e) => !e.data)) return setErro('Entrada dividida: informe a data de cada pagamento da entrada.')
    }
    if (cron && !cronFecha && !cronQuase) return setErro(personalizado
      ? `As parcelas não fecham o total: entrada ${brl(entrada)} + parcelas ${brl(somaCron(cron))} = ${brl(r2(entrada + somaCron(cron)))}, mas o total é ${brl(total)} (diferença de ${brl(r2(total - entrada - somaCron(cron)))}).`
      : `As parcelas calculadas não fecham mais o total (entrada ${brl(entrada)} + parcelas ${brl(somaCron(cron))} ≠ ${brl(total)}). Clique em "Calcular" de novo.`)
    const n = cron ? nCron(cron) : (nParc || nDeduzido || 0)
    if (restante > 0.01 && !n && !aVista) return setErro('Informe o número de parcelas (o valor total é maior que a entrada). Se o pagamento for à vista, coloque 0.')
    // parcela em branco: usa a conta (total − entrada ÷ parcelas)
    const dados = cron
      ? { ...f, parcelas_a_definir: false, cronograma: cron, num_parcelas: String(n), valor_parcela: brl(cron[0].valor) }
      : { ...f, parcelas_a_definir: false, cronograma: null, num_parcelas: n ? String(n) : (aVista ? '0' : ''), valor_parcela: f.valor_parcela || (n ? brl(Math.round((restante / n) * 100) / 100) : '') }
    if (f.entrada_dividida) dados.entradas = entradas.filter((e) => num(e.valor) > 0).map((e) => ({ valor: num(e.valor), data: e.data }))
    else delete dados.entradas
    const avisos = []
    if (cron && !cronFecha && cronQuase) avisos.push(`Entrada + parcelas dão ${brl(r2(entrada + somaCron(cron)))}: ${cronDif > 0 ? 'faltam' : 'sobram'} ${brl(Math.abs(cronDif))} em relação ao total de ${brl(total)}. O contrato pode ser emitido assim.`)
    const cpf = String(f.cpf || '').replace(/\D/g, '')
    if (cpf.length !== 11) avisos.push(`O CPF tem ${cpf.length} números (o certo são 11).`)
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(f.email || '').trim())) avisos.push('O e-mail parece incompleto: é para ele que vai o pedido de assinatura.')
    const vP = num(dados.valor_parcela)
    if (!cron && n && vP != null && Math.abs(entrada + n * vP - total) > 1) avisos.push(`A conta não fecha: entrada ${brl(entrada)} + ${n} × ${brl(vP)} = ${brl(entrada + n * vP)}, mas o total é ${brl(total)}.`)
    if (!/\d{5}-?\d{3}/.test(`${f.endereco} ${f.bairro} ${f.cidade_uf}`)) avisos.push('Não achei o CEP no endereço (confira se precisa).')
    if (!String(f.vencimentos || '').trim() && n) avisos.push('Os vencimentos das parcelas estão em branco.')
    if (estado.status === 'assinado') avisos.push('Já existe um contrato assinado neste card. Este novo contrato passa a ser o do card; o assinado continua no Drive e na Autentique.')
    setConferi(false); setPrevia(null)
    setRevisar({ dados, n, avisos })
  }
  // 2º passo: depois de conferir, gera o contrato e envia para assinatura
  const enviar = async () => {
    if (!revisar) return
    setErro('')
    setBusy(true)
    try {
      const { dados } = revisar
      const r = await chamar({ action: 'gerar', deal_id: deal.id, dados, previa_doc_id: previa?.id || null })
      // e-mail do lead fica salvo no contato para as próximas vezes
      if (f.email && deal.contact_id) await supabase.from('contacts').update({ email: f.email.trim() }).eq('id', deal.contact_id)
      setEstado({ url: r.url, status: r.enviado ? 'enviado' : 'gerado', em: new Date().toISOString(), assinaturas: r.assinaturas || null, pdf: null, autentique: !!r.enviado })
      if (r.enviado) toast('Contrato enviado para assinatura (Murilo e lead)')
      else if (r.erro_envio) { setErro('O contrato foi gerado, mas não foi enviado para assinatura: ' + r.erro_envio); toast('Contrato gerado, mas o envio falhou', 'err') }
      else toast('Contrato gerado no Google Docs')
      setF(dados)
      setRevisar(null)
      onSaved?.()
    } catch (err) {
      setErro(err.message); toast(err.message, 'err')
    } finally { setBusy(false) }
  }
  const atualizar = async () => {
    setBusy(true)
    try {
      const r = await chamar({ action: 'status', deal_id: deal.id })
      setEstado((s) => ({ ...s, status: r.status, assinaturas: r.assinaturas, pdf: r.pdf || s.pdf }))
      onSaved?.()
    } catch (err) { toast(err.message, 'err') } finally { setBusy(false) }
  }
  const marcarAssinado = async (desfazer) => {
    setBusy(true)
    try {
      await chamar({ action: 'assinado', deal_id: deal.id, desfazer })
      setEstado((s) => ({ ...s, status: desfazer ? (s.autentique ? 'enviado' : 'gerado') : 'assinado' }))
      toast(desfazer ? 'Contrato voltou para "aguardando assinatura"' : 'Contrato marcado como assinado')
      onSaved?.()
    } catch (err) { toast(err.message, 'err') } finally { setBusy(false) }
  }
  const titulo = estado.status === 'assinado' ? '✅ Contrato assinado por todos'
    : estado.status === 'recusado' ? '⛔ O contrato foi recusado'
    : estado.status === 'enviado' ? '📨 Enviado para assinatura — aguardando'
    : '✍️ Contrato gerado — ainda não enviado para assinatura'

  return (
    <Modal stack wide title={`📄 ${f.tipo_contrato && f.tipo_contrato !== 'novo' ? `Contrato de ${TIPO_NOME[f.tipo_contrato]}` : 'Contrato'} — Mentoria Essência`} onClose={onClose}
      footer={<>
        <span className="grow" />
        {revisar ? (
          <>
            <button className="btn" type="button" onClick={() => setRevisar(null)} disabled={busy}>← Voltar e corrigir</button>
            <button className="btn" type="button" onClick={verPrevia} disabled={busy}>{busy ? 'Gerando…' : '👁 Ver o contrato (sem enviar)'}</button>
            <button className="btn primary" type="button" onClick={enviar} disabled={busy || !conferi}>
              {busy ? 'Enviando…' : '✓ Está tudo certo: enviar para assinatura'}
            </button>
          </>
        ) : (
          <>
            <button className="btn" type="button" onClick={onClose}>Fechar</button>
            <button className="btn primary" form="contratoform" disabled={busy}>
              {estado.url ? 'Revisar e reenviar' : 'Revisar antes de enviar'}
            </button>
          </>
        )}
      </>}>
      {estado.url && (
        <div className="card stack" style={{ gap: 8, marginBottom: 14, background: 'var(--surface-2)' }}>
          <div className="between wrap" style={{ gap: 8 }}>
            <div>
              <b>{titulo}</b>
              {estado.em && <div className="small muted">Gerado em {fmtDateTime(estado.em)}</div>}
            </div>
            <div className="row" style={{ gap: 6 }}>
              {estado.pdf && <a className="btn sm primary" href={estado.pdf} target="_blank" rel="noreferrer">PDF assinado ↗</a>}
              {deal.contrato_arquivo_url && <a className="btn sm" href={deal.contrato_arquivo_url} target="_blank" rel="noreferrer" title="Cópia na pasta Contratos_Assinados › Mentoria_Essência">📁 Na pasta de assinados ↗</a>}
              <a className="btn sm" href={estado.url} target="_blank" rel="noreferrer">Ver contrato ↗</a>
              {estado.autentique && estado.status !== 'assinado' && <button type="button" className="btn ghost sm" onClick={atualizar} disabled={busy}>↻ Atualizar</button>}
            </div>
          </div>
          {estado.autentique && (estado.assinaturas || []).map((a, i) => (
            <div key={i} className="small">
              {a.assinado_em ? '✅' : a.recusado_em ? '⛔' : a.visto_em ? '👀' : '⏳'} <b>{a.nome || a.email}</b> <span className="muted">{a.email}</span>
              {' — '}{a.assinado_em ? `assinou em ${fmtDateTime(a.assinado_em)}` : a.recusado_em ? `recusou em ${fmtDateTime(a.recusado_em)}` : a.visto_em ? 'abriu, ainda não assinou' : 'aguardando'}
            </div>
          ))}
          {estado.status === 'enviado' && <div className="small muted">O e-mail da Autentique já foi para os dois. Este quadro se atualiza sozinho quando cada um assinar.</div>}
          {!estado.autentique && estado.status !== 'assinado' && (
            <>
              <div className="small">Para pedir as assinaturas pelo Google: no contrato, <b>Ferramentas → Assinatura eletrônica → Solicitar assinatura</b>, com os dois e-mails abaixo.</div>
              <Copiar label="Signatário 1" valor={signatario} />
              <Copiar label="Signatário 2" valor={f.email} />
              <div><button type="button" className="btn ghost sm" onClick={() => marcarAssinado(false)} disabled={busy}>✓ Marcar como assinado</button></div>
            </>
          )}
          {estado.status === 'assinado' && !estado.autentique && <div><button type="button" className="btn ghost sm" onClick={() => marcarAssinado(true)} disabled={busy}>Desfazer "assinado"</button></div>}
          {estado.url && estado.status !== 'assinado' && <div className="small muted">Precisa corrigir algo? Ajuste os campos abaixo e clique em "Corrigir e reenviar": o envio anterior é cancelado e um novo vai para os dois.</div>}
        </div>
      )}
      {revisar && (() => {
        const d = revisar.dados
        const mes = (ym) => { const [y, m] = String(ym || '').split('-'); return m ? `${m}/${y}` : '—' }
        const linhas = [
          ['Tipo de contrato', TIPO_NOME[d.tipo_contrato] || TIPO_NOME.novo],
          ...(d.tipo_contrato && d.tipo_contrato !== 'novo' ? [['Contrato anterior', d.contrato_anterior_data ? String(d.contrato_anterior_data).split('-').reverse().join('/') : 'não informado']] : []),
          ['Nome completo', d.nome], ['CPF', d.cpf], ['E-mail (assinatura)', d.email],
          ['Endereço', d.endereco], ['Bairro', d.bairro], ['Cidade - UF', d.cidade_uf],
          ['Valor total', brl(num(d.valor_total))], ['Forma de pagamento', d.forma_pagamento],
          ['Entrada', d.entradas?.length ? `${brl(num(d.entrada))}, em ${d.entradas.length} pagamento(s): ${d.entradas.map((e) => `${brl(e.valor)} até ${String(e.data).split('-').reverse().join('/')}`).join(' e ')}` : d.entrada ? brl(num(d.entrada)) : 'sem entrada'],
          ['Parcelas', d.parcelas_a_definir ? `Número: ${d.num_parcelas} · Valor: ${d.valor_parcela}` : d.cronograma?.length > 1 ? `${revisar.n} parcelas${d.parcelamento === 'escalonado' ? ' escalonadas' : ''}, sem juros: ${descCron(d.cronograma)}` : revisar.n ? `${revisar.n} parcela(s) de ${brl(num(d.valor_parcela))}` : '0 parcelas (pagamento à vista)'],
          ['Vencimentos', d.vencimentos || '—'],
          ['Data do contrato', String(d.data || '').split('-').reverse().join('/')], ['Vigência', `${mes(d.vigencia_inicio)} a ${mes(d.vigencia_fim)}`],
          ['Cláusula especial', d.clausula_especial || 'nenhuma'],
        ]
        return (
          <div className="stack contrato-revisao" style={{ gap: 12 }}>
            <div className="passo" style={{ margin: 0 }}>
              <div className="passo-tit">🔎 Confira os dados antes de enviar</div>
              <div className="small">Leia com o lead, campo por campo. É exatamente isto que vai para o contrato e para a assinatura.</div>
            </div>
            <table className="revisao-tabela" style={{ width: '100%', borderCollapse: 'collapse' }}>
              <tbody>
                {linhas.map(([k, v]) => (
                  <tr key={k} style={{ borderBottom: '1px solid var(--border, #e5e5e5)' }}>
                    <td style={{ padding: '10px 12px 10px 0', color: 'var(--muted)', whiteSpace: 'nowrap', verticalAlign: 'top' }}>{k}</td>
                    <td style={{ padding: '10px 0', fontWeight: 700, wordBreak: 'break-word' }}>{v || <span className="late">— em branco —</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {revisar.avisos.length > 0 && (
              <div className="card" style={{ background: '#fff4e5', borderColor: '#f0b35b' }}>
                <b>⚠ Atenção</b>
                <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>{revisar.avisos.map((a) => <li key={a}>{a}</li>)}</ul>
              </div>
            )}
            <label className="row" style={{ gap: 8, alignItems: 'center', fontWeight: 600 }}>
              <input type="checkbox" checked={conferi} onChange={(e) => setConferi(e.target.checked)} />
              Conferi todos os dados e estão corretos
            </label>
            {previa && <div className="small">Prévia gerada (não foi enviada a ninguém): <a href={previa.url} target="_blank" rel="noreferrer">abrir o contrato no Google Docs</a>. Se estiver certo, marque a conferência e envie.</div>}
            {erro && <div className="small late">{erro}</div>}
          </div>
        )
      })()}
      <form id="contratoform" onSubmit={gerar} className="stack contrato-form" style={{ gap: 12, display: revisar ? 'none' : undefined }}>
        <div className="small muted">Os campos abaixo entram no modelo do contrato. Valores por extenso, datas e vigência são escritos automaticamente.</div>
        <div className="stack" style={{ gap: 6 }}>
          <b>Tipo de contrato</b>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {Object.entries(TIPO_NOME).map(([k, nome]) => (
              <button key={k} type="button" className={`btn sm${(f.tipo_contrato || 'novo') === k ? '' : ' ghost'}`} onClick={() => set('tipo_contrato', k)}>{nome}</button>
            ))}
          </div>
          {renov && (
            <div className="small muted">
              {anterior?.contrato
                ? <>Dados puxados do contrato anterior ({anterior.title}{f.contrato_anterior_data ? `, de ${String(f.contrato_anterior_data).split('-').reverse().join('/')}` : ''}). Confira e ajuste valores, parcelas e vigência.</>
                : anterior?.nada ? 'Não achei contrato anterior assinado desta mentorada no CRM: preencha os dados à mão.' : 'Buscando o contrato anterior…'}
            </div>
          )}
          {renov && (
            <Field label="Data do contrato anterior">
              <input className="input" type="date" value={f.contrato_anterior_data || ''} onChange={(e) => set('contrato_anterior_data', e.target.value)} />
            </Field>
          )}
        </div>
        <h3 style={{ margin: '4px 0 0' }}>Contratante</h3>
        <div className="grid2">
          <Field label="Nome completo"><input className="input" value={f.nome} onChange={(e) => set('nome', e.target.value)} required /></Field>
          <Field label="E-mail (para a assinatura)"><input className="input" type="email" value={f.email} onChange={(e) => set('email', e.target.value)} required /></Field>
        </div>
        <div className="grid2">
          <Field label="CPF"><input className="input" value={f.cpf} onChange={(e) => set('cpf', e.target.value)} placeholder="000.000.000-00" required /></Field>
          <Field label="Cidade - UF"><input className="input" value={f.cidade_uf} onChange={(e) => set('cidade_uf', e.target.value)} placeholder="Curitiba - PR" required /></Field>
        </div>
        <div className="grid2">
          <Field label="Endereço (rua e número)"><input className="input" value={f.endereco} onChange={(e) => set('endereco', e.target.value)} placeholder="Rua Exemplo, 123, apto 45" required /></Field>
          <Field label="Bairro"><input className="input" value={f.bairro} onChange={(e) => set('bairro', e.target.value)} required /></Field>
        </div>

        <h3 style={{ margin: '8px 0 0' }}>Valor e pagamento</h3>
        <div className="grid2">
          <Field label="Valor total"><input className="input" value={f.valor_total} onChange={(e) => setPag('valor_total', e.target.value)} required /></Field>
          <Field label="Forma de pagamento">
            <input className="input" list="formas-pagto" value={f.forma_pagamento} onChange={(e) => set('forma_pagamento', e.target.value)} required />
            <datalist id="formas-pagto">{FORMAS.map((x) => <option key={x} value={x} />)}</datalist>
          </Field>
        </div>
        <div className="grid2">
          <Field label={f.entrada_dividida ? 'Entrada (soma dos pagamentos abaixo)' : 'Entrada (via Pix, na data de hoje)'}>
            <input className="input" value={f.entrada} onChange={(e) => setPag('entrada', e.target.value)} placeholder="R$ 1.997,00" readOnly={!!f.entrada_dividida} />
            <label className="row small" style={{ gap: 6, alignItems: 'center', marginTop: 4 }}>
              <input type="checkbox" checked={!!f.entrada_dividida} onChange={(e) => { const on = e.target.checked; setF((x) => ({ ...x, entrada_dividida: on, ...(on ? {} : { entradas: null }) })); if (on) setEntradas(entradas) }} />
              Entrada dividida em mais de um pagamento (com datas)
            </label>
          </Field>
          <Field label="Tipo de parcelamento">
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className={`btn sm ${!escalonado && !personalizado ? 'primary' : ''}`} onClick={() => { setOpcoes(null); setF((x) => ({ ...x, parcelamento: 'iguais', cronograma: null })) }}>Parcelas iguais</button>
              <button type="button" className={`btn sm ${escalonado ? 'primary' : ''}`} onClick={() => { setOpcoes(null); setF((x) => ({ ...x, parcelamento: 'escalonado', cronograma: null })) }}>Parcelas escalonadas</button>
              <button type="button" className={`btn sm ${personalizado ? 'primary' : ''}`} onClick={() => { setOpcoes(null); setF((x) => ({ ...x, parcelamento: 'personalizado', cronograma: null })) }}>Personalizado</button>
            </div>
          </Field>
        </div>
        {f.entrada_dividida && (
          <div className="card stack" style={{ gap: 6, background: 'var(--surface-2)' }}>
            <b className="small">Pagamentos da entrada</b>
            {entradas.map((e, i) => (
              <div key={i} className="row" style={{ gap: 6, alignItems: 'center' }}>
                <span className="small muted" style={{ minWidth: 22 }}>{i + 1}º</span>
                <input className="input grow" value={e.valor} placeholder="R$ 1.000,00" onChange={(ev) => setEntradas(entradas.map((y, j) => (j === i ? { ...y, valor: ev.target.value } : y)))} />
                <span className="small muted">até</span>
                <input className="input" type="date" value={e.data} onChange={(ev) => setEntradas(entradas.map((y, j) => (j === i ? { ...y, data: ev.target.value } : y)))} />
                {entradas.length > 1 && <button type="button" className="btn ghost sm" onClick={() => setEntradas(entradas.filter((_, j) => j !== i))}>✕</button>}
              </div>
            ))}
            <div><button type="button" className="btn ghost sm" onClick={() => setEntradas([...entradas, { valor: '', data: '' }])}>+ pagamento</button></div>
          </div>
        )}
        {personalizado ? (
          <div className="card stack" style={{ gap: 6, background: 'var(--surface-2)' }}>
            <b className="small">Grupos de parcelas, na ordem</b>
            {grupos.map((g, i) => (
              <div key={i} className="row" style={{ gap: 6, alignItems: 'center' }}>
                <input className="input" style={{ width: 70 }} inputMode="numeric" value={g.qtd} placeholder="4" onChange={(ev) => setGrupos(grupos.map((y, j) => (j === i ? { ...y, qtd: ev.target.value } : y)))} />
                <span className="small muted">parcela(s) de</span>
                <input className="input grow" value={g.valor} placeholder="R$ 650,00" onChange={(ev) => setGrupos(grupos.map((y, j) => (j === i ? { ...y, valor: ev.target.value } : y)))} />
                {grupos.length > 1 && <button type="button" className="btn ghost sm" onClick={() => setGrupos(grupos.filter((_, j) => j !== i))}>✕</button>}
              </div>
            ))}
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <button type="button" className="btn ghost sm" onClick={() => setGrupos([...grupos, { qtd: '', valor: '' }])}>+ grupo de parcelas</button>
              {total != null && cron && !cronFecha && r2(total - entrada - somaCron(cron)) > 0 && (
                <button type="button" className="btn ghost sm" onClick={() => setGrupos([...grupos.filter((g) => num(g.valor) > 0 && Number(String(g.qtd).replace(/\D/g, '')) > 0), { qtd: '1', valor: brl(r2(total - entrada - somaCron(cron))) }])}>
                  + última parcela de {brl(r2(total - entrada - somaCron(cron)))} para fechar
                </button>
              )}
            </div>
            <span className="small muted">Escreva cada grupo de parcelas de mesmo valor, na ordem em que vencem. Ex.: 4 parcelas de R$ 650,00 e depois 8 parcelas de R$ 862,12.</span>
          </div>
        ) : !escalonado ? (
          <>
            <div className="grid2">
              <Field label="Valor de cada parcela" hint={sugestaoParcela != null && !cron ? (parcelaConfere ? `Pela conta: ${brl(sugestaoParcela)}` : `⚠ Pela conta daria ${brl(sugestaoParcela)} (total − entrada ÷ parcelas)`) : ''}>
                <div className="row" style={{ gap: 6 }}>
                  <input className="input grow" value={f.valor_parcela} onChange={(e) => setPag('valor_parcela', e.target.value)} placeholder="R$ 550,00" />
                  {sugestaoParcela != null && !cron && (!f.valor_parcela || !parcelaConfere) && <button type="button" className="btn ghost sm" onClick={() => setPag('valor_parcela', brl(sugestaoParcela))}>usar</button>}
                </div>
              </Field>
              <Field label="Número de parcelas" hint={nDeduzido ? `Pela conta: ${nDeduzido} parcelas` : (aVista ? 'À vista: 0 parcelas' : restante > 0.01 && !nParc ? '⚠ Obrigatório quando há valor depois da entrada (à vista: coloque 0)' : '')}>
                <div className="row" style={{ gap: 6 }}>
                  <input className="input grow" inputMode="numeric" value={f.num_parcelas} onChange={(e) => setPag('num_parcelas', e.target.value)} placeholder="10" />
                  {nDeduzido && <button type="button" className="btn ghost sm" onClick={() => setPag('num_parcelas', String(nDeduzido))}>usar</button>}
                </div>
              </Field>
            </div>
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <button type="button" className="btn sm" onClick={calcular}>🧮 Calcular nº de parcelas</button>
              <span className="small muted">Preencha a entrada e o valor da parcela que o lead consegue pagar: o CRM calcula quantas parcelas fecham o total, sem juros.</span>
            </div>
            {opcoes && (
              <div className="card stack" style={{ gap: 6, background: 'var(--surface-2)' }}>
                <div className="small">Com parcelas de <b>{brl(opcoes.v)}</b> a conta não fecha exata: sobram <b>{brl(opcoes.sobra)}</b>. Escolha como fica:</div>
                <button type="button" className="btn sm" style={{ justifyContent: 'flex-start' }} onClick={() => { setF((x) => ({ ...x, num_parcelas: String(opcoes.k + 1), cronograma: [{ qtd: opcoes.k, valor: opcoes.v }, { qtd: 1, valor: opcoes.sobra }] })); setOpcoes(null) }}>
                  {opcoes.k + 1} parcelas: {opcoes.k} × {brl(opcoes.v)} + a última de {brl(opcoes.sobra)}
                </button>
                <button type="button" className="btn sm" style={{ justifyContent: 'flex-start' }} onClick={() => { setF((x) => ({ ...x, entrada: brl(r2(entrada + opcoes.sobra)), num_parcelas: String(opcoes.k), cronograma: null })); setOpcoes(null) }}>
                  Entrada de {brl(r2(entrada + opcoes.sobra))} + {opcoes.k} × {brl(opcoes.v)}
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="grid3">
              <Field label="1ª parcela (começa com)"><input className="input" value={f.esc_inicial || ''} onChange={(e) => set('esc_inicial', e.target.value)} placeholder="R$ 400,00" /></Field>
              <Field label="Sobe quanto"><input className="input" value={f.esc_aumento || ''} onChange={(e) => set('esc_aumento', e.target.value)} placeholder="R$ 400,00" /></Field>
              <Field label="A cada quantos meses"><input className="input" inputMode="numeric" value={f.esc_meses || ''} onChange={(e) => set('esc_meses', e.target.value)} placeholder="3" /></Field>
            </div>
            <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
              <button type="button" className="btn sm" onClick={calcular}>🧮 Calcular parcelas</button>
              <span className="small muted">O CRM monta as parcelas, subindo de valor, até fechar o total sem juros. A última é o que faltar.</span>
            </div>
          </>
        )}
        {cron && (
          <div className="card stack" style={{ gap: 4, background: cronFecha ? 'var(--surface-2)' : '#fff4e5' }}>
            <b className="small">{nCron(cron)} parcelas, sem juros{escalonado ? ' (escalonadas)' : personalizado ? ' (personalizadas)' : ''}</b>
            {(() => { let i = 1; return cron.map((x, k) => { const de = i, ate = i + x.qtd - 1; i += x.qtd; return <div key={k} className="small">{de === ate ? `${de}ª parcela` : `${de}ª a ${ate}ª parcela`}: <b>{x.qtd} × {brl(x.valor)}</b> <span className="muted">= {brl(r2(x.qtd * x.valor))}</span></div> }) })()}
            <div className="small">Entrada {brl(entrada)} + parcelas {brl(somaCron(cron))} = <b>{brl(r2(entrada + somaCron(cron)))}</b> {cronFecha ? '✓ fecha o total' : cronQuase ? <span className="muted">⚠ diferença de {brl(Math.abs(cronDif))} (centavos de arredondamento): pode emitir assim</span> : <span className="late">⚠ não fecha o total de {brl(total)} (diferença de {brl(r2((total ?? 0) - entrada - somaCron(cron)))}){personalizado ? '' : ': clique em Calcular de novo'}</span>}</div>
          </div>
        )}
        <Field label="Vencimentos"><input className="input" value={f.vencimentos} onChange={(e) => set('vencimentos', e.target.value)} placeholder="Todo dia 10, de 10/11/2026 a 10/08/2027" /></Field>

        <h3 style={{ margin: '8px 0 0' }}>Datas</h3>
        <div className="grid2">
          <Field label="Data do contrato"><input className="input" type="date" value={f.data} onChange={(e) => set('data', e.target.value)} required /></Field>
          <div className="grid2">
            <Field label="Vigência: início"><input className="input" type="month" value={f.vigencia_inicio} onChange={(e) => { set('vigencia_inicio', e.target.value); if (e.target.value) set('vigencia_fim', maisUmAno(e.target.value)) }} required /></Field>
            <Field label="fim"><input className="input" type="month" value={f.vigencia_fim} onChange={(e) => set('vigencia_fim', e.target.value)} required /></Field>
          </div>
        </div>
        <h3 style={{ margin: '8px 0 0' }}>Cláusula especial <span className="small muted" style={{ fontWeight: 400 }}>(opcional)</span></h3>
        <Field hint="Só se houver alguma combinação especial com o lead. O texto entra no final do contrato, antes das assinaturas, como acordo firmado entre as partes. Deixe em branco se não houver.">
          <textarea className="textarea" style={{ minHeight: 80 }} maxLength={3000} value={f.clausula_especial || ''} onChange={(e) => set('clausula_especial', e.target.value)}
            placeholder="Ex.: O CONTRATADO concederá ao CONTRATANTE 2 (dois) encontros individuais adicionais de 1 hora durante a vigência." />
        </Field>
        {erro && <div className="small late">{erro}</div>}
        <div className="small muted">Ao enviar, o contrato é criado no Google Drive da vendedora (pasta "Contratos eCRM") e vai por e-mail, pela Autentique, para o Murilo ({signatario}) e para o lead assinarem.</div>
      </form>
    </Modal>
  )
}

const PIPE_ESIS = 'a465af9b-4756-47d0-9de5-8990ebe32f50'

/** Contrato pronto (ex.: aceite do eSIS feito no ePLAT): trazer para o CRM, abrir, editar no Google Docs e reenviar para assinatura. */
function ContratoPronto({ deal, onClose, onSaved }) {
  const { toast } = useApp()
  const produto = deal.pipeline_id === PIPE_ESIS ? 'eSIS' : (deal.contrato?.produto || 'Mentoria Essência')
  const plat = deal.custom?.contrato_plat || null
  const [d, setD] = useState({ url: deal.contrato_url, pdf: deal.contrato_arquivo_url || deal.contrato?.plat_pdf_url || null, status: deal.contrato_status, assinado: deal.contrato_assinado_em, assinaturas: deal.contrato_assinaturas || null })
  const [email, setEmail] = useState(deal.contrato?.email || '')
  const [busy, setBusy] = useState('')
  const [erro, setErro] = useState('')
  useEffect(() => {
    if (email || !deal.contact_id) return
    supabase.from('contacts').select('email').eq('id', deal.contact_id).single().then(({ data }) => { if (data?.email) setEmail(data.email) })
  }, [deal.contact_id]) // eslint-disable-line react-hooks/exhaustive-deps
  const rodar = async (acao, body = {}) => {
    setBusy(acao); setErro('')
    try {
      const r = await chamar({ action: acao, deal_id: deal.id, ...body })
      if (acao === 'importar_plat') { setD((x) => ({ ...x, url: r.url, pdf: r.pdf, status: 'assinado' })); toast('Contrato trazido do ePLAT para o CRM') }
      if (acao === 'reenviar') { setD((x) => ({ ...x, status: 'enviado', assinado: null, assinaturas: r.assinaturas || null })); toast('Contrato reenviado para assinatura') }
      if (acao === 'status') { setD((x) => ({ ...x, status: r.status || x.status, assinaturas: r.assinaturas || x.assinaturas })) }
      onSaved?.()
    } catch (e) { setErro(e.message) } finally { setBusy('') }
  }
  const quando = d.assinado ? fmtDateTime(d.assinado) : ''
  return (
    <Modal stack wide title={`📄 Contrato — ${produto}`} onClose={onClose}>
      <div className="col" style={{ gap: 12 }}>
        <div className="small">
          {d.status === 'assinado' ? `✅ Contrato aceito/assinado${quando ? ` em ${quando}` : ''}${deal.contrato?.origem === 'eplat' || plat ? ' (aceite feito no ePLAT)' : ''}.`
            : d.status === 'enviado' ? '📨 Versão editada enviada para assinatura, aguardando o cliente e o Murilo.'
            : d.url ? 'Contrato no CRM, ainda não enviado para assinatura.' : 'O contrato ainda não está no CRM.'}
        </div>
        {Array.isArray(d.assinaturas) && d.assinaturas.length > 0 && (
          <div className="small muted">{d.assinaturas.map((a) => `${a.nome || a.email}: ${a.assinado_em ? 'assinou' : a.recusado_em ? 'recusou' : 'pendente'}`).join(' · ')}</div>
        )}
        {!d.url && plat && (
          <button type="button" className="btn primary" disabled={!!busy} onClick={() => rodar('importar_plat')}>
            {busy === 'importar_plat' ? 'Trazendo…' : '📥 Trazer o contrato do ePLAT para o CRM'}
          </button>
        )}
        {(d.pdf || d.url) && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {d.pdf && <a className="btn" href={d.pdf} target="_blank" rel="noreferrer">📄 Ver contrato (PDF) ↗</a>}
            {d.url && <a className="btn" href={d.url} target="_blank" rel="noreferrer">✏️ Editar contrato ↗</a>}
          </div>
        )}
        {d.url && (
          <>
            <p className="small muted" style={{ margin: 0 }}>Para mudar o contrato: clique em <b>Editar contrato</b>, faça as alterações no documento (salva sozinho) e volte aqui para reenviar. O cliente e o Murilo recebem por e-mail o novo contrato para assinar.</p>
            <Field label="E-mail do cliente para a assinatura"><input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="btn primary" disabled={!!busy || !email}
                onClick={() => { if (window.confirm(`Reenviar o contrato editado para assinatura de ${email} e do Murilo?`)) rodar('reenviar', { email }) }}>
                {busy === 'reenviar' ? 'Enviando…' : '📨 Reenviar para assinatura'}
              </button>
              {d.status === 'enviado' && <button type="button" className="btn" disabled={!!busy} onClick={() => rodar('status')}>{busy === 'status' ? 'Consultando…' : '🔄 Ver quem já assinou'}</button>}
            </div>
          </>
        )}
        {erro && <div className="small" style={{ color: 'var(--danger, #a8432f)' }}>{erro}</div>}
      </div>
    </Modal>
  )
}

/** Contrato do eSIS (licença de uso): a vendedora preenche, o CRM gera pelo modelo do eSIS e envia pela Autentique.
 *  Depois de gerado, dá para editar o texto no Google Docs e reenviar a versão editada. */
function ContratoEsis({ deal, onClose, onSaved }) {
  const { toast } = useApp()
  const salvo = deal.contrato || null
  const [f, setF] = useState(() => ({
    nome: deal.title || '', cpf: '', registro: '', endereco: '', email: '', telefone: '',
    plano: 'anual', valor_oficial: 'R$ 3.600,00', valor_especial: '', condicao_pagamento: '', data: hojeISO(),
    ...(salvo || {}),
  }))
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }))
  const [d, setD] = useState({ url: deal.contrato_url, status: deal.contrato_status, assinaturas: deal.contrato_assinaturas || null, pdf: deal.contrato_arquivo_url || deal.contrato_pdf_url || null })
  const [busy, setBusy] = useState('')
  const [erro, setErro] = useState('')
  useEffect(() => {
    if (!deal.contact_id) return
    supabase.from('contacts').select('name, email, phone').eq('id', deal.contact_id).single().then(({ data }) => {
      if (!data) return
      setF((x) => ({ ...x, nome: salvo?.nome || x.nome || data.name || '', email: x.email || data.email || '', telefone: x.telefone || data.phone || '' }))
    })
  }, [deal.contact_id]) // eslint-disable-line react-hooks/exhaustive-deps
  const trocarPlano = (p) => setF((x) => ({ ...x, plano: p, valor_oficial: p === 'anual' && !x.valor_oficial ? 'R$ 3.600,00' : (p === 'mensal' && x.valor_oficial === 'R$ 3.600,00' ? '' : x.valor_oficial) }))
  const rodar = async (acao, body = {}) => {
    setBusy(acao); setErro('')
    try {
      const r = await chamar({ action: acao, deal_id: deal.id, ...body })
      if (acao === 'gerar') {
        setD({ url: r.url, status: r.enviado ? 'enviado' : 'gerado', assinaturas: r.assinaturas || null, pdf: null })
        if (r.erro_envio) setErro('Contrato gerado, mas não foi enviado: ' + r.erro_envio)
        toast(r.enviado ? 'Contrato gerado e enviado para assinatura' : 'Contrato gerado')
      }
      if (acao === 'reenviar') { setD((x) => ({ ...x, status: 'enviado', assinaturas: r.assinaturas || null })); toast('Versão editada reenviada para assinatura') }
      if (acao === 'status') setD((x) => ({ ...x, status: r.status || x.status, assinaturas: r.assinaturas || x.assinaturas, pdf: r.pdf || x.pdf }))
      onSaved?.()
    } catch (e) { setErro(e.message) } finally { setBusy('') }
  }
  const campo = (k, label, props = {}) => <Field label={label}><input className="input" value={f[k] || ''} onChange={(e) => set(k, e.target.value)} {...props} /></Field>
  return (
    <Modal stack wide title="📄 Contrato — eSIS (licença de uso)" onClose={onClose}>
      <div className="col" style={{ gap: 12 }}>
        <div className="small">
          {d.status === 'assinado' ? '✅ Contrato assinado pelo cliente e pelo Murilo.'
            : d.status === 'enviado' ? '📨 Enviado para assinatura, aguardando o cliente e o Murilo.'
            : d.url ? 'Contrato gerado, ainda não enviado para assinatura.' : 'Preencha os dados e gere o contrato.'}
        </div>
        {Array.isArray(d.assinaturas) && d.assinaturas.length > 0 && (
          <div className="small muted">{d.assinaturas.map((a) => `${a.nome || a.email}: ${a.assinado_em ? 'assinou' : a.recusado_em ? 'recusou' : 'pendente'}`).join(' · ')}</div>
        )}
        {(d.url || d.pdf) && (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {d.url && <a className="btn" href={d.url} target="_blank" rel="noreferrer">✏️ Editar contrato ↗</a>}
            {d.pdf && <a className="btn" href={d.pdf} target="_blank" rel="noreferrer">📄 Contrato assinado (PDF) ↗</a>}
            {d.url && d.status !== 'assinado' && (
              <button type="button" className="btn" disabled={!!busy || !f.email}
                onClick={() => { if (window.confirm(`Enviar a versão editada do contrato para assinatura de ${f.email} e do Murilo?`)) rodar('reenviar', { email: f.email }) }}>
                {busy === 'reenviar' ? 'Enviando…' : '📨 Reenviar versão editada'}
              </button>
            )}
            {d.status === 'enviado' && <button type="button" className="btn ghost" disabled={!!busy} onClick={() => rodar('status')}>{busy === 'status' ? 'Consultando…' : '🔄 Ver quem já assinou'}</button>}
          </div>
        )}
        {d.url && <p className="small muted" style={{ margin: 0 }}>Para mudar algo no texto: <b>Editar contrato</b>, altere no documento (salva sozinho) e clique em <b>Reenviar versão editada</b>. Para mudar os dados abaixo, gere o contrato de novo.</p>}
        <div className="grid2" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
          {campo('nome', 'Nome completo')}
          {campo('cpf', 'CPF/CNPJ')}
          {campo('registro', 'Registro profissional (COREN ou outro)')}
          {campo('email', 'E-mail (acesso ao sistema e assinatura)', { type: 'email' })}
          {campo('telefone', 'Telefone/WhatsApp')}
          {campo('endereco', 'Endereço completo')}
          <Field label="Plano">
            <select className="input" value={f.plano} onChange={(e) => trocarPlano(e.target.value)}>
              <option value="anual">Anual (12 meses)</option>
              <option value="mensal">Mensal (renova todo mês)</option>
            </select>
          </Field>
          {campo('valor_oficial', f.plano === 'mensal' ? 'Valor oficial por mês' : 'Valor oficial da licença anual')}
          {campo('valor_especial', 'Valor com desconto (opcional)')}
          {campo('data', 'Data do contrato', { type: 'date' })}
        </div>
        <Field label="Condição de pagamento" hint="Escreva como vai no contrato. Ex.: 12 (doze) parcelas de R$ 150,00 no cartão de crédito, totalizando R$ 1.800,00">
          <textarea className="textarea" value={f.condicao_pagamento || ''} onChange={(e) => set('condicao_pagamento', e.target.value)} />
        </Field>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn primary" disabled={!!busy}
            onClick={() => { if (!d.url || window.confirm('Gerar o contrato de novo com estes dados? A versão anterior (não assinada) vai para a lixeira.')) rodar('gerar', { dados: f }) }}>
            {busy === 'gerar' ? 'Gerando…' : d.url ? '🔁 Gerar de novo e enviar' : '📄 Gerar e enviar para assinatura'}
          </button>
          <button type="button" className="btn ghost" disabled={!!busy} onClick={() => rodar('gerar', { dados: f, enviar: false })}>Só gerar (sem enviar)</button>
        </div>
        {erro && <div className="small" style={{ color: 'var(--danger, #a8432f)' }}>{erro}</div>}
      </div>
    </Modal>
  )
}

export default function ContratoModal(props) {
  const { deal } = props
  // só o contrato que veio pronto do ePLAT (o da Caroline, primeiro eSIS); os demais são gerados pelo CRM
  const pronto = !!deal?.custom?.contrato_plat || deal?.contrato?.origem === 'eplat'
  if (pronto) return <ContratoPronto {...props} />
  return deal?.pipeline_id === PIPE_ESIS ? <ContratoEsis {...props} /> : <ContratoMentoria {...props} />
}

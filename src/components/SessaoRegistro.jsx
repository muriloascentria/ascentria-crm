import { useEffect, useState } from 'react'
import { invokeFn, supabase } from '../lib/supabase'
import { useApp } from '../lib/store'
import { fmtDateTime } from '../lib/utils'
import { Field } from './ui'

// Mesmas opções da tela "Registro de Sessões 1:1" do Essência Plat (os relatórios de lá agrupam por esses textos)
const VENDEDORES = ['Adriana', 'Carmem', 'Carmem e Diego', 'Diego', 'Viviane']
// Quem fez a sessão e quem fechou depois (ex.: no WhatsApp) ficam juntos no campo vendedor: "Carmem → Diego".
// No ranking, a sessão conta para quem conduziu e a venda para quem fechou.
const FECHADORES = ['Adriana', 'Carmem', 'Diego']
const sessaoDe = (v) => String(v || '').split('→')[0].trim()
const fechouCom = (v) => (String(v || '').split('→')[1] || '').trim()
const juntar = (sessao, fechou) => (fechou && fechou !== sessao ? `${sessao} → ${fechou}` : sessao)
const PRODUTOS = ['Mentoria Essência', 'eSIS', 'Método Essência', 'Pós-Graduação']
const PIPE_ESIS = 'a465af9b-4756-47d0-9de5-8990ebe32f50' // demonstração do eSIS não é sessão da Mentoria
const FORMATOS = ['Videochamada', 'Videochamada e WhatsApp', 'WhatsApp']
const PRESENCAS = ['Show', 'No-show']
const RESULTADOS = ['Vendido', 'Não vendido', 'Incompleto', 'Desqualificado']
// Garantia (07/12/2026): "Cancelou nos 7 dias" tira a venda e a conversão da consultora (no CRM e no Essência Plat)
// e leva o card para "Comprou e cancelou". "Cancelou o contrato" (depois da garantia) não envolve a consultora:
// a venda continua contando para ela e o card fica em Fechou mentoria.
const GARANTIAS = ['Permaneceu', 'Cancelou nos 7 dias', 'Cancelou o contrato']

const primeiroNome = (s) => String(s || '').trim().split(/\s+/)[0] || ''
export const linksReuniao = (files) => {
  // reunião remarcada (várias partes): vale a da parte mais recente, que é onde a venda acontece
  const lista = (Array.isArray(files) ? files : []).map((x, i) => ({ x, i }))
    .sort((a, b) => String(b.x?.reuniao || '').localeCompare(String(a.x?.reuniao || '')) || b.i - a.i).map((o) => o.x)
  const url = (k) => lista.find((x) => x?.kind === k && x?.url)?.url || ''
  // sem a transcrição do Meet, vale o documento de anotações do Gemini (traz resumo e transcrição)
  return { video: url('gravacao'), transcricao: url('transcricao') || url('anotacoes') }
}
// resultado da sessão → coluna sugerida (a consultora pode escolher outra)
const COLUNA_DO_RESULTADO = { 'Vendido': 'Fechou mentoria', 'Não vendido': 'Perdido apresentado', 'Desqualificado': 'Desqualificado' }
const naLista = (nome, lista) => lista.find((o) => o.toLowerCase() === String(nome || '').toLowerCase()) || ''

/**
 * Aba "Registro da sessão" do card: a consultora registra a sessão 1:1 de venda.
 * Salva no card e também no Essência Plat (Registro de Sessões 1:1), pela função "plat-sessao".
 */
export default function SessaoRegistro({ deal, contato, onSaved, onStageChanged, stageId }) {
  const { profile, sellers, users, stages, toast } = useApp()
  const salvo = deal.sessao_registro || null
  const [info, setInfo] = useState({ em: deal.sessao_salva_em, por: deal.sessao_salva_por, plat: deal.plat_sessao_id })
  const [busy, setBusy] = useState(false)
  const [erro, setErro] = useState('')
  const [f, setF] = useState(() => {
    if (salvo) return { ...salvo }
    // primeira vez: já vem preenchido com o que o CRM sabe
    const vendedora = sellers.find((s) => s.id === deal.seller_id)?.name
    const { video, transcricao } = linksReuniao(deal.meeting_files)
    return {
      data: deal.meeting_date || new Date().toISOString().slice(0, 10),
      lead: contato?.name || deal.title || '',
      whatsapp: contato?.wa_id ? '+' + contato.wa_id : contato?.phone || '',
      vendedor: naLista(primeiroNome(vendedora), VENDEDORES) || naLista(primeiroNome(profile.full_name), VENDEDORES),
      produto: deal.pipeline_id === PIPE_ESIS ? 'eSIS' : 'Mentoria Essência', upsell: ['renovacao', 'upgrade'].includes(deal.contrato?.tipo_contrato) || /renova|upgrade/i.test(deal.title || ''), formato: 'Videochamada', presenca: '', resultado: '',
      valor: '', objecao1: '', objecao2: '', observacoes: '', contrato: '', video, transcricao,
    }
  })
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }))
  // reunião quebrada (queda de conexão, nova chamada): links da 2ª parte
  const [parte2, setParte2] = useState(() => !!(salvo?.video2 || salvo?.transcricao2 || salvo?.partes_extras?.length))
  // 2ª parte = video2/transcricao2; da 3ª em diante = partes_extras [{ video, transcricao }]
  const partes = [{ video: f.video2, transcricao: f.transcricao2 }, ...(Array.isArray(f.partes_extras) ? f.partes_extras : [])]
  const setParte = (i, k, v) => {
    if (i === 0) return set(k === 'video' ? 'video2' : 'transcricao2', v)
    setF((x) => { const ex = [...(x.partes_extras || [])]; ex[i - 1] = { ...ex[i - 1], [k]: v }; return { ...x, partes_extras: ex } })
  }
  const maisParte = () => setF((x) => ({ ...x, partes_extras: [...(x.partes_extras || []), { video: '', transcricao: '' }] }))
  const tirarParte = () => setF((x) => ({ ...x, partes_extras: (x.partes_extras || []).slice(0, -1) }))
  const colunas = stages.filter((s) => s.pipeline_id === deal.pipeline_id).sort((a, b) => a.position - b.position)
  const colunaAtual = stageId || deal.stage_id
  const [destino, setDestino] = useState('') // '' = ainda não escolhida
  const sugerida = () => {
    const nome = f.presenca === 'No-show' ? 'Não compareceu'
      : f.resultado === 'Vendido' && f.garantia === 'Cancelou nos 7 dias' ? 'Comprou e cancelou'
      : COLUNA_DO_RESULTADO[f.resultado]
    return colunas.find((s) => s.name === nome)?.id || ''
  }
  const destinoEfetivo = destino || sugerida()
  // vendeu só o eSIS num card de outro funil: o card sai do funil e vai para o eSIS → Aguardando pagamento (22/12/2026)
  const vaiProEsis = f.produto === 'eSIS' && f.resultado === 'Vendido' && f.garantia !== 'Cancelou nos 7 dias' && (deal.pipeline_id !== PIPE_ESIS || colunas.find((s) => s.id === colunaAtual)?.kind !== 'won')
  // a coluna escolhida também acerta o Resultado/Presença, para o Essência Plat receber o mesmo dado
  const escolherColuna = (id) => {
    setDestino(id)
    const nome = colunas.find((s) => s.id === id)?.name
    if (nome === 'Não compareceu') { set('presenca', 'No-show'); set('resultado', '') ; return }
    if (nome === 'Comprou e cancelou') { set('resultado', 'Vendido'); set('garantia', 'Cancelou nos 7 dias'); if (f.presenca !== 'Show') set('presenca', 'Show'); return }
    const resultado = Object.keys(COLUNA_DO_RESULTADO).find((r) => COLUNA_DO_RESULTADO[r] === nome)
    if (resultado) { set('resultado', resultado); if (f.presenca !== 'Show') set('presenca', 'Show'); if (f.garantia === 'Cancelou nos 7 dias') set('garantia', 'Permaneceu') }
  }
  // a gravação/transcrição chegou com o card aberto: completa os campos ainda vazios
  useEffect(() => {
    const onFiles = (e) => {
      if (e.detail?.dealId !== deal.id) return
      const l = linksReuniao(e.detail.files)
      setF((x) => ({ ...x, video: x.video || l.video, transcricao: x.transcricao || l.transcricao }))
    }
    window.addEventListener('crm:meeting-files', onFiles)
    return () => window.removeEventListener('crm:meeting-files', onFiles)
  }, [deal.id])
  const opts = (lista, atual) => (
    <>
      <option value="">—</option>
      {[...lista, ...(atual && !lista.includes(atual) ? [atual] : [])].map((o) => <option key={o} value={o}>{o}</option>)}
    </>
  )

  const salvar = async (e) => {
    e.preventDefault()
    setBusy(true); setErro('')
    const { data, error } = await invokeFn('plat-sessao', { body: { deal_id: deal.id, dados: f } })
    setBusy(false)
    let msg = error?.message
    if (error) { try { const j = await error.context?.json?.(); if (j?.error) msg = j.error } catch { /* mantém */ } }
    if (!msg && data?.ok === false) msg = data.error
    if (msg) { setErro(msg); return toast(msg, 'err') }
    setInfo({ em: data.salvo_em, por: profile.id, plat: data.plat_id })
    toast(`Sessão salva no card e no Essência Plat (nº ${data.numero})` + (data.movido ? ` · card movido para ${data.movido}` : ''))
    let colunaFinal = data.movido ? stages.find((s) => s.pipeline_id === deal.pipeline_id && s.name === data.movido)?.id : colunaAtual
    // a consultora escolheu a coluna: vale a escolha dela (menos quando o card foi para o funil do eSIS)
    if (!data.funil_esis && !vaiProEsis && destinoEfetivo && destinoEfetivo !== colunaFinal) {
      const { error: e2 } = await supabase.from('deals').update({ stage_id: destinoEfetivo }).eq('id', deal.id)
      if (e2) toast(e2.message, 'err')
      else { colunaFinal = destinoEfetivo; toast(`Card movido para ${colunas.find((s) => s.id === destinoEfetivo)?.name}`) }
    }
    if (colunaFinal && colunaFinal !== colunaAtual) onStageChanged?.(colunaFinal)
    onSaved?.()
  }

  const quem = users.find((u) => u.id === info.por)?.full_name
  return (
    <form onSubmit={salvar} className="stack" style={{ gap: 12 }}>
      <div className="small muted">
        {info.em
          ? <>✓ Registrada em {fmtDateTime(info.em)}{quem ? ` por ${quem}` : ''}. Ao salvar de novo, a mesma linha é atualizada no Essência Plat.</>
          : <>Preencha depois da sessão de venda. Ao salvar, o registro fica aqui no card e entra também em <b>Registro de Sessões 1:1</b> no Essência Plat.</>}
      </div>
      <div className="grid2">
        <Field label="Data da sessão"><input className="input" type="date" value={f.data || ''} onChange={(e) => set('data', e.target.value)} required /></Field>
        <Field label="Vendedora (fez a sessão)">
          <select className="select" value={sessaoDe(f.vendedor)} onChange={(e) => set('vendedor', juntar(e.target.value, fechouCom(f.vendedor)))} required>{opts(VENDEDORES, sessaoDe(f.vendedor))}</select>
        </Field>
      </div>
      {f.resultado === 'Vendido' && (
        <Field label="Fechou a venda depois (se foi outro consultor)">
          <select className="select" value={fechouCom(f.vendedor)} onChange={(e) => set('vendedor', juntar(sessaoDe(f.vendedor), e.target.value))}>
            <option value="">A mesma pessoa que fez a sessão</option>
            {FECHADORES.filter((v) => v !== sessaoDe(f.vendedor)).map((v) => <option key={v} value={v}>{v}</option>)}
          </select>
        </Field>
      )}
      <div className="grid2">
        <Field label="Lead"><input className="input" value={f.lead || ''} onChange={(e) => set('lead', e.target.value)} required /></Field>
        <Field label="WhatsApp"><input className="input" value={f.whatsapp || ''} onChange={(e) => set('whatsapp', e.target.value)} /></Field>
      </div>
      <div className="grid2">
        <Field label="Produto"><select className="select" value={f.produto || ''} onChange={(e) => set('produto', e.target.value)}>{opts(PRODUTOS, f.produto)}</select></Field>
        <Field label="Formato"><select className="select" value={f.formato || ''} onChange={(e) => set('formato', e.target.value)}>{opts(FORMATOS, f.formato)}</select></Field>
      </div>
      <div className="grid2">
        <Field label="Presença"><select className="select" value={f.presenca || ''} onChange={(e) => {
          const v = e.target.value
          // no-show: o lead não apareceu, então não há resultado de reunião para registrar
          setF((x) => (v === 'No-show' ? { ...x, presenca: v, resultado: '', garantia: '' } : { ...x, presenca: v }))
          if (v === 'No-show') setDestino('')
        }} required>{opts(PRESENCAS, f.presenca)}</select></Field>
        {f.presenca === 'No-show' ? (
          <Field label="Resultado">
            <div className="input" style={{ opacity: 0.7 }}>No-show: sem resultado</div>
            <span className="small muted" style={{ display: 'block', marginTop: 4 }}>O lead não apareceu, então não há resultado para registrar. O card vai para <b>Não compareceu</b>.</span>
          </Field>
        ) : (
          <Field label="Resultado">
            <select className="select" value={f.resultado || ''} onChange={(e) => set('resultado', e.target.value)} required={f.presenca === 'Show'}>{opts(RESULTADOS, f.resultado)}</select>
            <span className="small muted" style={{ display: 'block', marginTop: 4 }}><b>Não vendido</b> = a reunião foi até o final e a pessoa não comprou. <b>Incompleto</b> = a reunião foi interrompida pelo lead, não chegando até o final. <b>Desqualificado</b> = a pessoa não tem o perfil para a mentoria.</span>
          </Field>
        )}
      </div>
      {f.resultado === 'Vendido' && (
        <Field label="Garantia">
          <select className="select" value={f.garantia || ''} onChange={(e) => { set('garantia', e.target.value); setDestino('') }}>{opts(GARANTIAS, f.garantia)}</select>
          <span className="small muted" style={{ display: 'block', marginTop: 4 }}><b>Cancelou nos 7 dias</b> = desistiu dentro da garantia: deixa de contar como venda e conversão da consultora, e o card vai para Comprou e cancelou. <b>Cancelou o contrato</b> = cancelou depois da garantia: é outra questão, que não envolve a consultora, e a venda continua contando para ela.</span>
        </Field>
      )}
      <div className="grid2">
        <Field label="Valor"><input className="input" value={f.valor || ''} onChange={(e) => set('valor', e.target.value)} placeholder="Ex.: R$ 5.997,00" /></Field>
        <label className="small" style={{ display: 'flex', alignItems: 'center', gap: 6, alignSelf: 'end', paddingBottom: 8 }}>
          <input type="checkbox" checked={!!f.upsell} onChange={(e) => set('upsell', e.target.checked)} /> Upsell, upgrade ou renovação
        </label>
      </div>
      <Field label="Objeção 1"><textarea className="input" rows={2} value={f.objecao1 || ''} onChange={(e) => set('objecao1', e.target.value)} /></Field>
      <Field label="Objeção 2"><textarea className="input" rows={2} value={f.objecao2 || ''} onChange={(e) => set('objecao2', e.target.value)} /></Field>
      <Field label="Observações"><textarea className="input" rows={3} value={f.observacoes || ''} onChange={(e) => set('observacoes', e.target.value)} /></Field>
      <div className="grid2">
        <Field label="Link do contrato"><input className="input" value={f.contrato || ''} onChange={(e) => set('contrato', e.target.value)} placeholder="https://..." /></Field>
        <Field label="Link da gravação"><input className="input" value={f.video || ''} onChange={(e) => set('video', e.target.value)} placeholder="https://..." /></Field>
      </div>
      <div className="grid2">
        <Field label="Link da transcrição"><input className="input" value={f.transcricao || ''} onChange={(e) => set('transcricao', e.target.value)} placeholder="https://..." /></Field>
        <div className="small muted" style={{ alignSelf: 'end', paddingBottom: 8 }}>A gravação e a transcrição entram sozinhas quando o Google anexa à reunião (e vão para o Plat se a sessão já estiver registrada).</div>
      </div>
      {!parte2 ? (
        <div><button type="button" className="btn sm" onClick={() => setParte2(true)}>➕ Reunião quebrada: adicionar 2ª parte</button></div>
      ) : (
        <div className="card" style={{ padding: 10 }}>
          <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>Reunião quebrada <span className="muted" style={{ fontWeight: 400 }}>(queda de conexão, nova chamada etc.)</span></div>
          {partes.map((p, i) => (
            <div key={i} style={{ marginBottom: 8 }}>
              <div className="between"><span className="small" style={{ fontWeight: 600 }}>{i + 2}ª parte</span>
                {i > 0 && i === partes.length - 1 && <button type="button" className="btn ghost sm" onClick={tirarParte}>✕ tirar esta parte</button>}
              </div>
              <div className="grid2">
                <Field label={`Link da gravação da ${i + 2}ª parte`}><input className="input" value={p.video || ''} onChange={(e) => setParte(i, 'video', e.target.value)} placeholder="https://..." /></Field>
                <Field label={`Link da transcrição da ${i + 2}ª parte`}><input className="input" value={p.transcricao || ''} onChange={(e) => setParte(i, 'transcricao', e.target.value)} placeholder="https://..." /></Field>
              </div>
            </div>
          ))}
          <button type="button" className="btn sm" onClick={maisParte}>➕ Adicionar mais uma parte ({partes.length + 2}ª)</button>
          <div className="small muted" style={{ marginTop: 6 }}>Ao salvar, os links de todas as partes vão junto para a mesma sessão no Registro de Sessões 1:1 do Essência Plat.</div>
        </div>
      )}
      {vaiProEsis ? (
      <div className="mover-card">
        <div className="small"><b>Venda do eSIS:</b> ao salvar, o card vai para <b>eSIS → Aguardando pagamento</b>, com o valor informado acima. Quando o pagamento entrar, mova o card para <b>Comprou eSIS</b>: só aí a venda conta nos indicadores. A sessão fica registrada como eSIS no Essência Plat e não entra nos números da Mentoria.</div>
      </div>
      ) : (
      <div className="mover-card">
        <Field label="Depois de salvar, colocar o card em">
          <select className="select" value={destinoEfetivo} onChange={(e) => escolherColuna(e.target.value)} required>
            <option value="">Escolha a coluna…</option>
            {colunas.map((s) => <option key={s.id} value={s.id}>{s.name}{s.name === 'Perdido apresentado' ? ' (foi até o final e não comprou)' : ''}{s.id === colunaAtual ? ' (onde está agora)' : ''}</option>)}
          </select>
        </Field>
        <div className="small muted">A coluna é sugerida pelo resultado (Vendido → Fechou mentoria · Vendido e cancelou nos 7 dias → Comprou e cancelou · Não vendido (foi até o final e não comprou) → Perdido apresentado · Desqualificado → Desqualificado · No-show → Não compareceu), mas você pode escolher outra. Ao escolher <b>Desqualificado</b>, <b>Fechou mentoria</b>, <b>Perdido apresentado</b> ou <b>Não compareceu</b>, o Resultado acima muda junto e vai assim para o Essência Plat. Se o produto vendido for o <b>eSIS</b>, o card vai sozinho para o funil do eSIS.</div>
      </div>
      )}
      {erro && <div className="small late">{erro}</div>}
      <div><button className="btn primary" disabled={busy}>{busy ? 'Salvando…' : info.em ? 'Atualizar registro' : 'Salvar registro'}</button></div>
    </form>
  )
}

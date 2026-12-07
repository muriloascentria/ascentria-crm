import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useApp } from '../lib/store'
import { ConfirmButton, CustomFieldsForm, Field, Modal, UserSelect } from './ui'
import { ActivityPanel } from './ActivityPanel'
import { fmtDateTime, fmtDate } from '../lib/utils'
import WhatsAppPanel from './WhatsAppPanel'
import SessaoRegistro from './SessaoRegistro'
import RelatorioConsultor, { resumoRelatorio } from './RelatorioConsultor'
import Secao from './Secao'
import TermoCancelamento from './TermoCancelamento'
import { daysIn } from '../lib/wa'

/** Documentos pendentes do card (tarefas abertas com link do Google Docs/Drive): ficam à vista, com botão para abrir. */
function DocsPendentes({ dealId }) {
  const [itens, setItens] = useState([])
  useEffect(() => {
    if (!dealId) return
    supabase.from('activities').select('id, title, description').eq('deal_id', dealId).eq('done', false)
      .or('description.ilike.%docs.google.com%,description.ilike.%drive.google.com%')
      .then(({ data }) => setItens(data || []))
  }, [dealId])
  const feito = async (a) => {
    setItens((l) => l.filter((x) => x.id !== a.id))
    await supabase.from('activities').update({ done: true, done_at: new Date().toISOString() }).eq('id', a.id)
  }
  if (!itens.length) return null
  return itens.map((a) => {
    const link = (a.description.match(/https:\/\/(?:docs|drive)\.google\.com\/\S+/) || [])[0]
    return (
      <div key={a.id} className="passo doc-pendente">
        <div className="passo-tit">{a.title}</div>
        <div className="small" style={{ whiteSpace: 'pre-wrap' }}>{a.description.replace(link, '').replace(/^[^\n]*:\s*\n+/, '').trim()}</div>
        <div className="passo-acoes">
          {link && <a className="btn primary" href={link} target="_blank" rel="noreferrer">📄 Abrir documento</a>}
          <button type="button" className="btn ghost sm" onClick={() => feito(a)}>✓ Feito</button>
        </div>
      </div>
    )
  })
}

/**
 * Modal de criação/edição de negócio.
 * props: deal (null para novo), defaults { pipeline_id, stage_id, contact_id }, onClose, onSaved,
 *        onMarkUnread (opcional: mostra "Marcar como não lida" nas 24h seguintes à última resposta do lead)
 */
export default function DealModal({ deal, defaults = {}, onClose, onSaved, onMarkUnread }) {
  const { stages, pipelines, profile, toast, isManager, users, waNumbers } = useApp()
  const [contacts, setContacts] = useState([])
  const [history, setHistory] = useState([])
  const [abrirSessao, setAbrirSessao] = useState(0) // botão "Registrar a sessão" do passo principal abre a seção
  const [f, setF] = useState(() => ({
    title: '', value: '', contact_id: '', owner_id: profile.id, expected_close: '', custom: {}, lost_reason: '', wa_number_id: '',
    pipeline_id: defaults.pipeline_id || pipelines.find((p) => p.is_default)?.id || pipelines[0]?.id,
    stage_id: defaults.stage_id || '',
    ...defaults, ...(deal || {}),
  }))
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }))
  const pipeStages = stages.filter((s) => s.pipeline_id === f.pipeline_id)
  const curStage = stages.find((s) => s.id === f.stage_id)

  useEffect(() => {
    const cols = 'id,name,phone,email,wa_id,marketing_opt_out,opt_out_at,opt_out_motivo,optin'
    // a lista vem limitada a 1.000 contatos pelo Supabase: o contato do próprio card é buscado à parte,
    // senão cards de contatos fora dessa lista ficam sem e-mail/telefone (ex.: termo de cancelamento da Patricia, 24/11)
    Promise.all([
      supabase.from('contacts').select(cols).order('name').limit(5000),
      deal?.contact_id ? supabase.from('contacts').select(cols).eq('id', deal.contact_id).maybeSingle() : Promise.resolve({ data: null }),
    ]).then(([{ data }, { data: meu }]) => {
      const lista = data || []
      setContacts(meu && !lista.some((c) => c.id === meu.id) ? [meu, ...lista] : lista)
    })
    if (deal?.id) supabase.from('deal_stage_history').select('*').eq('deal_id', deal.id).order('changed_at', { ascending: false }).then(({ data }) => setHistory(data || []))
  }, [deal?.id])

  useEffect(() => {
    if (!pipeStages.find((s) => s.id === f.stage_id) && pipeStages[0]) set('stage_id', pipeStages[0].id)
  }, [f.pipeline_id]) // eslint-disable-line

  const onContact = (id) => {
    set('contact_id', id)
  }

  const save = async (e) => {
    e.preventDefault()
    const payload = {
      title: f.title, value: Number(f.value || 0), pipeline_id: f.pipeline_id, stage_id: f.stage_id,
      contact_id: f.contact_id || null, owner_id: f.owner_id || null,
      expected_close: f.expected_close || null, custom: f.custom || {}, lost_reason: f.lost_reason || null,
      wa_number_id: f.wa_number_id || null,
    }
    const q = deal?.id ? supabase.from('deals').update(payload).eq('id', deal.id) : supabase.from('deals').insert(payload)
    const { error } = await q
    if (error) return toast(error.message, 'err')
    toast(deal?.id ? 'Negócio atualizado' : 'Negócio criado')
    onSaved?.(); onClose()
  }
  const remove = async () => {
    const { error } = await supabase.from('deals').delete().eq('id', deal.id)
    if (error) return toast(error.message, 'err')
    toast('Negócio excluído'); onSaved?.(); onClose()
  }
  const canMarkUnread = !!onMarkUnread && !!deal?.last_inbound_at && Date.now() - new Date(deal.last_inbound_at).getTime() < 86_400_000
  const stageName = (id) => stages.find((s) => s.id === id)?.name || '—'
  const userName = (id) => users.find((u) => u.id === id)?.full_name || ''
  const contato = contacts.find((c) => c.id === f.contact_id)
  const fone = contato?.wa_id ? '+' + contato.wa_id : contato?.phone || ''
  // troca de coluna direto do topo da conversa (salva na hora, sem precisar do botão Salvar)
  const moverPara = async (id) => {
    if (!id || id === f.stage_id) return
    const { error } = await supabase.from('deals').update({ stage_id: id }).eq('id', deal.id)
    if (error) return toast(error.message, 'err')
    set('stage_id', id)
    toast(`Card movido para ${stageName(id)}`)
    onSaved?.()
  }

  // seção "Feedback para o consultor" (vai no topo do card do lead; sem contato, entra no meio das seções)
  const feedbackConsultor = deal?.id && (deal.meeting_date || deal.sessao_salva_em) ? (
    <Secao id="sec-relatorio-consultor" className="secao-feedback" icone="🎯" titulo="Feedback para o consultor" resumo={resumoRelatorio(deal)}>
      <RelatorioConsultor deal={deal} />
    </Secao>
  ) : null

  return (
    <Modal title={deal?.id ? 'Negócio' : 'Novo negócio'} onClose={onClose} wide={!!deal?.id}
      footer={<>
        {deal?.id && (isManager || deal.owner_id === profile.id) && <ConfirmButton onConfirm={remove} className="btn danger" >Excluir</ConfirmButton>}
        {canMarkUnread && <button className="btn" type="button" onClick={onMarkUnread} title="Volta a bolinha vermelha no card (disponível por 24h após a resposta do lead)"><span className="unread-dot-inline" aria-hidden="true" />Marcar como não lida</button>}
        <span className="grow" />
        {deal?.id ? <button className="btn" type="button" onClick={onClose}>Fechar</button> : <>
          <button className="btn" type="button" onClick={onClose}>Cancelar</button>
          <button className="btn primary" form="dealform">Salvar</button>
        </>}
      </>}>
      {deal?.id && deal.contact_id && (
        <WhatsAppPanel contactId={deal.contact_id} deal={deal} onSent={onSaved} stageId={f.stage_id}
          onAbrirSessao={() => { setAbrirSessao((n) => n + 1); setTimeout(() => document.getElementById('sec-sessao')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50) }}
          onStageChanged={(id) => set('stage_id', id)}
          topo={feedbackConsultor}
          header={
            <div className="deal-head">
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="deal-head-name">{contato?.name || f.title}</div>
                {fone && <div className="small muted">{fone}</div>}
                <div className="row wrap" style={{ gap: 4, marginTop: 2 }}>
                  {contato?.marketing_opt_out && (
                    <span className="tag-contrato no" title={`Não recebe mensagens automáticas de marketing${contato.opt_out_motivo ? ` · ${contato.opt_out_motivo}` : ''}${contato.opt_out_at ? ` · desde ${fmtDate(contato.opt_out_at)}` : ''}`}>não recebe marketing</span>
                  )}
                  {contato?.optin && (
                    <span className="tag-contrato" title={contato.optin.texto ? `Texto que o lead viu: "${contato.optin.texto}"` : ''}>
                      autorizou{contato.optin.canal ? ` · ${contato.optin.canal}` : ''}{contato.optin.em ? ` · ${fmtDate(contato.optin.em)}` : ''}
                    </span>
                  )}
                </div>
              </div>
              <label className="small stack" style={{ gap: 2 }}>Coluna
                <select className="select" value={f.stage_id || ''} onChange={(e) => moverPara(e.target.value)} aria-label="Mover para a coluna" style={{ width: 'auto', minWidth: 170 }}>
                  {pipeStages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
            </div>
          } />
      )}
      {deal?.id ? (
        <div className="stack" style={{ gap: 8, marginTop: 10 }}>
          <TermoCancelamento deal={deal} contato={contato} />
          <DocsPendentes dealId={deal.id} />
          <Secao id="sec-sessao" icone="📝" titulo="Registro da sessão" resumo={deal.sessao_salva_em ? `✓ salvo em ${fmtDate(deal.sessao_salva_em)}` : 'depois da consultoria'} abrir={abrirSessao}>
            <SessaoRegistro deal={deal} contato={contato} onSaved={onSaved} stageId={f.stage_id} onStageChanged={(id) => set('stage_id', id)} />
          </Secao>
          {!deal.contact_id && feedbackConsultor}
          <Secao icone="🗂" titulo="Dados do negócio" resumo={[f.value ? `R$ ${Number(f.value).toLocaleString('pt-BR')}` : null, userName(f.owner_id) || null].filter(Boolean).join(' · ') || 'valor, responsável, campos'} aberta={!deal.contact_id}>
        <form id="dealform" onSubmit={save} className="stack" style={{ gap: 12 }}>
            <Field label="Título"><input className="input" value={f.title} onChange={(e) => set('title', e.target.value)} required autoFocus={!deal?.id} /></Field>
            <div className="grid2">
              <Field label="Valor (R$)"><input className="input" type="number" step="0.01" min="0" value={f.value} onChange={(e) => set('value', e.target.value)} /></Field>
              <Field label="Previsão de fechamento"><input className="input" type="date" value={f.expected_close || ''} onChange={(e) => set('expected_close', e.target.value)} /></Field>
            </div>
            <div className="grid2">
              <Field label="Funil">
                <select className="select" value={f.pipeline_id || ''} onChange={(e) => set('pipeline_id', e.target.value)}>
                  {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Etapa">
                <select className="select" value={f.stage_id || ''} onChange={(e) => set('stage_id', e.target.value)} required>
                  {pipeStages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </Field>
            </div>
            <Field label="Contato">
              <select className="select" value={f.contact_id || ''} onChange={(e) => onContact(e.target.value)}>
                <option value="">—</option>
                {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            {deal?.id && curStage?.role && (
              <div className="small muted card" style={{ padding: '8px 10px', background: 'var(--surface-2)' }}>
                {curStage.role === 'day' && <>Na coluna <b>{curStage.name}</b> há {daysIn(deal.stage_entered_at)} dia(s){curStage.advance_after_days ? ` · avança sozinho após ${curStage.advance_after_days} dia(s) sem resposta` : ''}{deal.cycle > 1 ? ` · ${deal.cycle}ª passagem pela sequência` : ''}.</>}
                {curStage.role === 'responsive' && <>Lead respondeu — a sequência automática parou.</>}
                {curStage.role === 'archived' && <>{curStage.name}{deal.reactivate_at ? ` · volta sozinho para o Dia 1 em ${fmtDate(deal.reactivate_at)}` : ''}.</>}
                {curStage.role === 'reactivate' && <>Prazo de arquivamento venceu — hora de chamar de novo.</>}
              </div>
            )}
            <div className="grid2">
              <Field label="Responsável"><UserSelect value={f.owner_id} onChange={(v) => set('owner_id', v)} /></Field>
              {waNumbers.length > 0 && (
                <Field label="Número de WhatsApp que atende">
                  <select className="select" value={f.wa_number_id || ''} onChange={(e) => set('wa_number_id', e.target.value)}>
                    <option value="">Padrão</option>
                    {waNumbers.filter((n) => n.active).map((n) => <option key={n.id} value={n.id}>{n.label} · {n.phone_display}</option>)}
                  </select>
                </Field>
              )}
            </div>
            {curStage?.kind === 'lost' && <Field label="Motivo da perda"><input className="input" value={f.lost_reason || ''} onChange={(e) => set('lost_reason', e.target.value)} /></Field>}
            <CustomFieldsForm entity="deal" values={f.custom} onChange={(v) => set('custom', v)} />
          </form>
            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 10 }}><button className="btn primary" form="dealform">Salvar dados</button></div>
          </Secao>
          <Secao icone="🕑" titulo="Histórico e atividades" resumo={history.length ? `${history.length} mudanças de coluna` : 'tarefas e anotações'}>
          <div className="stack" style={{ gap: 18 }}>
            <ActivityPanel link={{ deal_id: deal.id }} />
            {history.length > 0 && (
              <div className="stack">
                <h3>Histórico de etapas</h3>
                {history.map((h) => (
                  <div key={h.id} className="small muted">{fmtDateTime(h.changed_at)} — {stageName(h.from_stage_id)} → <b>{stageName(h.to_stage_id)}</b>{userName(h.changed_by) && ` · ${userName(h.changed_by)}`}</div>
                ))}
              </div>
            )}
          </div>
          </Secao>
        </div>
      ) : (
        <form id="dealform" onSubmit={save} className="stack" style={{ gap: 12 }}>
          <Field label="Título"><input className="input" value={f.title} onChange={(e) => set('title', e.target.value)} required autoFocus={!deal?.id} /></Field>
          <div className="grid2">
            <Field label="Valor (R$)"><input className="input" type="number" step="0.01" min="0" value={f.value} onChange={(e) => set('value', e.target.value)} /></Field>
            <Field label="Previsão de fechamento"><input className="input" type="date" value={f.expected_close || ''} onChange={(e) => set('expected_close', e.target.value)} /></Field>
          </div>
          <div className="grid2">
            <Field label="Funil">
              <select className="select" value={f.pipeline_id || ''} onChange={(e) => set('pipeline_id', e.target.value)}>
                {pipelines.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Etapa">
              <select className="select" value={f.stage_id || ''} onChange={(e) => set('stage_id', e.target.value)} required>
                {pipeStages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
          </div>
          <Field label="Contato">
            <select className="select" value={f.contact_id || ''} onChange={(e) => onContact(e.target.value)}>
              <option value="">—</option>
              {contacts.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          {deal?.id && curStage?.role && (
            <div className="small muted card" style={{ padding: '8px 10px', background: 'var(--surface-2)' }}>
              {curStage.role === 'day' && <>Na coluna <b>{curStage.name}</b> há {daysIn(deal.stage_entered_at)} dia(s){curStage.advance_after_days ? ` · avança sozinho após ${curStage.advance_after_days} dia(s) sem resposta` : ''}{deal.cycle > 1 ? ` · ${deal.cycle}ª passagem pela sequência` : ''}.</>}
              {curStage.role === 'responsive' && <>Lead respondeu — a sequência automática parou.</>}
              {curStage.role === 'archived' && <>{curStage.name}{deal.reactivate_at ? ` · volta sozinho para o Dia 1 em ${fmtDate(deal.reactivate_at)}` : ''}.</>}
              {curStage.role === 'reactivate' && <>Prazo de arquivamento venceu — hora de chamar de novo.</>}
            </div>
          )}
          <div className="grid2">
            <Field label="Responsável"><UserSelect value={f.owner_id} onChange={(v) => set('owner_id', v)} /></Field>
            {waNumbers.length > 0 && (
              <Field label="Número de WhatsApp que atende">
                <select className="select" value={f.wa_number_id || ''} onChange={(e) => set('wa_number_id', e.target.value)}>
                  <option value="">Padrão</option>
                  {waNumbers.filter((n) => n.active).map((n) => <option key={n.id} value={n.id}>{n.label} · {n.phone_display}</option>)}
                </select>
              </Field>
            )}
          </div>
          {curStage?.kind === 'lost' && <Field label="Motivo da perda"><input className="input" value={f.lost_reason || ''} onChange={(e) => set('lost_reason', e.target.value)} /></Field>}
          <CustomFieldsForm entity="deal" values={f.custom} onChange={(v) => set('custom', v)} />
        </form>
      )}
    </Modal>
  )
}

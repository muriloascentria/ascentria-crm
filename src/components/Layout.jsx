import { NavLink, Outlet } from 'react-router-dom'
import { useApp } from '../lib/store'
import { Avatar, Toasts } from './ui'
import { ROLES } from '../lib/utils'
import { DEMO } from '../lib/supabase'
import logoEcrm from '../assets/brand/ecrm-branco.svg'
import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import ProfileModal from './ProfileModal'
import LembretesUrgentes from './LembretesUrgentes'
import ContratosAssinados from './ContratosAssinados'
import PesquisaPendente from './PesquisaPendente'
import AvisosFundo from './AvisosFundo'
import NovaVersao from './NovaVersao'
import EnviosPendentes from './EnviosPendentes'

function FunnelIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinejoin="round" aria-hidden="true" style={{ verticalAlign: '-2px' }}>
      <path d="M3 4h18l-7 8.5V19l-4 2v-8.5L3 4z" />
    </svg>
  )
}

export default function Layout() {
  const { profile, settings, signOut, isAdmin, label } = useApp()
  const [editingProfile, setEditingProfile] = useState(false)
  const [unread, setUnread] = useState(0)
  useEffect(() => {
    const get = () => supabase.rpc('unread_deals_count').then(({ data }) => setUnread(typeof data === 'number' ? data : 0))
    get()
    const iv = setInterval(() => { if (document.visibilityState === 'visible') get() }, 30_000)
    window.addEventListener('crm:unread', get)
    return () => { clearInterval(iv); window.removeEventListener('crm:unread', get) }
  }, [])
  useEffect(() => { document.title = unread > 0 ? `(${unread}) eCRM` : 'eCRM' }, [unread])
  const items = [
    { to: '/', ico: '◫', text: label('dashboard') },
    { to: '/funil', ico: <FunnelIcon />, text: label('pipeline') },
    { to: '/contatos', ico: '☺', text: label('contacts') },
    { to: '/atividades', ico: '☑', text: label('activities') },
  ]
  if (isAdmin) items.push({ to: '/configuracoes', ico: '⚙', text: 'Configurações' })

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          {settings?.logo_url ? (
            <><img className="custom" src={settings.logo_url} alt="" /><span className="name">{settings.company_name}</span></>
          ) : (settings?.company_name || 'Ascentria').toLowerCase() === 'ascentria' ? (
            <img className="wordmark" src={logoEcrm} alt="eCRM Ascentria" />
          ) : (
            <><span className="mark">{(settings?.company_name || 'A')[0]}</span><span className="name">{settings?.company_name}</span></>
          )}
        </div>
        <nav className="nav stack">
          {items.map((i) => (
            <NavLink key={i.to} to={i.to} end={i.to === '/'}><span className="ico">{i.ico}</span>{i.text}{i.to === '/funil' && unread > 0 && <span className="nav-badge" title="Respostas não lidas">{unread}</span>}</NavLink>
          ))}
        </nav>
        <div className="me">
          <button type="button" className="me-open" onClick={() => setEditingProfile(true)} title="Meu perfil: foto e nome">
            <Avatar name={profile?.full_name || profile?.email} src={profile?.avatar_url} />
            <div className="grow" style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', color: 'var(--sage)' }}>{profile?.full_name || profile?.email}</div>
              <div className="small" style={{ opacity: .7 }}>{ROLES[profile?.role]}</div>
            </div>
          </button>
          <button onClick={signOut} title="Sair do sistema">sair</button>
        </div>
      </aside>
      <div className="grow" style={{ minWidth: 0 }}>
        {/* celular: cabeçalho fino em cima e as abas embaixo, ao alcance do polegar */}
        <div className="topbar-mobile">
          {(settings?.company_name || 'Ascentria').toLowerCase() === 'ascentria' && !settings?.logo_url
            ? <img src={logoEcrm} alt="eCRM" style={{ height: 22 }} />
            : <b>{settings?.company_name || 'eCRM'}</b>}
          <span className="grow" />
          <button type="button" className="tm-btn" onClick={() => setEditingProfile(true)} aria-label="Meu perfil"><Avatar sm name={profile?.full_name || profile?.email} src={profile?.avatar_url} /></button>
          <button type="button" className="tm-btn" onClick={signOut}>Sair</button>
        </div>
        <nav className="tabbar" aria-label="Menu">
          {items.map((i) => (
            <NavLink key={i.to} to={i.to} end={i.to === '/'}>
              <span className="tb-ico">{i.ico}{i.to === '/funil' && unread > 0 && <span className="tb-badge">{unread}</span>}</span>
              <span className="tb-txt">{i.to === '/configuracoes' ? 'Config.' : i.text}</span>
            </NavLink>
          ))}
        </nav>
        {DEMO && <div className="demo-banner">Modo demonstração — dados fictícios; alterações valem só nesta sessão. Recarregue para voltar ao início.</div>}
        <main className="main"><NovaVersao /><AvisosFundo /><LembretesUrgentes /><EnviosPendentes /><ContratosAssinados /><PesquisaPendente /><Outlet /></main>
      </div>
      <Toasts />
      {editingProfile && <ProfileModal onClose={() => setEditingProfile(false)} />}
    </div>
  )
}

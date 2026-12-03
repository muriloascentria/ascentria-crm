import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router-dom'
import App from './App'
import { AppProvider } from './lib/store'
import { DEMO } from './lib/supabase'
import './styles.css'

// No modo demonstração (arquivo único, aberto localmente) usamos rotas com "#".
const Router = DEMO ? HashRouter : BrowserRouter

// Link do material do eSIS para o lead (/m/<código do card>): registra a abertura e abre o PDF, sem carregar o CRM
const material = window.location.pathname.match(/^\/m\/([0-9a-f]{8})\/?$/i)
if (material) {
  window.location.replace(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/material?c=${material[1].toLowerCase()}`)
} else {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <Router>
        <AppProvider>
          <App />
        </AppProvider>
      </Router>
    </React.StrictMode>
  )
}

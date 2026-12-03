// Link do material do eSIS para o lead (pedido do Murilo em 03/12/2026).
// Cada card tem um link próprio: https://<crm>/m/<8 primeiros caracteres do id do card>.
// O CRM manda o navegador para cá (?c=<código>); aqui a abertura fica registrada no card
// (custom.material_aberto_em + nota no histórico na 1ª vez) e a pessoa segue direto para o PDF.
// Público (sem login): o código só identifica o card, e o destino é sempre o mesmo PDF.
import { createClient } from 'npm:@supabase/supabase-js@2'

const PDF = 'https://ascentria-crm.onrender.com/esis/eSIS-Consultorio-de-Enfermagem.pdf'

Deno.serve(async (req) => {
  const codigo = (new URL(req.url).searchParams.get('c') || '').toLowerCase()
  if (/^[0-9a-f]{8}$/.test(codigo)) {
    try {
      const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
      const { error } = await admin.rpc('material_aberto', { codigo })
      if (error) console.warn('material', error.message)
    } catch (e) { console.warn('material', (e as Error).message) }
  }
  return new Response(null, { status: 302, headers: { Location: PDF, 'Cache-Control': 'no-store' } })
})

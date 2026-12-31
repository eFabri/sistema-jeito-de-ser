// src/app/api/financeiro/pagar/route.ts
import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabase } from '@/lib/supabase/server'
import { Reversao } from '@/lib/gravacao'

export async function POST(req: NextRequest) {
  const supabase = await createServerSupabase()
  const { cod_conta, valor_pago, forma_pgto, juros = 0, desconto = 0, data_pgto } = await req.json()

  const { data: conta, error } = await supabase
    .from('contas_a_pagar').select('*').eq('id', cod_conta).single()
  if (error || !conta) return NextResponse.json({ erro: 'Conta não encontrada' }, { status: 404 })

  if (conta.pago) return NextResponse.json({ erro: 'Esta conta já está paga. Recarregue a página.' }, { status: 409 })

  const hoje = data_pgto || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
  const valorFinal = valor_pago + juros - desconto

  // pagamento → baixa → caixa: se um falhar, os anteriores são desfeitos
  const reversao = new Reversao(`Conta a pagar #${cod_conta}`)

  const { data: pgto, error: errPgto } = await supabase.from('pagamentos').insert({
    cod_conta, data: hoje, valor: valorFinal, forma_pgto,
  }).select('id').single()
  if (errPgto || !pgto) return reversao.falhar('Erro ao registrar o pagamento: ' + (errPgto?.message ?? 'sem resposta do banco'))
  reversao.adicionar(`pagamento #${pgto.id}`, () => supabase.from('pagamentos').delete().eq('id', pgto.id))

  const { data: baixada, error: errBaixa } = await supabase.from('contas_a_pagar').update({
    pago: true, status: 'Pago', juros, desconto,
  }).eq('id', cod_conta).not('pago', 'is', true).select('id')
  if (errBaixa) return reversao.falhar('Erro ao dar baixa na conta: ' + errBaixa.message)
  if (!baixada?.length) return reversao.falhar('Esta conta já foi paga em outra tela. Recarregue a página', 409)
  reversao.adicionar('baixa da conta', () => supabase.from('contas_a_pagar').update({
    pago: conta.pago, status: conta.status, juros: conta.juros, desconto: conta.desconto,
  }).eq('id', cod_conta))

  const { error: errFluxo } = await supabase.from('fluxo_caixa').insert({
    tipo_caixa: 'Caixa',
    despesa: conta.despesa,
    descricao: conta.descricao || conta.despesa,
    historico: `Pagamento: ${conta.descricao || conta.despesa}`,
    credito: 0,
    debito: valorFinal,
    data: hoje,
    tipo: 'D',
    condicao: forma_pgto,
    plano_contas: conta.plano_contas,
  })
  if (errFluxo) return reversao.falhar('Erro ao lançar no caixa: ' + errFluxo.message)

  return NextResponse.json({ ok: true })
}

// POST nova conta a pagar
export async function PUT(req: NextRequest) {
  const supabase = await createServerSupabase()
  const body = await req.json()
  const { data, error } = await supabase.from('contas_a_pagar').insert(body).select().single()
  if (error) return NextResponse.json({ erro: error.message }, { status: 500 })
  return NextResponse.json(data, { status: 201 })
}

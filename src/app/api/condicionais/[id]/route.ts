import { NextResponse } from 'next/server'
import { createServerSupabase } from '@/lib/supabase/server'
import { Reversao, ajustarEstoque } from '@/lib/gravacao'

export const dynamic = 'force-dynamic'

export async function GET(
  _request: Request,
  { params }: { params: { id: string } }
) {
  const supabase = await createServerSupabase()
  const { data, error } = await supabase
    .from('vendas_condicionais')
    .select('*, vendas_condicionais_itens(*)')
    .eq('id', params.id)
    .single()

  if (error || !data) return NextResponse.json({ erro: 'Não encontrado' }, { status: 404 })
  return NextResponse.json(data)
}

export async function PATCH(
  request: Request,
  { params }: { params: { id: string } }
) {
  const supabase = await createServerSupabase()
  const body = await request.json()

  const { data: cond, error: errCond } = await supabase
    .from('vendas_condicionais')
    .select('*, vendas_condicionais_itens(*)')
    .eq('id', params.id)
    .maybeSingle()
  if (errCond) return NextResponse.json({ erro: 'Erro ao carregar a condicional (nada foi alterado): ' + errCond.message }, { status: 500 })
  if (!cond) return NextResponse.json({ erro: 'Condicional não encontrada' }, { status: 404 })
  if (body.confirmar && (cond.status === 'confirmada' || cond.status === 'devolvida')) {
    return NextResponse.json({ erro: `Esta condicional já foi encerrada (${cond.status}). Recarregue a página.` }, { status: 409 })
  }

  const reversao = new Reversao(`Condicional #${params.id}`)
  const itensCond = cond.vendas_condicionais_itens as any[]

  // 1. Status de cada item
  const novoStatus = new Map<number, string>((body.itens || []).map((i: any) => [Number(i.id), i.status]))
  for (const item of itensCond) {
    const status = novoStatus.get(Number(item.id))
    if (!status || status === item.status) continue
    const { error } = await supabase.from('vendas_condicionais_itens').update({ status }).eq('id', item.id)
    if (error) return reversao.falhar(`Erro ao atualizar a peça "${item.produto}": ` + error.message)
    reversao.adicionar(`peça "${item.produto}"`, () =>
      supabase.from('vendas_condicionais_itens').update({ status: item.status }).eq('id', item.id))
  }

  // 2. Status da condicional ANTES da venda: se ficasse por último e falhasse, ela continuaria
  //    aberta com a venda já criada, e confirmar de novo duplicaria a venda.
  const mudarStatus = async (status: string) => {
    const { data, error } = await supabase.from('vendas_condicionais')
      .update({ status }).eq('id', params.id).eq('status', cond.status).select('id')
    if (error) return reversao.falhar('Erro ao atualizar a condicional: ' + error.message)
    if (!data?.length) return reversao.falhar('A condicional foi alterada em outra tela. Recarregue a página', 409)
    reversao.adicionar('status da condicional', () =>
      supabase.from('vendas_condicionais').update({ status: cond.status }).eq('id', params.id))
    return null
  }

  if (!body.confirmar) {
    if (body.status) {
      const falha = await mudarStatus(body.status)
      if (falha) return falha
    }
    return NextResponse.json({ ok: true })
  }

  const itensConfirmados = itensCond.filter(i => (novoStatus.get(Number(i.id)) || i.status) === 'ficou')
  const itensVenda: any[] = [...itensConfirmados, ...(body.itens_extras || [])]
  const descValor = Number(body.desc_valor || 0)

  // Tudo devolvido
  if (itensVenda.length === 0) {
    const falha = await mudarStatus('devolvida')
    if (falha) return falha
    return NextResponse.json({ ok: true, status: 'devolvida' })
  }

  const falha = await mudarStatus('confirmada')
  if (falha) return falha

  // 3. Venda e itens
  const totalItens = itensVenda.reduce((s: number, i: any) => s + Number(i.preco_venda) * i.quantidade, 0)
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })

  const { data: venda, error: errVenda } = await supabase
    .from('vendas')
    .insert({
      cod_cliente: cond.cod_cliente ?? null,
      nome_cliente: cond.nome_cliente,
      vendedor: cond.vendedor ?? null,
      valor_total: Math.max(0, totalItens - descValor),
      desc_valor: descValor,
      desc_porcentagem: 0,
      situacao: 'Venda',
      forma_pagamento: 'A Definir',
      observacao: `Condicional #${params.id}`,
      data: hoje,
    })
    .select()
    .single()
  if (errVenda || !venda) return reversao.falhar('Erro ao criar a venda: ' + (errVenda?.message ?? 'sem resposta do banco'))
  reversao.adicionar(`venda #${venda.id}`, () => supabase.from('vendas').delete().eq('id', venda.id))

  const { error: errItens } = await supabase.from('vendas_itens').insert(
    itensVenda.map((i: any) => ({
      cod_venda: venda.id,
      cod_produto: i.cod_produto ?? null,
      produto: i.produto,
      preco_venda: i.preco_venda,
      quantidade: i.quantidade,
      sub_total: Number(i.preco_venda) * i.quantidade,
      desconto_valor: 0,
      desconto_pct: 0,
    }))
  )
  if (errItens) return reversao.falhar('Erro ao gravar os itens da venda: ' + errItens.message)

  // 4. Estoque: venda já gravada, falha vira aviso
  const avisos: string[] = []
  await ajustarEstoque(
    supabase,
    itensVenda.map((i: any) => ({ cod_produto: i.cod_produto, produto: i.produto, delta: -Number(i.quantidade) })),
    avisos, `Venda #${venda.id}`,
  )

  return NextResponse.json({
    ok: true,
    status: 'confirmada',
    venda_id: venda.id,
    codigo_legado: venda.codigo_legado ?? null,
    avisos,
  })
}

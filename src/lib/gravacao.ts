// src/lib/gravacao.ts — gravação de dinheiro/estoque sem engolir erro
//
// Grupo A (falha antes de o dinheiro estar registrado): Reversao desfaz o que foi criado e devolve erro.
// Grupo B (falha depois): a operação fica gravada e a falha vira um aviso mostrado na tela.
import { NextResponse } from 'next/server'

type Resposta = { error: { message: string } | null }

export class Reversao {
  private passos: { descricao: string; desfazer: () => PromiseLike<Resposta> }[] = []

  // rotulo identifica o registro para conferência manual, ex.: "Venda #123"
  constructor(private rotulo: string) {}

  adicionar(descricao: string, desfazer: () => PromiseLike<Resposta>) {
    this.passos.push({ descricao, desfazer })
  }

  // Desfaz na ordem inversa e devolve a resposta de erro para a tela
  async falhar(mensagem: string, status = 500) {
    console.error(`[${this.rotulo}] ${mensagem}`)
    const pendentes: string[] = []
    for (const p of [...this.passos].reverse()) {
      const { error } = await p.desfazer()
      if (error) {
        console.error(`[${this.rotulo}] falha ao desfazer ${p.descricao}: ${error.message}`)
        pendentes.push(p.descricao)
      }
    }
    const complemento = pendentes.length > 0
      ? `ATENÇÃO: não foi possível desfazer tudo (${this.rotulo}: ${pendentes.join(', ')}). NÃO lance de novo antes de conferir esse registro.`
      : 'Nada foi gravado. Você pode tentar de novo.'
    return NextResponse.json({ erro: `${mensagem} — ${complemento}` }, { status })
  }
}

export function avisar(avisos: string[], rotulo: string, aviso: string, detalhe?: string) {
  console.error(`[${rotulo}] ${aviso}${detalhe ? ` (${detalhe})` : ''}`)
  avisos.push(aviso)
}

export const reais = (v: number) => `R$ ${Number(v || 0).toFixed(2).replace('.', ',')}`

type Movimento = { cod_produto?: number | string | null; produto?: string; delta: number }

// Soma (delta > 0) ou baixa (delta < 0) o estoque; a baixa nunca deixa o saldo abaixo de zero.
// Só chamar depois de o dinheiro estar gravado: falha aqui vira aviso, não erro.
export async function ajustarEstoque(supabase: any, movimentos: Movimento[], avisos: string[], rotulo: string, extra: Record<string, any> = {}) {
  const porProduto = new Map<number, { nome: string; delta: number }>()
  for (const m of movimentos) {
    if (!m.cod_produto) continue
    const id = Number(m.cod_produto)
    const atual = porProduto.get(id)
    porProduto.set(id, {
      nome: atual?.nome || m.produto || `produto #${id}`,
      delta: (atual?.delta || 0) + Number(m.delta),
    })
  }

  for (const [id, { nome, delta }] of Array.from(porProduto)) {
    if (!delta) continue
    const acao = `${delta > 0 ? 'some' : 'baixe'} ${Math.abs(delta)} manualmente`
    const { data: prod, error: errLer } = await supabase
      .from('produtos').select('estoque').eq('id', id).maybeSingle()
    if (errLer) {
      avisar(avisos, rotulo, `O estoque de "${nome}" não foi atualizado: ${acao}.`, errLer.message)
      continue
    }
    if (!prod) {
      avisar(avisos, rotulo, `O produto "${nome}" não foi encontrado no cadastro; o estoque não foi atualizado.`)
      continue
    }
    const saldo = Number(prod.estoque) || 0
    const { data: gravado, error: errGravar } = await supabase
      .from('produtos')
      .update({ estoque: delta > 0 ? saldo + delta : Math.max(0, saldo + delta), ...extra })
      .eq('id', id)
      .select('id')
    if (errGravar || !gravado?.length) {
      avisar(avisos, rotulo, `O estoque de "${nome}" não foi atualizado: ${acao}.`, errGravar?.message)
    }
  }
}

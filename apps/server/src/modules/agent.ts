import { env } from '../env'
import { call, type CallTrace } from '../gateway'
import { simMath } from '../lib/similarity'
import type { SolutionNode } from '../types'

/**
 * 独立解题（下一迭代 D2）
 *
 * 最小 agent 循环：
 *   1. 依据题干 + 联网取证生成解（method / 3–7 节点 / answer / 推导）；
 *   2. 本地自检：答案与推导最后一步是否一致（表示层归一后的相似度）；
 *   3. 不一致时带反馈再解一次（最多 2 轮），取第二轮；仍不一致则降低置信并标注。
 *
 * 注意：自检不做代数化简、不替代人工；无法判定时一律标注，不假装确定。
 */
export interface AgentSolution {
  solution: { method: string; nodes: SolutionNode[]; answer: string }
  derivation: { text: string; latex: string | null }[]
  knowledge_points: string[]
  self_check: { rounds: number; consistent: boolean | null; note: string }
}

type ReasonOut = {
  solution: { method: string; nodes: SolutionNode[]; answer: string }
  derivation: { text: string; latex: string | null }[]
  knowledge_points?: string[]
  confidence?: number
  basis?: string
}

export async function solveWithAgent(input: {
  stemText: string
  evidence: string
  trace: CallTrace[]
  /** 演示模式下解题依赖样本标注；真实模式忽略 */
  sampleId?: string | null
}): Promise<AgentSolution> {
  const first = await call<ReasonOut>(
    'reason',
    { stemText: input.stemText, evidence: input.evidence, sampleId: input.sampleId ?? undefined },
    input.trace,
  )
  const out: AgentSolution = {
    solution: first.solution,
    derivation: Array.isArray(first.derivation) ? first.derivation : [],
    knowledge_points: Array.isArray(first.knowledge_points) ? first.knowledge_points.filter(Boolean) : [],
    self_check: { rounds: 1, consistent: null, note: '未开启自检' },
  }

  if (!env.reasonSelfCheck) return out

  const consistent = checkConsistency(out.solution.answer, out.derivation)
  if (consistent !== false) {
    out.self_check = { rounds: 1, consistent, note: consistent ? '答案与推导末步一致' : '推导不足，无法自检' }
    return out
  }

  // 不一致：带反馈重解一次（最多 2 轮，超出则保留第一轮并标注）
  try {
    const second = await call<ReasonOut>(
      'reason',
      {
        stemText: input.stemText,
        evidence: input.evidence,
        sampleId: input.sampleId ?? undefined,
        retryNote:
          `上一次给出的结论是 ${out.solution.answer}，但推导最后一步是 ${
            lastLatex(out.derivation) || '（空）'
          }，两者不一致。请重新审题，逐步核对后给出自洽的答案与推导。`,
      },
      input.trace,
    )
    const secondOk = checkConsistency(second.solution.answer, second.derivation ?? [])
    out.solution = second.solution
    out.derivation = Array.isArray(second.derivation) ? second.derivation : []
    if (Array.isArray(second.knowledge_points) && second.knowledge_points.length) {
      out.knowledge_points = second.knowledge_points.filter(Boolean)
    }
    out.self_check = {
      rounds: 2,
      consistent: secondOk,
      note: secondOk ? '第二轮修订后自洽' : '两轮仍不一致，结论需人工核对',
    }
    return out
  } catch {
    out.self_check = { rounds: 1, consistent: false, note: '自检不一致，修订轮失败，结论需人工核对' }
    return out
  }
}

function lastLatex(derivation: { text: string; latex: string | null }[]): string {
  const last = derivation[derivation.length - 1]
  return String(last?.latex ?? last?.text ?? '')
}

/** null=推导不足无法判断；true/false=一致与否 */
function checkConsistency(answer: string, derivation: { text: string; latex: string | null }[]): boolean | null {
  const a = String(answer ?? '').trim()
  const tail = lastLatex(derivation)
  if (!a || !tail) return null
  const s = simMath(a, tail)
  if (s >= 0.6) return true
  // 只在两者都是"有内容的数学串"时才判不一致，避免文本步骤误伤
  if (s > 0 && a.length >= 2) return false
  return null
}

/**
 * 双路检索互校（纯函数层，不依赖网络 / 存储，便于单测）。
 *
 * F 路 = 题库 + 公共题池的文本相似度（题库指纹召回）；
 * V 路 = 题干向量余弦召回。
 * 判定口径见 docs/dual-retrieval.md：
 *  - 两路一致且各自过阈值 → dual_confirmed（自动复用题库解）
 *  - 不一致 / 仅一路过阈值 → needs_review（候选 Top3 供学生裁定，先走模型解）
 *  - 两路都不过阈值 → miss
 *  - 向量不可用 → degraded_single（保持 F 路原自动命中逻辑，不伪造向量分）
 */

export type DualSource = 'self_built_bank' | 'user_pool'

export interface DualCandidate {
  source: DualSource
  question_id: string
  /** 展示分：有双路分取平均，只有一路取该路分 */
  score: number
  fingerprint_score: number | null
  vector_score: number | null
  agreed: boolean
  stem_excerpt: string
}

export interface FPick {
  source: DualSource
  question_id: string
  score: number
  stem_excerpt?: string
}

export interface VPick {
  source: DualSource
  question_id: string
  score: number
  stem_excerpt?: string
}

export type DualDecision = 'exact' | 'dual_confirmed' | 'needs_review' | 'miss' | 'degraded_single' | 'skipped' | 'manual_confirmed'

export interface DualChannels {
  fingerprint: { available: boolean; top1: number | null; top2: number | null; margin: number | null; pass: boolean }
  vector: { available: boolean; top1: number | null; top2: number | null; margin: number | null; pass: boolean; model?: string }
  agree: boolean
}

export interface DualDecisionResult {
  decision: Extract<DualDecision, 'dual_confirmed' | 'needs_review' | 'miss' | 'degraded_single'>
  hit: boolean
  matched_by: 'dual' | 'fingerprint' | 'none'
  candidates: DualCandidate[]
  channels: DualChannels
  reason: string
  scores: {
    fingerprint_top1: number | null
    fingerprint_top2: number | null
    vector_top1: number | null
    vector_top2: number | null
  }
}

const F_HIT_MIN = 0.62
const round4 = (n: number): number => Number(n.toFixed(4))

export function excerptOf(text: string | null | undefined, max = 90): string {
  const s = String(text ?? '')
    .replace(/\$[^$]*\$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function keyOf(c: { source: string; question_id: string }): string {
  return `${c.source}\u0000${c.question_id}`
}

/** 合并两路候选并稳定排序：agreed → 双路都有分 → score 降序 → 指纹分降序 → source / question_id 字典序 */
export function mergeDualCandidates(f: FPick[], v: VPick[], displayLimit = 3): DualCandidate[] {
  const map = new Map<string, DualCandidate>()
  for (const item of f) {
    const k = keyOf(item)
    const score = round4(Number(item.score) || 0)
    map.set(k, {
      source: item.source,
      question_id: item.question_id,
      score,
      fingerprint_score: score,
      vector_score: null,
      agreed: false,
      stem_excerpt: item.stem_excerpt ?? '',
    })
  }
  for (const item of v) {
    const k = keyOf(item)
    const vScore = round4(Number(item.score) || 0)
    const cur = map.get(k)
    if (cur) {
      cur.vector_score = vScore
      cur.agreed = cur.fingerprint_score != null && cur.vector_score != null
      const scores = [cur.fingerprint_score, cur.vector_score].filter((n): n is number => n != null)
      cur.score = round4(scores.reduce((a, b) => a + b, 0) / scores.length)
      if (!cur.stem_excerpt && item.stem_excerpt) cur.stem_excerpt = item.stem_excerpt
    } else {
      map.set(k, {
        source: item.source,
        question_id: item.question_id,
        score: vScore,
        fingerprint_score: null,
        vector_score: vScore,
        agreed: false,
        stem_excerpt: item.stem_excerpt ?? '',
      })
    }
  }
  const sorted = [...map.values()].sort((a, b) => {
    if (a.agreed !== b.agreed) return a.agreed ? -1 : 1
    const aBoth = a.fingerprint_score != null && a.vector_score != null
    const bBoth = b.fingerprint_score != null && b.vector_score != null
    if (aBoth !== bBoth) return aBoth ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    const fa = a.fingerprint_score ?? -1
    const fb = b.fingerprint_score ?? -1
    if (fb !== fa) return fb - fa
    if (a.source !== b.source) return a.source < b.source ? -1 : 1
    return a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0
  })
  return sorted.slice(0, displayLimit)
}

/** F 路阈值：F_top1 ≥ highScore 或（F_top1 ≥ 0.62 且与第二名拉开 ≥ margin） */
export function fingerprintPass(top1: number | null, top2: number | null, highScore = 0.85, margin = 0.08): boolean {
  if (top1 == null || top1 <= 0) return false
  if (top1 >= highScore) return true
  const gap = top2 == null ? 1 : top1 - top2
  return top1 >= F_HIT_MIN && gap >= margin
}

/** V 路阈值：V_top1 ≥ threshold 且（只有 1 个候选时边际记 1）与 V_top2 的差 ≥ margin */
export function vectorPass(top1: number | null, top2: number | null, threshold = 0.8, margin = 0.03): boolean {
  if (top1 == null) return false
  const vMargin = top2 == null ? 1 : top1 - top2
  return top1 >= threshold && vMargin >= margin
}

export interface DualDecideInput {
  /** 已按分数降序的 F 路候选（至少 Top5） */
  fingerprint: FPick[]
  /** 已按分数降序的 V 路候选（无命中时为空） */
  vector: VPick[]
  /** 向量路是否可用；false 时走降级单路 */
  vectorAvailable: boolean
  vectorUnavailableReason?: string
  highScore?: number
  locateMargin?: number
  vectorThreshold?: number
  vectorMargin?: number
  vectorModel?: string
  displayLimit?: number
}

export function decideDual(input: DualDecideInput): DualDecisionResult {
  const limit = input.displayLimit ?? 3
  const highScore = input.highScore ?? 0.85
  const locateMargin = input.locateMargin ?? 0.08
  const vThreshold = input.vectorThreshold ?? 0.8
  const vMargin = input.vectorMargin ?? 0.03

  const f = Array.isArray(input.fingerprint) ? input.fingerprint : []
  const fTop1 = f[0] ? round4(f[0].score) : null
  const fTop2 = f[1] ? round4(f[1].score) : null
  const fPass = fingerprintPass(fTop1, fTop2, highScore, locateMargin)

  if (!input.vectorAvailable) {
    const candidates = mergeDualCandidates(f.slice(0, Math.max(limit, 3)), [], limit)
    const reason = `向量检索不可用（${input.vectorUnavailableReason ?? '未就绪'}），已降级为文本相似度单路检索`
    return {
      decision: 'degraded_single',
      hit: fPass && Boolean(f[0]),
      matched_by: fPass && f[0] ? 'fingerprint' : 'none',
      candidates,
      channels: {
        fingerprint: { available: true, top1: fTop1, top2: fTop2, margin: fTop1 != null && fTop2 != null ? round4(fTop1 - fTop2) : null, pass: fPass },
        vector: { available: false, top1: null, top2: null, margin: null, pass: false },
        agree: false,
      },
      reason,
      scores: { fingerprint_top1: fTop1, fingerprint_top2: fTop2, vector_top1: null, vector_top2: null },
    }
  }

  const v = Array.isArray(input.vector) ? input.vector : []
  const vTop1 = v[0] ? round4(v[0].score) : null
  const vTop2 = v[1] ? round4(v[1].score) : null
  const vPass = vectorPass(vTop1, vTop2, vThreshold, vMargin)
  const agree = Boolean(f[0] && v[0] && keyOf(f[0]) === keyOf(v[0]))
  const candidates = mergeDualCandidates(f.slice(0, Math.max(limit, 3)), v.slice(0, Math.max(limit, 3)), limit)
  const fMargin = fTop1 != null && fTop2 != null ? round4(fTop1 - fTop2) : null
  const vMarginActual = vTop1 != null ? (vTop2 == null ? 1 : round4(vTop1 - vTop2)) : null

  const channels: DualChannels = {
    fingerprint: { available: true, top1: fTop1, top2: fTop2, margin: fMargin, pass: fPass },
    vector: { available: true, top1: vTop1, top2: vTop2, margin: vMarginActual, pass: vPass, model: input.vectorModel },
    agree,
  }
  const scores = { fingerprint_top1: fTop1, fingerprint_top2: fTop2, vector_top1: vTop1, vector_top2: vTop2 }

  if (agree && fPass && vPass) {
    return {
      decision: 'dual_confirmed',
      hit: true,
      matched_by: 'dual',
      candidates,
      channels,
      reason: '双路一致命中：题库指纹与向量检索指向同一题',
      scores,
    }
  }
  if (fPass || vPass) {
    return {
      decision: 'needs_review',
      hit: false,
      matched_by: 'none',
      candidates,
      channels,
      reason: '双路检索未达成一致，未自动复用题库原解',
      scores,
    }
  }
  return {
    decision: 'miss',
    hit: false,
    matched_by: 'none',
    candidates,
    channels,
    reason: '双路检索均未命中',
    scores,
  }
}

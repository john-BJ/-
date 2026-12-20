import type { SimilarConfidence, SimilarItem } from '../../types'

/**
 * 类似题检索（T3）：纯函数、无 IO，便于单测与离线 QA。
 *
 * 打分公式（固定在 SCORE_WEIGHTS，不散落）：
 *   score = 0.55*tag_overlap + 0.15*topic_match + 0.10*difficulty_score + 0.20*stem_sim
 *   tag_overlap     = |K_q ∩ K_c| / max(1, min(|K_q|, |K_c|))   （规范标签名精确匹配）
 *   topic_match     = 1 / 0
 *   difficulty_score= 1 - |d1-d2| / 2（任一方缺失取 0.5）
 *   stem_sim        = trigramJaccard(stem_plain)
 * 排除：同 question_id、同题干（归一化后相等）、空题干。
 * 高置信：score ≥ high 且 shared_tags.length ≥ 1。
 */

export const SCORE_WEIGHTS = { tag: 0.55, topic: 0.15, difficulty: 0.1, stem: 0.2 } as const
export const DEFAULT_HIGH = 0.62
export const DEFAULT_MARGIN = 0.08
export const DEFAULT_LIMIT = 5

export interface SimilarQuestionInput {
  question_id: string | null
  stem_plain: string
  knowledge_points: string[]
  topic: string | null
  difficulty: 1 | 2 | 3 | null
}

export interface SimilarCandidate extends SimilarQuestionInput {
  id: string
  source: 'bank' | 'user'
}

export interface RankOptions {
  limit?: number
  high?: number
  margin?: number
}

export interface RankedSimilar {
  items: SimilarItem[]
  high_conf_count: number
  total_candidates: number
  top1_score: number
  top2_score: number
  gap: number
}

export function plainStem(s: string): string {
  return String(s ?? '')
    .replace(/\$+/g, ' ')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}_^]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function stemKey(s: string): string {
  return plainStem(s).replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
}

export function trigrams(norm: string): Set<string> {
  const s = String(norm ?? '')
  const out = new Set<string>()
  if (!s) return out
  if (s.length <= 3) {
    if (s.length) out.add(s)
    return out
  }
  for (let i = 0; i <= s.length - 3; i++) out.add(s.slice(i, i + 3))
  return out
}

/** 归一化题干的 trigram Jaccard；任一方为空返回 0，超过 600 字截断 */
export function trigramJaccard(a: string, b: string): number {
  const ka = stemKey(a).slice(0, 600)
  const kb = stemKey(b).slice(0, 600)
  if (!ka || !kb) return 0
  const A = trigrams(ka)
  const B = trigrams(kb)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  const union = A.size + B.size - inter
  return union ? Number((inter / union).toFixed(4)) : 0
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

function clipStem(s: string, max = 120): string {
  const t = plainStem(s)
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

export function confidenceOf(score: number, sharedTags: number, high: number): SimilarConfidence {
  if (score >= high && sharedTags >= 1) return 'high'
  if (score >= 0.45 || sharedTags >= 1) return 'medium'
  return 'low'
}

export function rankSimilarQuestions(
  input: SimilarQuestionInput,
  candidates: SimilarCandidate[],
  opts: RankOptions = {},
): RankedSimilar {
  const limit = Math.max(1, Math.min(10, Math.floor(opts.limit ?? DEFAULT_LIMIT)))
  const high = opts.high ?? DEFAULT_HIGH
  const margin = opts.margin ?? DEFAULT_MARGIN

  const qTags = Array.from(new Set((input.knowledge_points ?? []).map((t) => String(t ?? '').trim()).filter(Boolean)))
  const qKey = stemKey(input.stem_plain)
  const seenKeys = new Set<string>()
  if (qKey) seenKeys.add(qKey)

  const scored: { cand: SimilarCandidate; score: number; shared: string[]; tagOverlap: number; topicMatch: number; diffScore: number; stemSim: number }[] = []
  for (const c of candidates) {
    if (!c || !c.id) continue
    if (input.question_id && c.id === input.question_id) continue
    const key = stemKey(c.stem_plain)
    if (!key) continue
    if (seenKeys.has(key)) continue
    seenKeys.add(key)

    const cTags = Array.from(new Set((c.knowledge_points ?? []).map((t) => String(t ?? '').trim()).filter(Boolean)))
    const cTagSet = new Set(cTags)
    const shared = qTags.filter((t) => cTagSet.has(t))
    const denom = Math.max(1, Math.min(qTags.length, cTags.length))
    const tagOverlap = qTags.length && cTags.length ? shared.length / denom : 0
    const topicMatch = input.topic && c.topic && input.topic === c.topic ? 1 : 0
    const diffScore = input.difficulty && c.difficulty ? 1 - Math.abs(input.difficulty - c.difficulty) / 2 : 0.5
    const stemSim = trigramJaccard(input.stem_plain, c.stem_plain)
    const score = round4(
      SCORE_WEIGHTS.tag * tagOverlap +
        SCORE_WEIGHTS.topic * topicMatch +
        SCORE_WEIGHTS.difficulty * diffScore +
        SCORE_WEIGHTS.stem * stemSim,
    )
    scored.push({ cand: c, score, shared, tagOverlap, topicMatch, diffScore, stemSim })
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const da = input.difficulty && a.cand.difficulty ? Math.abs(input.difficulty - a.cand.difficulty) : 9
    const db = input.difficulty && b.cand.difficulty ? Math.abs(input.difficulty - b.cand.difficulty) : 9
    if (da !== db) return da - db
    return a.cand.id.localeCompare(b.cand.id)
  })

  const top1 = scored[0]?.score ?? 0
  const top2 = scored[1]?.score ?? 0
  const gap = round4(top1 - top2)
  const highConfCount = scored.filter((s) => s.score >= high && s.shared.length >= 1).length

  const items: SimilarItem[] = scored.slice(0, limit).map((s) => {
    const conf = confidenceOf(s.score, s.shared.length, high)
    const sharedText = s.shared.length ? `共享标签 ${s.shared.length} 个` : '无共享标签'
    const reasonBits: string[] = []
    reasonBits.push(`score ${s.score.toFixed(2)} ${s.score >= high ? '≥' : '<'} ${high}`)
    reasonBits.push(sharedText)
    reasonBits.push(`top1-top2 gap ${gap.toFixed(2)} ${gap >= margin ? '≥' : '<'} ${margin}`)

    const basis: string[] = []
    for (const t of s.shared.slice(0, 4)) basis.push(`shared_tag:${t}`)
    if (s.topicMatch) basis.push(`topic:${s.cand.topic}`)
    if (s.cand.difficulty) basis.push(`difficulty:${input.difficulty ?? '?'}→${s.cand.difficulty}`)
    basis.push(`stem_sim:${s.stemSim.toFixed(2)}`)

    const parts: string[] = []
    if (s.shared.length) parts.push(`共享标签「${s.shared.slice(0, 3).join('、')}」`)
    if (s.topicMatch) parts.push(`同一专题「${s.cand.topic}」`)
    if (input.difficulty && s.cand.difficulty) parts.push(`难度相近（${input.difficulty}→${s.cand.difficulty}）`)
    if (!parts.length) parts.push(`题干相似度 ${(s.stemSim * 100).toFixed(0)}%（无共享标签）`)

    return {
      id: s.cand.id,
      origin: 'bank',
      stem: clipStem(s.cand.stem_plain),
      knowledge_points: s.cand.knowledge_points ?? [],
      shared_tags: s.shared,
      topic: s.cand.topic,
      difficulty: s.cand.difficulty,
      score: s.score,
      confidence: conf,
      confidence_reason: reasonBits.join('；'),
      match_basis: basis,
      recommend_reason: parts.join('；'),
      source: { type: 'self_bank', site: null, title: null, url: null, fetched_at: null },
      verified: true,
    }
  })

  return {
    items,
    high_conf_count: highConfCount,
    total_candidates: candidates.length,
    top1_score: top1,
    top2_score: top2,
    gap,
  }
}

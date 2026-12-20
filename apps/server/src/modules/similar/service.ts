import { env } from '../../env'
import { ApiError, err } from '../../lib/errors'
import type { CallTrace } from '../../gateway'
import { repo, type SimilarRecommendationRec } from '../../store/db'
import { bankQuestionsFresh } from '../../bank/loader'
import { questionMap } from '../../bank/questions'
import type { SimilarFallback, SimilarItem, SimilarResult } from '../../types'
import { DEFAULT_HIGH, DEFAULT_MARGIN, DEFAULT_LIMIT, plainStem, rankSimilarQuestions, type SimilarCandidate, type SimilarQuestionInput, type RankedSimilar } from './retrieve'
import { supplementOnline, type OnlineSupplementOutcome } from './online'

/**
 * 类似题推荐服务（T3 + T4）。
 *
 * 1) 从批改记录取知识标签（grade.knowledge_points → locate.knowledge_points），为空报 400 NO_KNOWLEDGE_TAGS；
 * 2) 在题库（数学 1001 + 物理 1626）+ 用户题池里按规范标签检索打分（rankSimilarQuestions，纯函数；题库候选按同学科过滤）；
 * 3) 高置信候选 < minResults 时调用 T4 的 supplementOnline 联网补充；
 * 4) 合并：题库项在前（高置信优先保留，为联网项腾出至多 maxExtra 个位置），总量 ≤ limit；
 * 5) 结果按 grade_task_id 缓存（similar_recommendations，TTL 24h；在线失败 5 分钟内不重试）。
 */

export interface RecommendOptions {
  ownerId: string
  gradeTaskId: string
  limit?: number
  force?: boolean
}

type StoredResult = { result: SimilarResult; online_failed_until?: string | null }

const ONLINE_FAIL_MS = 5 * 60 * 1000

function candidatePool(subject?: 'math' | 'physics' | null): { candidates: SimilarCandidate[]; total: number } {
  // 同学科隔离：数学错题只从数学题库找同类题，物理错题只从物理题库找（用户题池不受限）
  const bank: SimilarCandidate[] = bankQuestionsFresh()
    .filter((q) => q.status !== 'archived' && q.stem_plain && (!subject || q.subject === subject))
    .map((q) => ({
      id: q.question_id,
      question_id: q.question_id,
      stem_plain: q.stem_plain,
      knowledge_points: q.knowledge_points ?? [],
      topic: q.topic ?? null,
      difficulty: (q.difficulty as 1 | 2 | 3) ?? null,
      source: 'bank' as const,
    }))
  const users: SimilarCandidate[] = repo
    .listUserQuestions()
    .filter((u) => u.stem_plain)
    .map((u) => ({
      id: u.question_id ?? u.uq_id,
      question_id: null,
      stem_plain: u.stem_plain,
      knowledge_points: u.knowledge_points ?? [],
      topic: null,
      difficulty: null,
      source: 'user' as const,
    }))
  // 去重：题库与用户题池可能收录同一道题（同 id 或同题干由 rank 内部再筛）
  const seen = new Set<string>()
  const merged: SimilarCandidate[] = []
  for (const c of [...bank, ...users]) {
    if (seen.has(c.id)) continue
    seen.add(c.id)
    merged.push(c)
  }
  return { candidates: merged, total: merged.length }
}

function fallbackOf(partial: Partial<SimilarFallback> = {}): SimilarFallback {
  return {
    triggered: false,
    reasons: [],
    status: 'skipped',
    provider: null,
    model: null,
    retrieval: null,
    elapsed_ms: 0,
    added: 0,
    dropped: { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: 0, no_answer: 0 },
    error: null,
    ...partial,
  }
}

function mergeItems(bankItems: SimilarItem[], onlineItems: SimilarItem[], limit: number, highConfCount: number): SimilarItem[] {
  let base = bankItems
  if (onlineItems.length) {
    // 题库项在前，但为联网补充预留位置：至少保留高置信项，其余按分数保留到 limit - online
    const keep = Math.max(limit - onlineItems.length, Math.min(bankItems.length, highConfCount))
    base = bankItems.slice(0, Math.max(0, Math.min(bankItems.length, keep)))
  }
  const merged = [...base, ...onlineItems]
  return merged.slice(0, limit)
}

export function buildNotice(highConfCount: number, fallback: SimilarFallback): string {
  const head = `题库高置信候选 ${highConfCount} 条（阈值 ≥${env.similar.minResults}）`
  if (!fallback.triggered) return head
  if (fallback.status === 'ok') return `${head}，已联网补充 ${fallback.added} 条；联网结果仅供参考，未与题库互校`
  if (fallback.status === 'empty') return `${head}，已联网检索但未找到合格补充题（${fallback.error ?? 'no_qualified_items'}）`
  if (fallback.status === 'quota_exceeded') return `${head}，本次联网补充已达每小时上限，未再联网`
  if (fallback.status === 'failed') return `${head}，联网补充失败（${fallback.error ?? 'failed'}），仅展示题库结果`
  if (fallback.status === 'disabled') return `${head}，联网补充未启用或检索源不可用（${fallback.error ?? 'disabled'}）`
  return head
}

export async function recommendSimilar(opts: RecommendOptions): Promise<SimilarResult> {
  const started = Date.now()
  const limit = Math.max(1, Math.min(10, Math.floor(opts.limit ?? env.similar.limit ?? DEFAULT_LIMIT)))
  const g = repo.getGrading(opts.gradeTaskId)
  if (!g || g.owner_id !== opts.ownerId) throw err.notFound('批改结果')
  const sol = repo.getConfirmation(g.confirm_id)
  const loc = sol ? repo.getLocate(sol.confirm_id) : undefined

  const rawTags = g.knowledge_points?.length ? g.knowledge_points : loc?.knowledge_points ?? []
  const knowledge_points = Array.from(new Set(rawTags.map((t) => String(t ?? '').trim()).filter(Boolean)))
  if (!knowledge_points.length) {
    throw new ApiError(
      400,
      'NO_KNOWLEDGE_TAGS',
      '该题暂无知识标签，无法按标签检索类似题',
      '请回到确认页补充知识标签（1–5 个）后重新批改，或等待识别期打标完成',
    )
  }

  const questionId = g.result.provenance.question_id ?? null
  const bankQ = questionId ? questionMap().get(questionId) : undefined
  const stemPlain = plainStem(loc?.stem ?? bankQ?.stem_plain ?? '')
  const question: SimilarQuestionInput = {
    question_id: questionId,
    stem_plain: stemPlain,
    knowledge_points,
    topic: bankQ?.topic ?? null,
    difficulty: (bankQ?.difficulty as 1 | 2 | 3) ?? null,
  }

  const high = env.similar.highScore ?? DEFAULT_HIGH
  const margin = env.similar.margin ?? DEFAULT_MARGIN

  // 缓存命中：TTL 内、非 force、标签与 limit 一致
  const cachedRec = repo.getSimilarRec(opts.gradeTaskId)
  if (!opts.force && cachedRec && cachedRec.owner_id === opts.ownerId && new Date(cachedRec.expires_at).getTime() > Date.now()) {
    const stored = cachedRec.bank_result as StoredResult | null
    if (
      stored?.result &&
      stored.result.items &&
      stored.result.thresholds?.high === high &&
      stored.result.knowledge_points?.join('|') === knowledge_points.join('|')
    ) {
      return {
        ...stored.result,
        items: stored.result.items.slice(0, limit),
        meta: { ...stored.result.meta, cached: true, ms: Date.now() - started },
      }
    }
  }

  const trace: CallTrace[] = []
  const tBank = Date.now()
  // T4 候选池按学科隔离（仅题库；用户题池保留）
  const { candidates, total } = candidatePool(bankQ?.subject ?? null)
  const bank: RankedSimilar = rankSimilarQuestions(question, candidates, { limit, high, margin })
  const bankMs = Date.now() - tBank

  // T4：高置信不足 → 联网补充（遵守 5 分钟失败缓存）
  const failUntil = (cachedRec?.bank_result as StoredResult | undefined)?.online_failed_until
  const failCooling = Boolean(failUntil && new Date(failUntil).getTime() > Date.now())
  let online: OnlineSupplementOutcome = { items: [], fallback: fallbackOf() }
  if (bank.high_conf_count < env.similar.minResults) {
    if (failCooling && !opts.force) {
      const prev = (cachedRec?.bank_result as StoredResult | undefined)?.result?.fallback
      online = {
        items: [],
        fallback: fallbackOf({ triggered: true, status: 'failed', error: 'fail_cache_5min', reasons: prev?.reasons ?? [] }),
      }
    } else {
      online = await supplementOnline(
        {
          ownerId: opts.ownerId,
          question: {
            question_id: questionId,
            stem_plain: stemPlain,
            knowledge_points,
            topic: question.topic,
            difficulty: question.difficulty,
          },
          bankItems: bank.items,
          highConfCount: bank.high_conf_count,
          totalCandidates: bank.total_candidates,
          limit,
          top1Score: bank.top1_score,
        },
        trace,
      )
    }
  }

  const items = mergeItems(bank.items, online.items, limit, bank.high_conf_count)
  const fallback = online.fallback
  const result: SimilarResult = {
    task_id: opts.gradeTaskId,
    knowledge_points,
    topic: question.topic,
    thresholds: { high, min_results: env.similar.minResults, margin },
    bank: { matched_high: bank.high_conf_count, total_candidates: bank.total_candidates, ms: bankMs },
    items,
    fallback,
    meta: { cached: false, ms: Date.now() - started, model_trace: trace },
    notice: buildNotice(bank.high_conf_count, fallback),
  }

  const now = Date.now()
  const rec: SimilarRecommendationRec = {
    grade_task_id: opts.gradeTaskId,
    owner_id: opts.ownerId,
    question_id: questionId,
    knowledge_points,
    topic: question.topic,
    bank_result: {
      result,
      online_failed_until: fallback.status === 'failed' ? new Date(now + ONLINE_FAIL_MS).toISOString() : null,
    } satisfies StoredResult,
    online_result: { items: online.items, fallback },
    fallback,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + env.similar.cacheTtlSec * 1000).toISOString(),
    online_failed_until: fallback.status === 'failed' ? new Date(now + ONLINE_FAIL_MS).toISOString() : null,
  }
  try {
    repo.upsertSimilarRec(rec)
    void repo.settle?.()
  } catch {
    /* 缓存写失败不影响本次返回 */
  }
  return result
}

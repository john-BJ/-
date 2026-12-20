import crypto from 'node:crypto'
import { effectiveMode, env } from '../../env'
import { call, type CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import type { SimilarFallback, SimilarItem } from '../../types'
import { plainStem, stemKey, trigramJaccard } from './retrieve'
import { searchWebLite } from './websearch-lite'

/**
 * T4：题库高置信不足时的联网补充相似题。
 *
 * 触发（任一成立，前提 env.similar.online.enabled）：
 *   C1 high_conf_count < minResults(3)
 *   C2 bank_items < limit 且 total_candidates < limit
 *   C3 top1_score < highScore(0.62)
 * 不触发：high_conf_count ≥ 3；开关关；配额超限。
 *
 * 流程：buildOnlineQuery → searchWebLite 取证 → call('similar_online') 抽取
 *      → finalizeOnlineCandidates（严格后处理：URL 必须在检索结果集内、去重、黑名单、置信度封顶 medium）。
 * 失败一律返回空 + fallback.status，不抛出到路由层。
 */

export const ONLINE_PROVIDER_LABEL = 'deepseek-v4.1-flash'
export const ONLINE_CONFIDENCE_CAP: 'medium' = 'medium'
export const ONLINE_SCORE_WEIGHTS = { relevance: 0.45, tag: 0.35, source: 0.2 } as const
export const SOURCE_QUALITY = 0.6

export interface OnlineQuestion {
  question_id: string | null
  stem_plain: string
  knowledge_points: string[]
  topic: string | null
  difficulty: 1 | 2 | 3 | null
}

export interface TriggerContext {
  highConfCount: number
  bankItemCount: number
  totalCandidates: number
  limit: number
  top1Score: number
}

/** 触发条件判定：返回命中的 reason 文案列表；空数组 = 不触发 */
export function triggerReasons(ctx: TriggerContext): string[] {
  const minResults = env.similar.minResults
  const high = env.similar.highScore
  const reasons: string[] = []
  if (ctx.highConfCount < minResults) reasons.push(`high_conf_count=${ctx.highConfCount}<${minResults}`)
  if (ctx.bankItemCount < ctx.limit && ctx.totalCandidates < ctx.limit) {
    reasons.push(`bank_items=${ctx.bankItemCount}<${ctx.limit}&total_candidates=${ctx.totalCandidates}<${ctx.limit}`)
  }
  if (ctx.top1Score < high) reasons.push(`top1_score=${Number(ctx.top1Score.toFixed(2))}<${high}`)
  return reasons
}

/** 检索串清洗：去 LaTeX 命令与公式符号，只留中英文、数字与度数符号（搜索引擎对公式串召回极差） */
function cleanStemForQuery(raw: string): string {
  return plainStem(raw)
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}^_$=]/g, ' ')
    .replace(/[^0-9A-Za-z\u4e00-\u9fa5°]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function quotedTags(q: Pick<OnlineQuestion, 'knowledge_points'>, max = 2): string {
  const kps = (q.knowledge_points ?? [])
    .map((k) => String(k ?? '').trim())
    .filter(Boolean)
    .slice(0, max)
    .map((k) => `"${k}"`)
  return kps.length ? `(${kps.join(' OR ')})` : ''
}

/**
 * 检索串：知识点短语在前（搜索引擎对靠前的词权重更高）+ 清洗后的题面片段 + 固定尾巴；
 * ≤100 字，不含步骤/账号/图片。超长时只裁题面片段，尾巴一定保留。
 */
export function buildOnlineQuery(q: Pick<OnlineQuestion, 'stem_plain' | 'knowledge_points'>): string {
  const mid = quotedTags(q)
  const head = [mid, '高中数学'].filter(Boolean).join(' ')
  const tail = '相似题 练习题'
  const room = 100 - head.length - tail.length - 2
  const stem = room > 0 ? cleanStemForQuery(q.stem_plain).slice(0, Math.min(28, room)).trim() : ''
  return [head, stem, tail].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
}

/** 二次检索串（题面召回差时用）：只按知识点找题页，≤60 字 */
export function buildTagOnlyQuery(q: Pick<OnlineQuestion, 'knowledge_points'>): string {
  const mid = quotedTags(q, 3)
  const full = [mid, '高中数学 试题 答案 解析'].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  return full.length > 60 ? full.slice(0, 60).trim() : full
}

export function clamp01(n: unknown, fallback = 0): number {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.max(0, Math.min(1, v))
}

/** 联网项置信分：0.45*relevance + 0.35*tag_match + 0.20*0.6 */
export function scoreOnlineCandidate(relevance: number, tagMatch: number): number {
  const rel = clamp01(relevance)
  const tm = clamp01(tagMatch)
  return Math.round((ONLINE_SCORE_WEIGHTS.relevance * rel + ONLINE_SCORE_WEIGHTS.tag * tm + ONLINE_SCORE_WEIGHTS.source * SOURCE_QUALITY) * 100) / 100
}

/** 联网项置信标签封顶 medium：score ≥ 0.60 → medium，否则 low；永远不为 high */
export function confidenceForOnlineScore(score: number): 'medium' | 'low' {
  return score >= 0.6 ? ONLINE_CONFIDENCE_CAP : 'low'
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

const BLACKLIST_HOSTS = /(^|\.)(bing\.com|baidu\.com|google\.com|so\.com|sogou\.com|duckduckgo\.com)$/i

/** 黑名单：搜索引擎结果页、登录页、非 http(s) */
export function isBlacklisted(url: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return true
  }
  if (!/^https?:$/.test(u.protocol)) return true
  const host = u.hostname.toLowerCase()
  const path = (u.pathname || '').toLowerCase()
  if ((host === 'www.bing.com' || host === 'cn.bing.com' || host === 'bing.com') && path.startsWith('/search')) return true
  if (BLACKLIST_HOSTS.test(host) && (path.startsWith('/s') || path.startsWith('/search') || path.startsWith('/web'))) return true
  if (/(^|\/)(login|signin|passport)(\/|$)/.test(path)) return true
  return false
}

export interface OnlineModelItem {
  url?: string
  title?: string
  stem_summary?: string
  knowledge_points?: string[]
  relevance?: number
  reason?: string
}

export interface FinalizeInput {
  question: OnlineQuestion
  searchResults: { title: string; url: string; snippet: string }[]
  modelItems: OnlineModelItem[]
  bankItems: SimilarItem[]
  maxExtra?: number
}

export interface FinalizeOutcome {
  items: SimilarItem[]
  dropped: { fabricated_url: number; duplicate: number; blacklist: number }
}

/** 后处理：不信模型——URL 必须在检索结果集、去重、黑名单过滤、置信度封顶、字段齐全 */
export function finalizeOnlineCandidates(input: FinalizeInput, nowIso = new Date().toISOString()): FinalizeOutcome {
  const maxExtra = Math.max(0, Math.min(10, input.maxExtra ?? env.similar.online.maxExtra))
  const searchByUrl = new Map(input.searchResults.map((r) => [String(r.url), r]))
  const urlSet = new Set(searchByUrl.keys())
  const dropped = { fabricated_url: 0, duplicate: 0, blacklist: 0 }
  const qTags = Array.from(new Set((input.question.knowledge_points ?? []).map((t) => String(t ?? '').trim()).filter(Boolean)))
  const qTagSet = new Set(qTags)
  const seenKeys = new Set<string>()
  const seenUrl = new Set<string>()
  const bankStems = input.bankItems.map((b) => b.stem)
  const items: SimilarItem[] = []

  for (const m of Array.isArray(input.modelItems) ? input.modelItems : []) {
    if (items.length >= maxExtra) break
    const url = String(m?.url ?? '').trim()
    if (!url || !urlSet.has(url)) {
      dropped.fabricated_url++
      continue
    }
    if (seenUrl.has(url) || isBlacklisted(url)) {
      if (isBlacklisted(url)) dropped.blacklist++
      else dropped.duplicate++
      continue
    }
    const page = searchByUrl.get(url)!
    const summaryRaw = String(m?.stem_summary ?? '').trim() || String(page.title ?? '').trim()
    const summary = summaryRaw.slice(0, 120)
    const key = stemKey(summary)
    if (!key || seenKeys.has(key)) {
      dropped.duplicate++
      continue
    }
    // 与题库结果 / 已收录项题干过近（trigram Jaccard ≥ 0.9）→ 视为重复
    const tooClose =
      bankStems.some((s) => trigramJaccard(summary, s) >= 0.9) || items.some((it) => trigramJaccard(summary, it.stem) >= 0.9)
    if (tooClose) {
      dropped.duplicate++
      continue
    }
    seenKeys.add(key)
    seenUrl.add(url)

    const modelTags = (Array.isArray(m?.knowledge_points) ? m.knowledge_points : [])
      .map((t) => String(t ?? '').trim())
      .filter((t) => qTagSet.has(t))
    const shared = Array.from(new Set(modelTags))
    const tagMatch = qTags.length ? shared.length / qTags.length : 0
    const relevance = clamp01(m?.relevance, 0)
    const score = scoreOnlineCandidate(relevance, tagMatch)
    const confidence = confidenceForOnlineScore(score)
    const site = hostOf(url)
    const reason = String(m?.reason ?? '').trim().slice(0, 60)
    const tagText = shared.length ? `命中标签「${shared.slice(0, 3).join('、')}」` : '无共享标签'
    const confidence_reason =
      `DeepSeek relevance ${relevance.toFixed(2)}×${ONLINE_SCORE_WEIGHTS.relevance} + 标签命中 ${tagMatch.toFixed(2)}×${ONLINE_SCORE_WEIGHTS.tag}` +
      ` + 来源质量 ${SOURCE_QUALITY.toFixed(2)}×${ONLINE_SCORE_WEIGHTS.source} = ${score.toFixed(2)}；${tagText}；来源 ${site}；联网补充，未经题库互校`

    const basis: string[] = []
    for (const t of shared.slice(0, 4)) basis.push(`shared_tag:${t}`)
    basis.push(`web:${site}`)

    items.push({
      id: `web:${crypto.createHash('sha1').update(url).digest('hex').slice(0, 10)}`,
      origin: 'online',
      stem: summary,
      knowledge_points: shared,
      shared_tags: shared,
      topic: input.question.topic,
      difficulty: null,
      score,
      confidence,
      confidence_reason,
      match_basis: basis,
      recommend_reason: `检索到${site}上的相近题${reason ? `：${reason}` : '（题面与本题相近）'}`,
      source: {
        type: 'web',
        site,
        title: String(page.title || m?.title || '').trim().slice(0, 120) || null,
        url,
        fetched_at: nowIso,
        snippet: String(page.snippet ?? '').slice(0, 240),
      },
      verified: false,
    })
  }
  return { items, dropped }
}

export interface OnlineSupplementInput {
  ownerId: string
  question: OnlineQuestion
  bankItems: SimilarItem[]
  highConfCount: number
  totalCandidates: number
  limit: number
  top1Score: number
}

export interface OnlineSupplementOutcome {
  fallback: SimilarFallback
  items: SimilarItem[]
}

/** 内存配额：owner_id → 最近 1 小时触发时间戳（进程内，够用；多实例部署可换持久化） */
const quotaHits = new Map<string, number[]>()
export function __resetOnlineQuota(): void {
  quotaHits.clear()
}

function consumeQuota(ownerId: string, limitPerHour: number): boolean {
  const now = Date.now()
  const list = (quotaHits.get(ownerId) ?? []).filter((t) => now - t < 3600_000)
  if (list.length >= limitPerHour) {
    quotaHits.set(ownerId, list)
    return false
  }
  list.push(now)
  quotaHits.set(ownerId, list)
  return true
}

const ONLINE_PROMPT =
  '你是高中数学相似题筛选器。输入是一道错题的题面、知识标签，以及若干网页检索结果（search_results）。' +
  '只从 search_results 中挑出与本题「知识点相同、题型相同或条件相近」的题目，最多 3 条，没有合适的就输出空数组。' +
  '硬规则：每条必须给 url，且 url 必须逐字等于 search_results 中某条的 url，禁止编造或改写 URL；' +
  '不得编造题面条件、答案或解析，stem_summary 只能归纳检索结果里出现的信息；' +
  'knowledge_points 只能从本题给出的知识标签中选择；relevance 为 0–1 的相关度；reason ≤60 字说明为什么相似。' +
  '输出 JSON：{"items":[{"url":"","title":"","stem_summary":"","knowledge_points":[""],"relevance":0.0,"reason":""}]}'

function baseFallback(partial: Partial<SimilarFallback> = {}): SimilarFallback {
  return {
    triggered: false,
    reasons: [],
    status: 'skipped',
    provider: null,
    model: null,
    retrieval: null,
    elapsed_ms: 0,
    added: 0,
    dropped: { fabricated_url: 0, duplicate: 0, blacklist: 0 },
    error: null,
    ...partial,
  }
}

export async function supplementOnline(input: OnlineSupplementInput, trace: CallTrace[] = []): Promise<OnlineSupplementOutcome> {
  const started = Date.now()
  const online = env.similar.online
  const modelName = online.model || env.siliconflow.modelDeepseek
  if (!online.enabled) {
    return { fallback: baseFallback({ status: 'disabled', error: 'online_disabled' }), items: [] }
  }
  const reasons = triggerReasons({
    highConfCount: input.highConfCount,
    bankItemCount: input.bankItems.length,
    totalCandidates: input.totalCandidates,
    limit: input.limit,
    top1Score: input.top1Score,
  })
  if (!reasons.length) {
    return { fallback: baseFallback({ status: 'skipped' }), items: [] }
  }
  // mock 模式不发起任何外网请求、不调模型：条件命中也不联网，显式标注 mock_mode
  if (effectiveMode !== 'live') {
    return {
      fallback: baseFallback({
        triggered: true,
        reasons,
        status: 'disabled',
        provider: ONLINE_PROVIDER_LABEL,
        model: modelName,
        error: 'mock_mode',
      }),
      items: [],
    }
  }
  if (!consumeQuota(input.ownerId, online.quotaPerHour)) {
    return {
      fallback: baseFallback({
        triggered: true,
        reasons,
        status: 'quota_exceeded',
        provider: ONLINE_PROVIDER_LABEL,
        model: modelName,
        elapsed_ms: Date.now() - started,
        error: 'quota_exceeded',
      }),
      items: [],
    }
  }

  const query = buildOnlineQuery(input.question)
  const first = await searchWebLite(query, trace)
  // 首轮召回不足（长题面常被搜索引擎当噪音）时，按纯知识点再查一次并按 URL 去重合并
  let search = first
  if (first.enabled && first.results.length < 4) {
    const second = await searchWebLite(buildTagOnlyQuery(input.question), trace)
    if (second.enabled && second.results.length) {
      const seen = new Set(first.results.map((r) => r.url))
      const merged = [...first.results, ...second.results.filter((r) => !seen.has(r.url) && (seen.add(r.url), true))]
      search = { ...first, results: merged.slice(0, 8) }
    }
  }
  if (!search.enabled || !search.results.length) {
    const status: SimilarFallback['status'] = search.error === 'websearch_off' || search.error === 'no_results' ? 'disabled' : search.error === 'empty_query' ? 'disabled' : 'empty'
    return {
      fallback: baseFallback({
        triggered: true,
        reasons,
        status: search.error === 'no_results' ? 'empty' : status,
        provider: ONLINE_PROVIDER_LABEL,
        model: modelName,
        retrieval: search.provider,
        elapsed_ms: Date.now() - started,
        error: search.error ?? 'no_search_results',
      }),
      items: [],
    }
  }

  let modelItems: OnlineModelItem[] = []
  try {
    const payload = JSON.stringify({
      question: {
        stem: plainStem(input.question.stem_plain).slice(0, 200),
        knowledge_points: input.question.knowledge_points.slice(0, 5),
        topic: input.question.topic,
        difficulty: input.question.difficulty,
      },
      search_results: search.results.slice(0, 8).map((r, i) => ({
        i,
        title: r.title.slice(0, 80),
        url: r.url,
        snippet: r.snippet.slice(0, 160),
      })),
    })
    const raw = await call<{ items?: OnlineModelItem[] }>('similar_online', { prompt: ONLINE_PROMPT, payload }, trace)
    modelItems = Array.isArray(raw?.items) ? raw.items : []
  } catch (e) {
    logger.warn({ err: (e as Error).message }, '联网补充相似题模型调用失败，按 failed 降级')
    return {
      fallback: baseFallback({
        triggered: true,
        reasons,
        status: 'failed',
        provider: ONLINE_PROVIDER_LABEL,
        model: modelName,
        retrieval: search.provider,
        elapsed_ms: Date.now() - started,
        error: ((e as { code?: string })?.code ?? 'model_failed').toString().slice(0, 60),
      }),
      items: [],
    }
  }

  const fin = finalizeOnlineCandidates({
    question: input.question,
    searchResults: search.results,
    modelItems,
    bankItems: input.bankItems,
    maxExtra: online.maxExtra,
  })
  return {
    fallback: baseFallback({
      triggered: true,
      reasons,
      status: fin.items.length ? 'ok' : 'empty',
      provider: ONLINE_PROVIDER_LABEL,
      model: modelName,
      retrieval: search.provider,
      elapsed_ms: Date.now() - started,
      added: fin.items.length,
      dropped: fin.dropped,
      error: fin.items.length ? null : 'no_qualified_items',
    }),
    items: fin.items,
  }
}

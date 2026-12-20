import crypto from 'node:crypto'
import { effectiveMode, env } from '../../env'
import { call, type CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import type {
  SimilarAnswer,
  SimilarAnswerAlternative,
  SimilarDroppedCounts,
  SimilarFallback,
  SimilarItem,
} from '../../types'
import { siteOfUrl, sitesByPriority, sortHitsByAuthority } from '../official/sites'
import { plainStem, stemKey, trigramJaccard } from './retrieve'
import { extractPageText, fetchRawHtml, searchWebLite } from './websearch-lite'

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
 * 方案 B：取白名单前 K 个站点主域名，拼 site: 表达式：(site:zxxk.com OR site:jyeoo.com OR site:zujuan.com)
 * 注意：不复用 official/sites.ts 的 siteFilter()（那是全部 11 站，超出检索串长度预算）。
 */
export function siteExpr(): string {
  const k = Math.max(1, Math.min(10, env.similar.online.siteLimit))
  const sites = sitesByPriority().slice(0, k)
  const expr = sites.map((s) => `site:${s.hosts[0]}`).join(' OR ')
  return sites.length > 1 ? `(${expr})` : expr
}

/**
 * 检索串：知识点短语在前（搜索引擎对靠前的词权重更高）+ 清洗后的题面片段 + site: 白名单限定 + 固定尾巴；
 * 题面片段仍 ≤28 字（不变）；site 表达式不计入题面长度，总长上限放宽到 160 字。
 */
export function buildOnlineQuery(q: Pick<OnlineQuestion, 'stem_plain' | 'knowledge_points'>): string {
  const mid = quotedTags(q)
  const head = [mid, '高中数学'].filter(Boolean).join(' ')
  const tail = '相似题 练习题'
  const site = siteExpr()
  const room = Math.min(28, Math.max(0, 160 - head.length - site.length - tail.length - 3))
  const stem = room > 0 ? cleanStemForQuery(q.stem_plain).slice(0, room).trim() : ''
  return [head, stem, site, tail].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
}

/** 二次检索串（题面召回差时用）：只按知识点 + site: 白名单找题页，总长 ≤120 字（site 表达式保留） */
export function buildTagOnlyQuery(q: Pick<OnlineQuestion, 'knowledge_points'>): string {
  const mid = quotedTags(q, 3)
  const site = siteExpr()
  const base = [mid, '高中数学 试题 答案 解析'].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  const budget = Math.max(0, 120 - site.length - 1)
  const trimmed = base.length > budget ? base.slice(0, budget).trim() : base
  return [trimmed, site].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
}

export interface SearchRow {
  title: string
  url: string
  snippet: string
}

/**
 * 方案 B 白名单过滤：非 AUTHORITATIVE_SITES 的检索结果一律丢弃并计数；
 * 白名单站按站点优先级置顶，保留 ≤8 条。宁可空，不冒充权威。
 */
export function whitelistFilter(rows: SearchRow[]): { kept: SearchRow[]; offWhitelist: number } {
  const kept: SearchRow[] = []
  let offWhitelist = 0
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || !siteOfUrl(String(r.url ?? ''))) {
      offWhitelist++
      continue
    }
    kept.push(r)
  }
  return { kept: sortHitsByAuthority(kept).slice(0, 8), offWhitelist }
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
  dropped: SimilarDroppedCounts
}

/** 后处理：不信模型——URL 必须在检索结果集、去重、黑名单过滤、置信度封顶、字段齐全 */
export function finalizeOnlineCandidates(input: FinalizeInput, nowIso = new Date().toISOString()): FinalizeOutcome {
  const maxExtra = Math.max(0, Math.min(10, input.maxExtra ?? env.similar.online.maxExtra))
  const searchByUrl = new Map(input.searchResults.map((r) => [String(r.url), r]))
  const urlSet = new Set(searchByUrl.keys())
  const dropped: SimilarDroppedCounts = { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: 0, no_answer: 0 }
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

/* ------------------------- 方案 B：答案抽取与逐字核验 ------------------------- */

const ANSWER_PROMPT =
  '你是高中数学答案核验助手。输入是一道题的题面（stem）与一个权威题库页面的纯文本（page_text）。' +
  '任务：只从 page_text 中找出这道题的标准答案与关键解析，禁止凭记忆或常识补写答案。' +
  '输出 JSON：{"answer":"标准答案原文","quote":"page_text 中包含该答案的逐字连续原文片段（≤200 字）"}。' +
  '硬规则：quote 必须逐字复制 page_text 中的连续片段，不得改写、缩写、拼接或翻译；找不到答案时输出 {"answer":"","quote":""}。'

/** 逐字核验用归一化：仅去空白 + 小写（不改变字词顺序） */
function squash(s: unknown): string {
  return String(s ?? '').replace(/\s+/g, '').toLowerCase()
}

/** 逐字核验：quote 必须是 pageText 的连续子串，且 answer 出现在 quote + pageText 中 */
export function verifyVerbatim(answer: string, quote: string, pageText: string): boolean {
  const q = squash(quote)
  const a = squash(answer)
  const page = squash(pageText)
  if (!q || !a) return false
  if (!page.includes(q)) return false
  return (q + page).includes(a)
}

interface PageCacheEntry {
  at: number
  ok: boolean
  status: number
  html: string
  reason?: 'blocked' | 'timeout' | 'error' | 'empty'
}

const PAGE_CACHE_TTL_MS = 3600_000
const pageCache = new Map<string, PageCacheEntry>()
/** 测试/运维：清空抓页缓存 */
export function __resetAnswerPageCache(): void {
  pageCache.clear()
}

async function getPageCached(
  url: string,
  fetchPage: (url: string) => Promise<{ ok: boolean; status: number; html: string; reason?: 'blocked' | 'timeout' | 'error' | 'empty' }>,
): Promise<PageCacheEntry> {
  const now = Date.now()
  const hit = pageCache.get(url)
  if (hit && now - hit.at < PAGE_CACHE_TTL_MS) return hit
  let page: { ok: boolean; status: number; html: string; reason?: 'blocked' | 'timeout' | 'error' | 'empty' }
  try {
    page = await fetchPage(url)
  } catch {
    page = { ok: false, status: 0, html: '', reason: 'error' }
  }
  const entry: PageCacheEntry = { at: now, ...page }
  pageCache.set(url, entry)
  return entry
}

export interface AnswerExtractDeps {
  /** 测试注入：抓页实现（默认复用 fetchRawHtml） */
  fetchPage?: (url: string) => Promise<{ ok: boolean; status: number; html: string; reason?: 'blocked' | 'timeout' | 'error' | 'empty' }>
  /** 测试注入：答案抽取模型调用（默认 similar_online 角色 + ANSWER_PROMPT） */
  callModel?: (input: { question_stem: string; page_text: string; url: string }) => Promise<{ answer?: string; quote?: string }>
  now?: () => string
  /** 测试注入：覆盖 env.similar.online.requireAnswer */
  requireAnswer?: boolean
}

export interface AnswerExtractOutcome {
  items: SimilarItem[]
  droppedNoAnswer: number
}

/** 同题页面答案未取到时的降级：保留项但置信度强制 low，并记录原因。规则：绝不伪造答案 */
function degradeItem(item: SimilarItem, note: string): SimilarItem {
  const reason = item.confidence_reason.includes(note) ? item.confidence_reason : `${item.confidence_reason}；${note}`
  return { ...item, confidence: 'low', confidence_reason: reason }
}

/**
 * 对 finalize 后的联网项并行抓页抽答案，并行度 3。
 * 规则（方案 B）：
 *  - 页面判定：文本 <800 字或前 1500 字命中登录/验证特征 → page_locked；
 *  - 模型只抽 answer + quote；quote 必须在页面原文中逐字连续出现，answer 必须出现在 quote+原文中；
 *  - 未通过核验：requireAnswer=1 丢弃并计 no_answer；=0 保留但 verbatim_verified=false 且 confidence=low；
 *  - 抓页失败/超时/被拒：按不可取答案处理，不阻塞其余项。
 */
export async function extractAnswers(
  items: SimilarItem[],
  trace: CallTrace[] = [],
  deps: AnswerExtractDeps = {},
): Promise<AnswerExtractOutcome> {
  const started = Date.now()
  const requireAnswer = deps.requireAnswer ?? env.similar.online.requireAnswer
  const nowIso = deps.now ?? (() => new Date().toISOString())
  const fetchPage = deps.fetchPage ?? ((url: string) => fetchRawHtml(url))
  const callModel =
    deps.callModel ??
    (async (inp: { question_stem: string; page_text: string; url: string }) => {
      const payload = JSON.stringify({
        stem: inp.question_stem.slice(0, 300),
        url: inp.url,
        page_text: inp.page_text,
      })
      const raw = await call<{ answer?: string; quote?: string }>('similar_online', { prompt: ANSWER_PROMPT, payload }, trace)
      return raw ?? {}
    })

  const out: SimilarItem[] = []
  let droppedNoAnswer = 0
  let verifiedCount = 0
  let lockedCount = 0
  let failedCount = 0
  const src = Array.isArray(items) ? items : []
  const LOCKED_RE = /登录|验证|安全检测|captcha|请先登录/i

  async function processOne(item: SimilarItem): Promise<SimilarItem | null> {
    const url = String(item.source.url ?? '').trim()
    if (!url) {
      if (requireAnswer) {
        droppedNoAnswer++
        failedCount++
        return null
      }
      failedCount++
      return degradeItem(item, '答案未能核验（no_url）')
    }
    const page = await getPageCached(url, fetchPage)
    if (!page.ok) {
      const reason = page.reason ?? 'error'
      if (requireAnswer) {
        droppedNoAnswer++
        failedCount++
        return null
      }
      failedCount++
      return degradeItem(item, `答案未能核验（${reason}）`)
    }
    const text = extractPageText(page.html)
    const locked = text.length < 800 || LOCKED_RE.test(text.slice(0, 1500))
    if (locked) {
      lockedCount++
      if (requireAnswer) {
        droppedNoAnswer++
        return null
      }
      return degradeItem({ ...item, answer: null }, '答案未能核验（page_locked）')
    }
    let modelOut: { answer?: string; quote?: string } = {}
    try {
      modelOut = await callModel({ question_stem: item.stem, page_text: text.slice(0, 12000), url })
    } catch (e) {
      logger.warn({ err: (e as Error).message, url }, '相似题答案抽取模型调用失败，按未核验处理')
      if (requireAnswer) {
        droppedNoAnswer++
        failedCount++
        return null
      }
      failedCount++
      return degradeItem(item, '答案未能核验（model_failed）')
    }
    const answer = String(modelOut?.answer ?? '').trim()
    const quote = String(modelOut?.quote ?? '').trim()
    const verified = verifyVerbatim(answer, quote, text)
    const similarAnswer: SimilarAnswer = {
      text: answer.slice(0, 500),
      source_url: url,
      site: item.source.site ?? hostOf(url),
      extracted_at: nowIso(),
      verbatim_verified: verified,
      quote: quote.slice(0, 200),
    }
    if (!verified) {
      if (requireAnswer) {
        droppedNoAnswer++
        failedCount++
        return null
      }
      failedCount++
      return degradeItem({ ...item, answer: similarAnswer }, '答案未能逐字核验')
    }
    verifiedCount++
    return { ...item, answer: similarAnswer }
  }

  // 并行度 3，结果保持原顺序；单项失败独立捕获不阻塞其他项
  const CHUNK = 3
  for (let i = 0; i < src.length; i += CHUNK) {
    const gap = src.slice(i, i + CHUNK)
    const settled = await Promise.all(
      gap.map(async (it) => {
        try {
          return await processOne(it)
        } catch (e) {
          logger.warn({ err: (e as Error).message }, '相似题答案抽取单项异常，按未核验处理')
          if (requireAnswer) {
            droppedNoAnswer++
            return null
          }
          return degradeItem(it, '答案未能核验（error）')
        }
      }),
    )
    for (const it of settled) if (it) out.push(it)
  }

  trace.push({
    role: 'similar_extract_answer',
    model: `verified:${verifiedCount},locked:${lockedCount},failed:${failedCount},dropped_no_answer:${droppedNoAnswer}`,
    ms: Date.now() - started,
  })
  return { items: out, droppedNoAnswer }
}

/* ------------------------- 方案 B：同题多来源答案冲突取舍 ------------------------- */

/**
 * 同题多来源答案取舍（固定规则，不许折衷）：
 *  1) 站点优先级最高者胜：按 AUTHORITATIVE_SITES 优先级（学科网 > 菁优 > 组卷 > 21cnjy > …），
 *     这些站是有审校流程的题库平台，可靠性高于转载站；
 *  2) 逐字可核验优先于模型归纳：verbatim_verified=true 永远胜过未核验；都未核验按优先级取，且整项 confidence 封顶 low；
 *  3) 都不达标则全弃（由调用方按 requireAnswer 处理），绝不保留「看起来合理」的答案；
 *  4) 禁止折衷：不做投票、平均、拼接或让模型「择优改写」；落选答案只写入 answer_conflict 供人工复核。
 */
export function resolveAnswerConflicts(items: SimilarItem[]): { items: SimilarItem[]; conflicts: number } {
  const src = Array.isArray(items) ? items : []
  const n = src.length
  if (n <= 1) return { items: src.slice(), conflicts: 0 }
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])))
  // 同题判定：题干 trigram Jaccard ≥ 0.9（传递闭包并查集）
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const ri = find(i)
      const rj = find(j)
      if (ri !== rj && trigramJaccard(src[i].stem, src[j].stem) >= 0.9) parent[ri] = rj
    }
  }
  const groups = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const r = find(i)
    const g = groups.get(r)
    if (g) g.push(i)
    else groups.set(r, [i])
  }

  const priorityOf = (it: SimilarItem): number => {
    const hit = it.source.url ? siteOfUrl(it.source.url) : null
    return hit ? hit.priority : Number.MAX_SAFE_INTEGER
  }
  const verifiedRank = (it: SimilarItem): number => (it.answer?.verbatim_verified ? 0 : 1)

  const placed = new Map<number, SimilarItem>()
  const winners: number[] = []
  let conflicts = 0

  for (const idxs of groups.values()) {
    if (idxs.length === 1) {
      placed.set(idxs[0], src[idxs[0]])
      winners.push(idxs[0])
      continue
    }
    const sorted = idxs.slice().sort((a, b) => {
      const va = verifiedRank(src[a])
      const vb = verifiedRank(src[b])
      if (va !== vb) return va - vb
      const pa = priorityOf(src[a])
      const pb = priorityOf(src[b])
      if (pa !== pb) return pa - pb
      return a - b
    })
    const wIdx = sorted[0]
    const winner = { ...src[wIdx] }
    const alts: SimilarAnswerAlternative[] = []
    for (const oIdx of sorted.slice(1)) {
      const other = src[oIdx]
      if (!other.answer) continue
      const same = squash(other.answer.text) === squash(winner.answer?.text ?? '')
      if (!same && winner.answer) {
        alts.push({
          answer: other.answer.text,
          source_url: other.answer.source_url,
          site: other.answer.site,
        })
      }
    }
    if (alts.length) {
      winner.answer_conflict = alts
      // 冲突存在时：若胜者答案未做逐字核验，confidence 封顶 low
      if (winner.confidence !== 'low' && winner.answer && !winner.answer.verbatim_verified) winner.confidence = 'low'
      const kept = winner.answer?.site ?? winner.source.site ?? hostOf(String(winner.source.url ?? ''))
      const lost = alts.map((a) => a.site).join('、')
      winner.confidence_reason = `${winner.confidence_reason}；答案冲突已按站点优先级取舍（保留 ${kept}，落选 ${lost}）`
      conflicts++
    }
    placed.set(wIdx, winner)
    winners.push(wIdx)
  }

  const out: SimilarItem[] = []
  for (const idx of winners.sort((a, b) => a - b)) {
    const it = placed.get(idx)
    if (it) out.push(it)
  }
  return { items: out, conflicts }
}

export interface FinalizeOnlineOutcomeInput {
  finItems: SimilarItem[]
  finDropped: { fabricated_url: number; duplicate: number; blacklist: number }
  offWhitelist: number
  extracted: AnswerExtractOutcome
}

export interface FinalizeOnlineOutcome {
  items: SimilarItem[]
  added: number
  dropped: SimilarDroppedCounts
  status: 'ok' | 'empty'
  error: string | null
}

/** 方案 B 收尾：答案冲突取舍 + 汇总 dropped + 决定空结果的错误码 */
export function finalizeOnlineOutcome(input: FinalizeOnlineOutcomeInput): FinalizeOnlineOutcome {
  const resolved = resolveAnswerConflicts(input.extracted.items)
  const dropped: SimilarDroppedCounts = {
    fabricated_url: input.finDropped.fabricated_url,
    duplicate: input.finDropped.duplicate,
    blacklist: input.finDropped.blacklist,
    off_whitelist: input.offWhitelist,
    no_answer: input.extracted.droppedNoAnswer,
  }
  const items = resolved.items
  if (items.length) return { items, added: items.length, dropped, status: 'ok', error: null }
  const hadCandidates = input.finItems.length > 0
  return {
    items: [],
    added: 0,
    dropped,
    status: 'empty',
    error: hadCandidates && input.extracted.droppedNoAnswer > 0 ? 'no_verifiable_answer' : 'no_qualified_items',
  }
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
  'knowledge_points 只能从本题给出的知识标签中选择；relevance 为 0–1 的相关度；reason ≤60 字说明为什么相似；' +
  'answer 仅当 snippet 中直接出现答案文本时填写，否则保持 null；禁止凭记忆补答案（模型填的 answer 仅供参考，权威答案以抓页逐字核验为准）。' +
  '输出 JSON：{"items":[{"url":"","title":"","stem_summary":"","answer":null,"knowledge_points":[""],"relevance":0.0,"reason":""}]}'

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
    dropped: { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: 0, no_answer: 0 },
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
  // 方案 B：非白名单站点结果一律丢弃（宁可空，不冒充权威）；白名单按站点优先级置顶
  let offWhitelist = 0
  let rawResultCount = 0
  let rows: SearchRow[] = []
  if (first.results.length) {
    rawResultCount += first.results.length
    const w = whitelistFilter(first.results)
    offWhitelist += w.offWhitelist
    rows = w.kept
  }
  // 首轮白名单内召回不足（<4）时，按纯知识点 + site: 再查一次并按 URL 去重合并
  if (first.enabled && rows.length < 4) {
    const second = await searchWebLite(buildTagOnlyQuery(input.question), trace)
    if (second.enabled && second.results.length) {
      rawResultCount += second.results.length
      const w2 = whitelistFilter(second.results)
      offWhitelist += w2.offWhitelist
      const seen = new Set(rows.map((r) => r.url))
      const merged = [...rows, ...w2.kept.filter((r) => !seen.has(r.url) && (seen.add(r.url), true))]
      rows = sortHitsByAuthority(merged).slice(0, 8)
    }
  }
  if (!rows.length) {
    // 白名单站全被过滤光：明确报 no_whitelist_results，不回退通用站点
    if (rawResultCount > 0) {
      return {
        fallback: baseFallback({
          triggered: true,
          reasons,
          status: 'empty',
          provider: ONLINE_PROVIDER_LABEL,
          model: modelName,
          retrieval: first.provider,
          elapsed_ms: Date.now() - started,
          dropped: { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: offWhitelist, no_answer: 0 },
          error: 'no_whitelist_results',
        }),
        items: [],
      }
    }
    const status: SimilarFallback['status'] = first.error === 'websearch_off' || first.error === 'no_results' ? 'disabled' : first.error === 'empty_query' ? 'disabled' : 'empty'
    return {
      fallback: baseFallback({
        triggered: true,
        reasons,
        status: first.error === 'no_results' ? 'empty' : status,
        provider: ONLINE_PROVIDER_LABEL,
        model: modelName,
        retrieval: first.provider,
        elapsed_ms: Date.now() - started,
        dropped: { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: offWhitelist, no_answer: 0 },
        error: first.error ?? 'no_search_results',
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
      search_results: rows.slice(0, 8).map((r, i) => ({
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
        retrieval: first.provider,
        elapsed_ms: Date.now() - started,
        dropped: { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: offWhitelist, no_answer: 0 },
        error: ((e as { code?: string })?.code ?? 'model_failed').toString().slice(0, 60),
      }),
      items: [],
    }
  }

  const fin = finalizeOnlineCandidates({
    question: input.question,
    searchResults: rows,
    modelItems,
    bankItems: input.bankItems,
    maxExtra: online.maxExtra,
  })
  // 方案 B：抓页抽取标准答案 + 逐字核验 + 同题多源冲突取舍
  const extracted = await extractAnswers(fin.items, trace)
  const outcome = finalizeOnlineOutcome({
    finItems: fin.items,
    finDropped: fin.dropped,
    offWhitelist,
    extracted,
  })
  return {
    fallback: baseFallback({
      triggered: true,
      reasons,
      status: outcome.status,
      provider: ONLINE_PROVIDER_LABEL,
      model: modelName,
      retrieval: first.provider,
      elapsed_ms: Date.now() - started,
      added: outcome.added,
      dropped: outcome.dropped,
      error: outcome.error,
    }),
    items: outcome.items,
  }
}

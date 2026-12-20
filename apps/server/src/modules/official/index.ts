import crypto from 'node:crypto'
import { effectiveMode, env } from '../../env'
import type { CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import type { OfficialSolutionHit } from '../../types'
import { fetchHtml, type FetchOutcome } from './http'
import { searchForSite, type SiteSearchOutcome } from './search'
import { extractOfficialSolution, type ExtractOutcome } from './extract'
import { sitesByPriority, type AuthSite } from './sites'

/**
 * 官方解答检索总入口（功能一：权威题库按优先级检索）。
 *
 * 流程：题干关键词 → 按优先级逐站检索（site: 限定）→ 该站候选页抓取 → AI 判定同一道题并抽答案；
 * 首个命中立即返回，不再检索/抓取后续站点；任何一步失败都写进 attempts，
 * 并在 notice 里讲清「查了哪些站、为什么没拿到、哪些站未查」。
 * 缓存按归一化题面做键，识别期预取与批改期定位共用同一份结果，不重复外网请求。
 */

interface CacheRow {
  at: number
  hit: OfficialSolutionHit
}
const cache = new Map<string, CacheRow>()

export function officialCacheKey(stem: string): string {
  const norm = String(stem ?? '')
    .replace(/\s+/g, '')
    .replace(/[\p{P}\p{S}]/gu, '')
    .slice(0, 400)
  return crypto.createHash('sha1').update(norm).digest('hex')
}

export function readOfficialCache(stem: string): OfficialSolutionHit | null {
  const key = officialCacheKey(stem)
  const row = cache.get(key)
  if (!row) return null
  if (Date.now() - row.at > env.official.cacheTtlSec * 1000) {
    cache.delete(key)
    return null
  }
  return row.hit
}

/** 只用于测试/单测清理 */
export function clearOfficialCache(): void {
  cache.clear()
}

function remember(stem: string, hit: OfficialSolutionHit): OfficialSolutionHit {
  cache.set(officialCacheKey(stem), { at: Date.now(), hit })
  if (cache.size > 500) {
    const oldest = Array.from(cache.entries()).sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) cache.delete(oldest[0])
  }
  return hit
}

/** 可注入依赖（单测用）：默认走真实站点/检索/抓页/抽取 */
export interface OfficialDeps {
  sites?: () => AuthSite[]
  searchForSite?: (stem: string, site: AuthSite, trace: CallTrace[]) => Promise<SiteSearchOutcome>
  fetchPage?: (url: string) => Promise<FetchOutcome>
  extract?: (input: { stem: string; url: string; pageText: string; trace: CallTrace[] }) => Promise<ExtractOutcome>
  now?: () => number
  budgetMs?: number
  /** 仅测试：跳过 mock/live 守卫，直接验证优先级与短路逻辑 */
  bypassMode?: boolean
}

export async function lookupOfficialSolution(
  stem: string,
  trace: CallTrace[] = [],
  deps: OfficialDeps = {},
): Promise<OfficialSolutionHit> {
  const checked_at = new Date().toISOString()
  const empty = (notice: string, enabled = true): OfficialSolutionHit => ({
    found: false,
    site: null,
    site_name: null,
    url: null,
    title: null,
    answer: null,
    solution: null,
    derivation: [],
    analysis: null,
    priority: null,
    confidence: 0,
    checked_at,
    attempts: [],
    sites_tried: [],
    notice,
    enabled,
  })

  if (!String(stem ?? '').trim()) return empty('题面为空，未发起官方题源检索', false)
  // 演示模式不联网：mock 全链路只验证骨架，不把「没配密钥」伪装成「查过题库」
  if (effectiveMode !== 'live' && !deps.bypassMode) return empty('演示模式不联网检索，官方解答未查询', false)
  if (!env.official.enabled || env.official.provider === 'none') {
    return empty('官方题源检索未启用（OFFICIAL_SOLUTION=0 或 OFFICIAL_PROVIDER=none），本次没有查权威题库', false)
  }

  const cached = readOfficialCache(stem)
  if (cached) return cached

  const now = deps.now ?? Date.now
  const started = now()
  const budgetMs = Math.max(0, deps.budgetMs ?? env.official.totalBudgetMs)
  const sites = (deps.sites ?? sitesByPriority)().slice().sort((a, b) => a.priority - b.priority)
  if (!sites.length) return remember(stem, empty('未配置任何权威题源站点'))

  const search = deps.searchForSite ?? ((s, site, tr) => searchForSite(s, site, tr))
  const fetchPage = deps.fetchPage ?? ((url: string) => fetchHtml(url))
  const extract = deps.extract ?? ((input: { stem: string; url: string; pageText: string; trace: CallTrace[] }) => extractOfficialSolution(input))

  const attempts: OfficialSolutionHit['attempts'] = []
  const tried: string[] = []
  const maxPages = Math.max(1, env.official.maxPages)
  const maxPagesPerSite = Math.max(1, env.official.maxPagesPerSite)
  let pagesFetched = 0
  let pageBudgetExhausted = false
  let budgetExhausted = false
  let stopIndex = sites.length

  for (let si = 0; si < sites.length; si++) {
    const site = sites[si]
    if (now() - started > budgetMs) {
      budgetExhausted = true
      stopIndex = si
      break
    }
    tried.push(site.name)
    let res: SiteSearchOutcome
    try {
      res = await search(stem, site, trace)
    } catch (e) {
      attempts.push({ url: site.home, site: site.name, priority: site.priority, outcome: 'error', note: (e as Error).message.slice(0, 120) })
      continue
    }
    if (!res.candidates.length) {
      attempts.push({
        url: site.home,
        site: site.name,
        priority: site.priority,
        outcome: res.outcome === 'error' ? 'error' : 'empty',
        note: res.note ?? (res.outcome === 'error' ? '检索失败' : '检索无结果'),
      })
      continue
    }

    for (const c of res.candidates.slice(0, maxPagesPerSite)) {
      if (pagesFetched >= maxPages) {
        pageBudgetExhausted = true
        break
      }
      if (now() - started > budgetMs) {
        budgetExhausted = true
        break
      }
      pagesFetched++
      const page = await fetchPage(c.url)
      if (!page.ok) {
        attempts.push({
          url: c.url,
          site: c.siteName,
          priority: site.priority,
          outcome: page.reason === 'blocked' ? 'blocked' : page.reason === 'empty' ? 'empty' : 'error',
          note: `HTTP ${page.status || '—'}${page.reason ? `（${page.reason}）` : ''}`,
        })
        continue
      }
      if (page.text.length < 200) {
        attempts.push({ url: c.url, site: c.siteName, priority: site.priority, outcome: 'empty', note: '正文过短，疑似需要登录或反爬' })
        continue
      }
      let out: ExtractOutcome
      try {
        out = await extract({ stem, url: c.url, pageText: page.text, trace })
      } catch (e) {
        attempts.push({ url: c.url, site: c.siteName, priority: site.priority, outcome: 'error', note: (e as Error).message.slice(0, 80) })
        continue
      }
      if (!out.same_question) {
        attempts.push({ url: c.url, site: c.siteName, priority: site.priority, outcome: 'not_same', note: out.reason || '题面不匹配' })
        continue
      }
      attempts.push({ url: c.url, site: c.siteName, priority: site.priority, outcome: 'same_question', note: out.reason || undefined })
      const hit: OfficialSolutionHit = {
        found: true,
        site: c.site,
        site_name: c.siteName,
        url: c.url,
        title: c.title || null,
        answer: out.answer,
        solution: {
          method: out.method || '官方解答',
          nodes: out.nodes,
          answer: out.answer,
          total_steps: out.total_steps ?? out.nodes.length,
        },
        derivation: out.derivation,
        analysis: out.analysis || null,
        priority: site.priority,
        confidence: out.confidence,
        checked_at,
        attempts,
        sites_tried: tried,
        notice: `已从${c.siteName}抓到同题官方解答，判分以官方解答为准（置信 ${(out.confidence * 100).toFixed(0)}%）`,
        enabled: true,
      }
      logger.info({ site: c.site, priority: site.priority, url: c.url, nodes: out.nodes.length }, 'official solution hit')
      return remember(stem, hit)
    }
    if (pageBudgetExhausted) {
      stopIndex = si + 1
      break
    }
    if (budgetExhausted) {
      stopIndex = si
      break
    }
  }

  const remaining = sites.slice(Math.min(stopIndex, sites.length)).filter((s) => !tried.includes(s.name))
  const triedNames = tried.filter((n, i) => tried.indexOf(n) === i)
  const blocked = attempts.filter((a) => a.outcome === 'blocked').map((a) => a.site).filter((n, i, arr) => arr.indexOf(n) === i)
  const parts: string[] = [
    `已按优先级检索 ${triedNames.length}/${sites.length} 个权威题库（${triedNames.join('、') || '无'}），未找到同题官方解答`,
  ]
  if (blocked.length) parts.push(`其中 ${blocked.join('、')} 需要登录或浏览器执行 JS（已记录为 blocked）`)
  if (remaining.length && (budgetExhausted || pageBudgetExhausted)) {
    parts.push(`剩余 ${remaining.length} 个站点未查（超出检索预算）：${remaining.map((s) => s.name).join('、')}`)
  }
  return remember(stem, { ...empty(parts.join('；')), attempts, sites_tried: triedNames })
}

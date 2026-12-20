import { env } from '../../env'
import type { CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import { knownSites, siteFilterFor, siteOfUrl, sitesByPriority, type AuthSite } from './sites'
import { decodeEntities, fetchHtml } from './http'

/**
 * 权威题源检索（功能一：按优先级逐站检索）。
 *
 * 三条路：
 *  html    直接抓搜索引擎结果页（默认，无密钥；题目原文不进请求体，只用题干关键词）
 *  searxng 自建 SearXNG JSON
 *  bing    Bing Web Search v7（需 SEARCH_KEY）
 *
 * 每个站点单独发 `site:` 限定查询，结果一律按域名白名单过滤；
 * 上层（official/index.ts）按 priority 顺序逐站调用，命中即停。
 */
export interface SearchCandidate {
  site: string
  siteName: string
  url: string
  title: string
  snippet: string
  priority?: number
}

export interface SearchRow {
  url: string
  title: string
  snippet: string
}

export interface SiteSearchOutcome {
  site: AuthSite
  candidates: SearchCandidate[]
  outcome: 'candidates' | 'no_result' | 'error'
  ms: number
  note?: string
}

export interface SearchDeps {
  /** 可注入的检索实现（单测用）；默认按 OFFICIAL_PROVIDER 走 searchHtml / searchJson */
  searchRows?: (query: string, trace: CallTrace[]) => Promise<SearchRow[]>
  /** 可注入的站点列表（单测用）；默认 knownSites() */
  sites?: () => AuthSite[]
}

/** 题干 → 检索串：去 LaTeX 标记、去括号、截到 80 字，避免把整题原样外发 */
export function buildOfficialQuery(stem: string): string {
  const clean = String(stem ?? '')
    .replace(/\$+/g, ' ')
    .replace(/\\[a-zA-Z]+/g, ' ')
    .replace(/[{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.slice(0, 80)
}

/** 搜索结果里的跳转链接（bing 会把真实地址放在 u=a1<base64url>） */
export function unwrapBingUrl(href: string): string {
  const m = /[?&]u=a1([^&]+)/.exec(href)
  if (!m) return href
  try {
    const raw = m[1].replace(/-/g, '+').replace(/_/g, '/')
    const decoded = Buffer.from(raw, 'base64').toString('utf8')
    return /^https?:\/\//.test(decoded) ? decoded : href
  } catch {
    return href
  }
}

/** 解析 Bing 结果页：兼容 b_algo 的 h2>a 与新版 b_tpcn>a.tilk 两种结构 */
export function parseBingHtml(html: string): SearchRow[] {
  const out: SearchRow[] = []
  const blocks = String(html ?? '').split(/<li class="b_algo"/i).slice(1)
  for (const block of blocks) {
    const h2 = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    const tilk = /<a[^>]+class="tilk"[^>]*href="([^"]+)"[^>]*>/i.exec(block) ?? /<a[^>]+href="([^"]+)"[^>]*class="tilk"/i.exec(block)
    const href = h2?.[1] ?? tilk?.[1]
    if (!href) continue
    const url = unwrapBingUrl(decodeEntities(href))
    const title = h2
      ? decodeEntities(h2[2].replace(/<[^>]+>/g, '')).trim()
      : decodeEntities(/aria-label="([^"]*)"/.exec(tilk?.[0] ?? '')?.[1] ?? '').trim()
    const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    const snippet = p ? decodeEntities(p[1].replace(/<[^>]+>/g, '')).trim().slice(0, 240) : ''
    if (/^https?:\/\//.test(url)) out.push({ url, title, snippet })
  }
  return out
}

/**
 * 站内检索探活：只对配置了 searchUrl 的站点发起（不再为所有站点盲拼 URL）。
 * 未配置 searchUrl 的站点不猜测、不请求；上层以检索结果的 no_result / blocked 说明原因。
 */
export async function probeSiteSearch(
  stem: string,
  candidates: SearchCandidate[],
): Promise<{ url: string; site: string; outcome: 'blocked' | 'empty'; note: string }[]> {
  const q = buildOfficialQuery(stem)
  if (!q) return []
  const seen = new Set<string>()
  const probes = sitesByPriority()
    .filter((s) => Boolean(s.searchUrl))
    .filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)))
    .map((s) => ({
      url: String(s.searchUrl).replace(/\{q\}/g, encodeURIComponent(q)),
      site: s.name,
    }))
  const out: { url: string; site: string; outcome: 'blocked' | 'empty'; note: string }[] = []
  for (const p of probes) {
    if (candidates.some((c) => c.siteName === p.site)) continue
    const page = await fetchHtml(p.url)
    if (!page.ok) {
      out.push({ url: p.url, site: p.site, outcome: 'blocked', note: `站内检索不可用（HTTP ${page.status || '—'}，${page.reason ?? 'error'}）` })
      continue
    }
    const looksLikeChallenge = page.text.length < 800 || /JavaScript|验证|安全检测|captcha/i.test(page.text.slice(0, 1500))
    out.push({
      url: p.url,
      site: p.site,
      outcome: looksLikeChallenge ? 'blocked' : 'empty',
      note: looksLikeChallenge ? '站内搜索需浏览器执行 JS / 登录，无凭证时抓不到' : '站内搜索无结果',
    })
  }
  return out
}

async function searchHtml(query: string, trace: CallTrace[]): Promise<SearchRow[]> {
  const started = Date.now()
  const url = `${env.official.searchBase.replace(/\/$/, '')}?q=${encodeURIComponent(query)}&setlang=zh-CN&count=20`
  const page = await fetchHtml(url)
  trace.push({ role: 'official_search', model: `html:${page.status}`, ms: Date.now() - started })
  if (!page.ok) {
    logger.warn({ status: page.status, reason: page.reason }, '官方题源检索失败')
    return []
  }
  return parseBingHtml(page.text)
}

async function searchJson(query: string, trace: CallTrace[]): Promise<SearchRow[]> {
  const started = Date.now()
  const provider = env.official.provider
  const base = env.official.searchBase.replace(/\/$/, '')
  const url =
    provider === 'searxng'
      ? `${base}/search?q=${encodeURIComponent(query)}&format=json&language=zh-CN&safesearch=1`
      : `${base}?q=${encodeURIComponent(query)}&count=20&mkt=zh-CN`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), env.official.timeoutSec * 1000)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: provider === 'searxng' ? {} : { 'Ocp-Apim-Subscription-Key': env.search.key },
    })
    const data = (await res.json()) as any
    trace.push({ role: 'official_search', model: provider, ms: Date.now() - started })
    const rows = provider === 'searxng' ? (data?.results ?? []) : (data?.webPages?.value ?? [])
    return rows.map((r: any) => ({
      url: String(r?.url ?? ''),
      title: String(r?.title ?? r?.name ?? '').slice(0, 80),
      snippet: String(r?.content ?? r?.snippet ?? '').slice(0, 240),
    }))
  } catch (e) {
    trace.push({ role: 'official_search', model: `${provider}:failed`, ms: Date.now() - started })
    logger.warn({ err: (e as Error).message }, '官方题源接口检索失败')
    return []
  } finally {
    clearTimeout(timer)
  }
}

function defaultSearcher(): (query: string, trace: CallTrace[]) => Promise<SearchRow[]> {
  return env.official.provider === 'html' ? searchHtml : searchJson
}

function pickForSite(rows: SearchRow[], site: AuthSite): SearchCandidate[] {
  const out: SearchCandidate[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    const s = siteOfUrl(r.url)
    if (!s || s.id !== site.id) continue
    if (seen.has(r.url)) continue
    seen.add(r.url)
    out.push({ site: s.id, siteName: s.name, url: r.url, title: r.title, snippet: r.snippet, priority: s.priority })
  }
  return out
}

/**
 * 单站检索：只查当前站点，结果必须落在该站点域名内。
 * 中文长句 + site: 常被搜索引擎忽略：第一次无结果时用「加引号的核心题面」再查一次。
 */
export async function searchForSite(
  stem: string,
  site: AuthSite,
  trace: CallTrace[],
  deps: SearchDeps = {},
): Promise<SiteSearchOutcome> {
  const started = Date.now()
  if (!env.official.enabled || env.official.provider === 'none') {
    return { site, candidates: [], outcome: 'no_result', ms: 0, note: '官方题源检索未启用' }
  }
  const q = buildOfficialQuery(stem)
  if (!q) return { site, candidates: [], outcome: 'no_result', ms: 0, note: '题面为空' }
  const search = deps.searchRows ?? defaultSearcher()
  const expr = siteFilterFor(site)
  try {
    let rows = await search(`${q} ${expr} 答案`, trace)
    let candidates = pickForSite(rows, site)
    if (!candidates.length) {
      rows = await search(`"${q}" ${expr} 答案`, trace)
      candidates = pickForSite(rows, site)
    }
    return {
      site,
      candidates,
      outcome: candidates.length ? 'candidates' : 'no_result',
      ms: Date.now() - started,
      note: candidates.length ? undefined : '检索无结果',
    }
  } catch (e) {
    return {
      site,
      candidates: [],
      outcome: 'error',
      ms: Date.now() - started,
      note: (e as Error).message.slice(0, 120),
    }
  }
}

/**
 * 兼容入口：按优先级逐站检索并返回扁平候选（带 priority，已排序）。
 * 正式定位链路在 official/index.ts 里逐站「检索→抓页→抽取」短路，不预先拉全站候选。
 */
export async function searchAuthoritative(
  stem: string,
  trace: CallTrace[],
  deps: SearchDeps = {},
): Promise<SearchCandidate[]> {
  if (!env.official.enabled || env.official.provider === 'none') return []
  const q = buildOfficialQuery(stem)
  if (!q) return []
  const sites = (deps.sites ?? knownSites)().slice().sort((a, b) => a.priority - b.priority)
  const out: SearchCandidate[] = []
  for (const site of sites) {
    const r = await searchForSite(stem, site, trace, deps)
    out.push(...r.candidates)
  }
  return out.sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
}

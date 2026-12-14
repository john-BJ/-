import { env } from '../../env'
import type { CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import { knownSites, siteFilter, siteOfUrl } from './sites'
import { decodeEntities, fetchHtml } from './http'

/**
 * 权威题源检索（需求①：识别期就另行发请求去青师帮/学科网找官方解答）。
 *
 * 三条路：
 *  html    直接抓搜索引擎结果页（默认，无密钥；题目原文不进请求体，只用题干关键词）
 *  searxng 自建 SearXNG JSON
 *  bing    Bing Web Search v7（需 SEARCH_KEY）
 *
 * 结果一律按域名白名单过滤，非权威站点不回传给上层。
 */
export interface SearchCandidate {
  site: string
  siteName: string
  url: string
  title: string
  snippet: string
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
export function parseBingHtml(html: string): { url: string; title: string; snippet: string }[] {
  const out: { url: string; title: string; snippet: string }[] = []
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
 * 站内检索探活：学科网首页/搜索页对无浏览器环境的请求返回 JS 挑战页或 403。
 * 这里只记录「尝试过、被拦了」这一事实，让 notice 能讲清是「没有」还是「拿不到」，
 * 而不是把反爬当成「这题不存在」。
 */
export async function probeSiteSearch(
  stem: string,
  candidates: SearchCandidate[],
): Promise<{ url: string; site: string; outcome: 'blocked' | 'empty'; note: string }[]> {
  const q = buildOfficialQuery(stem)
  if (!q) return []
  const seen = new Set<string>()
  const probes = knownSites()
    .filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)))
    .map((s) => ({
      url: `https://www.${s.hosts[0]}/so/?keyword=${encodeURIComponent(q)}`,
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

async function searchHtml(query: string, trace: CallTrace[]): Promise<{ url: string; title: string; snippet: string }[]> {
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

async function searchJson(query: string, trace: CallTrace[]): Promise<{ url: string; title: string; snippet: string }[]> {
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

export async function searchAuthoritative(stem: string, trace: CallTrace[]): Promise<SearchCandidate[]> {
  if (!env.official.enabled || env.official.provider === 'none') return []
  const q = buildOfficialQuery(stem)
  if (!q) return []
  const query = `${q} ${siteFilter()} 答案`
  const pick = (rows: { url: string; title: string; snippet: string }[]): SearchCandidate[] =>
    rows
      .map((r) => {
        const s = siteOfUrl(r.url)
        return s ? { site: s.id, siteName: s.name, url: r.url, title: r.title, snippet: r.snippet } : null
      })
      .filter(Boolean) as SearchCandidate[]

  const search = env.official.provider === 'html' ? searchHtml : searchJson
  let rows = pick(await search(query, trace))
  // 中文长句 + site: 组合常被搜索引擎忽略：退一步用「加引号的核心题面」再查一次，
  // 结果仍按域名白名单过滤，只有真落在学科网/青师帮的页面才算候选。
  if (!rows.length) rows = pick(await search(`"${q}" 答案`, trace))
  return rows
}

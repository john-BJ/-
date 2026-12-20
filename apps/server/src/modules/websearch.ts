import { env } from '../env'
import { logger } from '../lib/logger'
import type { CallTrace } from '../gateway'
import { siteOfUrl, sortHitsByAuthority } from './official/sites'

/**
 * 联网检索（下一迭代 D1）
 *
 * 设计口径：
 * - 只在题库未命中时启用，检索串只取题干关键片段，不含图片/学生步骤/账号；
 * - 未配置供应商（SEARCH_PROVIDER=none）或调用失败时，返回 enabled:false 且结果为空，
 *   由定位侧显式写"没有外部来源"，禁止伪造 URL；
 * - 检索结果只作为解题提示（evidence），不直接作为标准答案。
 */
export interface SearchHit {
  title: string
  url: string
  snippet: string
  /** 命中权威题库白名单（仅作排序标记，不等于官方解答） */
  authoritative?: boolean
}

export interface SearchOutcome {
  enabled: boolean
  provider: string
  results: SearchHit[]
  evidence: string
  error?: string
}

function clip(s: string, max: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/** 检索串：去掉 LaTeX 标记与多余空白，截断到 120 字，避免把整题原样外发 */
function buildQuery(stem: string): string {
  return clip(
    String(stem ?? '')
      .replace(/\$+/g, ' ')
      .replace(/\\[a-zA-Z]+/g, ' ')
      .replace(/[{}]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    120,
  )
}

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<any> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal })
    if (!res.ok) throw new Error(`search ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function searxng(q: string): Promise<SearchHit[]> {
  const base = env.search.baseUrl.replace(/\/$/, '')
  const url = `${base}/search?q=${encodeURIComponent(q)}&format=json&language=zh-CN&safesearch=1`
  const data = await fetchJson(
    url,
    { headers: env.search.key ? { authorization: `Bearer ${env.search.key}` } : {} },
    env.search.timeoutSec * 1000,
  )
  const rows = Array.isArray(data?.results) ? data.results : []
  return rows.slice(0, env.search.maxResults).map((r: any) => ({
    title: clip(r?.title ?? '', 80),
    url: String(r?.url ?? ''),
    snippet: clip(r?.content ?? '', 240),
  }))
}

async function bing(q: string): Promise<SearchHit[]> {
  const base = env.search.baseUrl.replace(/\/$/, '')
  const url = `${base}?q=${encodeURIComponent(q)}&count=${env.search.maxResults}&mkt=zh-CN`
  const data = await fetchJson(
    url,
    { headers: { 'Ocp-Apim-Subscription-Key': env.search.key } },
    env.search.timeoutSec * 1000,
  )
  const rows = Array.isArray(data?.webPages?.value) ? data.webPages.value : []
  return rows.slice(0, env.search.maxResults).map((r: any) => ({
    title: clip(r?.name ?? '', 80),
    url: String(r?.url ?? ''),
    snippet: clip(r?.snippet ?? '', 240),
  }))
}

export async function searchEvidence(stemText: string, trace: CallTrace[]): Promise<SearchOutcome> {
  const provider = env.search.provider
  const query = buildQuery(stemText)
  if (provider === 'none' || !query) {
    return { enabled: false, provider, results: [], evidence: '' }
  }
  if (!env.search.baseUrl || (provider === 'bing' && !env.search.key)) {
    return { enabled: false, provider, results: [], evidence: '', error: 'SEARCH 未配置完整' }
  }

  const started = Date.now()
  try {
    const raw = provider === 'bing' ? await bing(query) : await searxng(query)
    // 白名单站点按优先级置顶（仅作线索排序，不改变「官方解答只来自 official 模块」的口径）
    const results = sortHitsByAuthority(raw).map((h) => ({ ...h, authoritative: Boolean(siteOfUrl(h.url)) }))
    const ms = Date.now() - started
    trace.push({ role: 'search', model: provider, ms })
    const evidence = results
      .map((r, i) => `[${i + 1}] ${r.title}\n${r.snippet}\n${r.url}`)
      .join('\n')
    logger.info({ provider, count: results.length, ms }, 'gateway.search')
    return { enabled: true, provider, results, evidence }
  } catch (e) {
    const ms = Date.now() - started
    trace.push({ role: 'search', model: `${provider}:failed`, ms })
    logger.warn({ provider, err: (e as Error).message }, '联网检索失败，降级为无外部来源')
    return { enabled: false, provider, results: [], evidence: '', error: (e as Error).message }
  }
}

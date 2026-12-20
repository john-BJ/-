import { env } from '../../env'
import type { CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import { searchEvidence } from '../websearch'
import { parseBingHtml } from '../official/search'
import { decodeEntities } from '../official/http'

/**
 * T4 的 web 取证层：给「联网补充相似题」拿候选网页。
 *
 * 取数顺序（不伪造来源，没有就返回 enabled:false）：
 *  1) SEARCH_PROVIDER=bing/searxng → 复用 searchEvidence；
 *  2) 否则（auto / html 模式）→ 抓 Bing 结果页 HTML 并用 parseBingHtml 解析；
 *  3) SIMILAR_ONLINE_WEBSEARCH=off → 直接关闭。
 */
export interface WebSearchLiteOutcome {
  enabled: boolean
  provider: 'bing' | 'searxng' | 'bing_html' | 'none'
  results: { title: string; url: string; snippet: string }[]
  error?: string
}

function clip(s: string, max: number): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}


/** 取原始 HTML（不超过 2MB），失败按 timeout/blocked/error 返回原因，不抛错 */
export async function fetchRawHtml(
  url: string,
  timeoutMs = Math.max(3000, Math.min(env.similar.online.timeoutMs, 12000)),
): Promise<{ ok: boolean; status: number; html: string; reason?: 'blocked' | 'timeout' | 'error' | 'empty' }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'user-agent': env.official.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.5',
      },
    })
    if (!res.ok) return { ok: false, status: res.status, html: '', reason: res.status === 403 || res.status === 412 ? 'blocked' : 'error' }
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) return { ok: false, status: res.status, html: '', reason: 'empty' }
    const html = buf.subarray(0, 2 * 1024 * 1024).toString('utf8')
    return { ok: true, status: res.status, html }
  } catch (e) {
    return { ok: false, status: 0, html: '', reason: (e as Error)?.name === 'AbortError' ? 'timeout' : 'error' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 页面原文 → 可核验用纯文本：去 script/style/noscript/svg、去标签、解 HTML 实体、空白归一；截 20000 字。
 * 复用 official/http 的 decodeEntities（不复制实体表实现）。
 */
export function extractPageText(html: string): string {
  const stripped = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
  return decodeEntities(stripped).replace(/\s+/g, ' ').trim().slice(0, 20000)
}

export async function searchWebLite(query: string, trace: CallTrace[] = []): Promise<WebSearchLiteOutcome> {
  const q = clip(query, 120)
  if (!q) return { enabled: false, provider: 'none', results: [], error: 'empty_query' }
  const mode = env.similar.online.websearch
  if (mode === 'off') return { enabled: false, provider: 'none', results: [], error: 'websearch_off' }

  const apiProvider = env.search.provider
  if ((apiProvider === 'bing' || apiProvider === 'searxng') && mode !== 'html') {
    const started = Date.now()
    const out = await searchEvidence(q, trace)
    trace.push({ role: 'similar_search', model: `${apiProvider}:${out.enabled ? 'ok' : 'failed'}`, ms: Date.now() - started })
    if (out.enabled && out.results.length) {
      return {
        enabled: true,
        provider: apiProvider,
        results: out.results.map((r) => ({ title: clip(r.title, 80), url: r.url, snippet: clip(r.snippet, 240) })),
      }
    }
    if (mode === 'api') {
      return { enabled: false, provider: 'none', results: [], error: out.error ?? 'search_empty' }
    }
  }

  // html 兜底：直连 Bing 结果页（需要原始 HTML——parseBingHtml 解析的是标签结构，不能先转纯文本）
  const started = Date.now()
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(q)}&count=10&setlang=zh-CN`
  const raw = await fetchRawHtml(url)
  trace.push({ role: 'similar_search', model: `bing_html:${raw.status || 'err'}`, ms: Date.now() - started })
  if (!raw.ok) {
    logger.warn({ status: raw.status, reason: raw.reason }, '类似题联网取证失败（Bing 结果页不可用）')
    return { enabled: false, provider: 'none', results: [], error: raw.reason ?? 'fetch_failed' }
  }
  const rows = parseBingHtml(raw.html)
    .filter((r) => /^https?:\/\//.test(r.url))
    .slice(0, 8)
    .map((r) => ({ title: clip(r.title, 80), url: r.url, snippet: clip(r.snippet, 240) }))
  if (!rows.length) return { enabled: false, provider: 'none', results: [], error: 'no_results' }
  return { enabled: true, provider: 'bing_html', results: rows }
}

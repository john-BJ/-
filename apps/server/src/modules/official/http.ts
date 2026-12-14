import { env } from '../../env'

/**
 * 抓页面用的最小 HTTP 层。
 *
 * 只做三件事：带浏览器 UA 取回 HTML、限制体积、把 HTML 压成纯文本。
 * 不执行 JS（题库站的答案正文基本都在首屏 HTML 里），失败一律显式返回原因，
 * 由上层记进 attempts，不在日志里假装成功。
 */
export interface FetchOutcome {
  ok: boolean
  status: number
  text: string
  /** 失败原因：blocked（403/验证页）/ empty / timeout / error */
  reason?: 'blocked' | 'empty' | 'timeout' | 'error'
  ms: number
}

const MAX_BYTES = 2 * 1024 * 1024

export async function fetchHtml(url: string, timeoutMs = env.official.timeoutSec * 1000): Promise<FetchOutcome> {
  const started = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'user-agent': env.official.userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.5',
      },
    })
    if (!res.ok) {
      return { ok: false, status: res.status, text: '', reason: res.status === 403 || res.status === 412 ? 'blocked' : 'error', ms: Date.now() - started }
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_BYTES) {
      return { ok: false, status: res.status, text: '', reason: 'empty', ms: Date.now() - started }
    }
    const html = buf.toString('utf8')
    const text = htmlToText(html)
    return { ok: Boolean(text), status: res.status, text, reason: text ? undefined : 'empty', ms: Date.now() - started }
  } catch (e) {
    const aborted = (e as Error)?.name === 'AbortError'
    return { ok: false, status: 0, text: '', reason: aborted ? 'timeout' : 'error', ms: Date.now() - started }
  } finally {
    clearTimeout(timer)
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, k: string) => ENTITIES[k.toLowerCase()] ?? m)
}

/** HTML → 纯文本：去掉脚本样式、块级标签换行、压缩空白，保留公式里的文字形态 */
export function htmlToText(html: string): string {
  const stripped = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|iframe|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|br\s*\/?)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(stripped)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, env.official.maxChars)
}

import { effectiveMode, env } from '../env'
import { ApiError } from '../lib/errors'
import { logger } from '../lib/logger'

/**
 * 嵌入通道（双路检索的向量路）。
 *
 * 注意：
 * - 不走 Role / ALL_ROLES，不参与 healthCheck() 的 live_ready 判定；
 * - 只把调用方传入的题干文本发给 OpenAI 兼容的 /embeddings；日志只记模型/条数/耗时，
 *   不打印题干、向量或密钥；
 * - 每批 ≤ EMBEDDING_BATCH_SIZE（上限 64），失败指数退避重试 ≤2 次。
 */

export interface EmbedOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export function embeddingConfigState(): { configured: boolean; reason: string | null } {
  if (env.dual.hostedDisabled) return { configured: false, reason: '托管环境未启用向量通道' }
  if (env.dual.mode === 'off') return { configured: false, reason: '双路检索已关闭（DUAL_RETRIEVAL=off）' }
  if (env.dual.embedding.provider === 'none') return { configured: false, reason: '向量通道已关闭（EMBEDDING_PROVIDER=none）' }
  if (effectiveMode !== 'live') return { configured: false, reason: '演示模式下未启用向量通道' }
  if (!env.dual.embedding.key) return { configured: false, reason: '未配置嵌入密钥' }
  if (!env.dual.embedding.baseUrl) return { configured: false, reason: '未配置嵌入服务地址' }
  return { configured: true, reason: null }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function requestBatch(texts: string[], timeoutMs: number, signal?: AbortSignal): Promise<number[][]> {
  const base = env.dual.embedding.baseUrl.replace(/\/$/, '')
  const url = `${base}/embeddings`
  const body = JSON.stringify({ model: env.dual.embedding.model, input: texts })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const onAbort = () => ctrl.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.dual.embedding.key}` },
      body,
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      const retryable = res.status === 429 || res.status >= 500
      const err = new ApiError(
        retryable ? 503 : 502,
        retryable ? 'EMBEDDING_UPSTREAM_BUSY' : 'EMBEDDING_UPSTREAM_ERROR',
        `向量服务返回 ${res.status}`,
        detail.slice(0, 160) || undefined,
      )
      throw err
    }
    const data = (await res.json()) as any
    const rows = Array.isArray(data?.data) ? data.data : []
    const sorted = [...rows].sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0))
    if (sorted.length !== texts.length) {
      throw new ApiError(502, 'EMBEDDING_BAD_OUTPUT', '向量服务返回条数不一致')
    }
    const out: number[][] = []
    for (const row of sorted) {
      const vec = row?.embedding
      if (!Array.isArray(vec) || !vec.length || !vec.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) {
        throw new ApiError(502, 'EMBEDDING_BAD_OUTPUT', '向量服务返回内容无法解析')
      }
      out.push(vec as number[])
    }
    return out
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/** 批量嵌入；文本只在此处截断到 2000 字符，返回顺序与入参一致 */
export async function embedTexts(texts: string[], opts: EmbedOptions = {}): Promise<number[][]> {
  const cfg = embeddingConfigState()
  if (!cfg.configured) {
    throw new ApiError(503, 'EMBEDDING_DISABLED', cfg.reason ?? '向量通道不可用')
  }
  const list = (Array.isArray(texts) ? texts : []).map((t) => String(t ?? '').slice(0, 2000))
  if (!list.length) return []
  const size = Math.max(1, Math.min(64, env.dual.embedding.batchSize || 32))
  const timeoutMs = opts.timeoutMs ?? env.dual.embedding.timeoutSec * 1000
  const started = Date.now()
  const out: number[][] = []
  for (let i = 0; i < list.length; i += size) {
    const batch = list.slice(i, i + size)
    let lastErr: unknown
    let done = false
    for (let attempt = 0; attempt <= 2 && !done; attempt++) {
      try {
        const vecs = await requestBatch(batch, timeoutMs, opts.signal)
        out.push(...vecs)
        done = true
      } catch (e) {
        lastErr = e
        const retryable = e instanceof ApiError && (e.code === 'EMBEDDING_UPSTREAM_BUSY' || e.code === 'EMBEDDING_UPSTREAM_ERROR')
        if (!retryable || attempt === 2) break
        await sleep(200 * 2 ** attempt)
      }
    }
    if (!done) {
      const msg = lastErr instanceof Error ? lastErr.message : String(lastErr)
      logger.warn({ model: env.dual.embedding.model, batch: batch.length, err: msg }, 'embedding batch failed')
      throw lastErr instanceof ApiError ? lastErr : new ApiError(502, 'EMBEDDING_FAILED', '向量服务调用失败', msg.slice(0, 120))
    }
  }
  logger.debug(
    { model: env.dual.embedding.model, count: list.length, ms: Date.now() - started },
    'gateway.embed',
  )
  return out
}

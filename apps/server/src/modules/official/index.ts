import crypto from 'node:crypto'
import { effectiveMode, env } from '../../env'
import type { CallTrace } from '../../gateway'
import { logger } from '../../lib/logger'
import type { OfficialSolutionHit } from '../../types'
import { fetchHtml } from './http'
import { probeSiteSearch, searchAuthoritative } from './search'
import { extractOfficialSolution } from './extract'

/**
 * 官方解答检索总入口（需求①）。
 *
 * 流程：题干关键词 → 限定学科网/青师帮检索 → 逐个打开候选页 → AI 判定同一道题并抽答案。
 * 任何一步失败都写进 attempts，并在 notice 里讲清「查了谁、为什么没拿到」。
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

export async function lookupOfficialSolution(stem: string, trace: CallTrace[] = []): Promise<OfficialSolutionHit> {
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
    confidence: 0,
    checked_at,
    attempts: [],
    notice,
    enabled,
  })

  if (!String(stem ?? '').trim()) return empty('题面为空，未发起官方题源检索', false)
  // 演示模式不联网：mock 全链路只验证骨架，不把「没配密钥」伪装成「查过题库」
  if (effectiveMode !== 'live') return empty('演示模式不联网检索，官方解答未查询', false)
  if (!env.official.enabled || env.official.provider === 'none') {
    return empty('官方题源检索未启用（OFFICIAL_SOLUTION=0 或 OFFICIAL_PROVIDER=none），本次没有查青师帮/学科网', false)
  }

  const cached = readOfficialCache(stem)
  if (cached) return cached

  const candidates = await searchAuthoritative(stem, trace)
  if (!candidates.length) {
    // 没有候选时补一次站内检索探活：把「没这题」和「抓不到」分开讲清楚
    const probes = await probeSiteSearch(stem, candidates)
    const blocked = probes.filter((p) => p.outcome === 'blocked')
    const notice = blocked.length
      ? `青师帮/学科网未返回可用结果：${blocked.map((b) => b.site).join('、')}的站内检索需要登录或浏览器执行 JS（已记录为 blocked）。` +
        '要真正抓到官方解答，请配置 SEARCH_PROVIDER=bing + SEARCH_KEY（Bing v7 支持 site: 精确限定），或接入题源接口。'
      : '未在青师帮/学科网检索到该题（检索无结果）'
    return remember(stem, { ...empty(notice), attempts: probes })
  }

  const attempts: OfficialSolutionHit['attempts'] = []
  for (const c of candidates.slice(0, Math.max(1, env.official.maxPages))) {
    const page = await fetchHtml(c.url)
    if (!page.ok) {
      attempts.push({ url: c.url, site: c.siteName, outcome: page.reason === 'blocked' ? 'blocked' : page.reason === 'empty' ? 'empty' : 'error', note: `HTTP ${page.status || '—'}` })
      continue
    }
    if (page.text.length < 200) {
      attempts.push({ url: c.url, site: c.siteName, outcome: 'empty', note: '正文过短，疑似需要登录或反爬' })
      continue
    }
    let out
    try {
      out = await extractOfficialSolution({ stem, url: c.url, pageText: page.text, trace })
    } catch (e) {
      attempts.push({ url: c.url, site: c.siteName, outcome: 'error', note: (e as Error).message.slice(0, 80) })
      continue
    }
    if (!out.same_question) {
      attempts.push({ url: c.url, site: c.siteName, outcome: 'not_same', note: out.reason || '题面不匹配' })
      continue
    }
    attempts.push({ url: c.url, site: c.siteName, outcome: 'same_question', note: out.reason || undefined })
    const hit: OfficialSolutionHit = {
      found: true,
      site: c.site,
      site_name: c.siteName,
      url: c.url,
      title: c.title || null,
      answer: out.answer,
      solution: { method: out.method || '官方解答', nodes: out.nodes, answer: out.answer },
      derivation: out.derivation,
      confidence: out.confidence,
      checked_at,
      attempts,
      notice: `已从${c.siteName}抓到同题官方解答，判分以官方解答为准（置信 ${(out.confidence * 100).toFixed(0)}%）`,
      enabled: true,
    }
    logger.info({ site: c.site, url: c.url, nodes: out.nodes.length }, 'official solution hit')
    return remember(stem, hit)
  }

  return remember(
    stem,
    { ...empty(`已查青师帮/学科网 ${attempts.length} 个候选页，未找到同题官方解答`), attempts },
  )
}

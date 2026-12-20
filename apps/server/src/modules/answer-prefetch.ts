import { effectiveMode } from '../env'
import type { CallTrace } from '../gateway'
import { logger } from '../lib/logger'
import type { OfficialSolutionHit, PrefetchSnapshot } from '../types'
import { solveWithAgent, type AgentSolution } from './agent'
import { lookupOfficialSolution, officialCacheKey, readOfficialCache } from './official'

/**
 * 识别期预取（需求①）。
 *
 * 一旦 AI 通道给出题面就同时发两路请求，不等学生确认、也不阻塞识别任务返回：
 *   1) 官方题源：按优先级逐站检索权威题库 + AI 扒取官方解答（命中即缓存，批改时直接用）；
 *   2) 另一路 AI：按题面独立生成解答（官方命中时退居「互校参考」）。
 *
 * 状态是快照式的：前端可以随时读；定位/批改通过 awaitPrefetch 拿已完成的结论，
 * 超时就按「官方未命中」继续走题库/模型兜底，不把整条链路拖死。
 */

interface Row {
  taskId: string
  stem: string
  started: number
  snapshot: PrefetchSnapshot
  officialHit: OfficialSolutionHit | null
  model: AgentSolution | null
  /** 官方那一路的完成信号：定位阶段直接等它，避免同一题面查两遍 */
  officialTask: Promise<void>
  done: Promise<void>
}

const rows = new Map<string, Row>()
/** 模型解答按题面缓存：同一题面二次上传不再重复解一遍 */
const modelCache = new Map<string, { at: number; solution: AgentSolution | null }>()

function snapshotOf(row: Row): PrefetchSnapshot {
  return JSON.parse(JSON.stringify(row.snapshot)) as PrefetchSnapshot
}

export function startPrefetch(taskId: string, stem: string, trace: CallTrace[] = []): PrefetchSnapshot {
  const trimmed = String(stem ?? '').trim()
  const row: Row = {
    taskId,
    stem: trimmed,
    started: Date.now(),
    snapshot: {
      status: trimmed ? 'running' : 'skipped',
      query_stem: trimmed.slice(0, 200),
      official: trimmed ? { state: 'running', site: null, url: null, ms: 0, notice: null } : null,
      model: null,
    },
    officialHit: trimmed ? readOfficialCache(trimmed) : null,
    model: null,
    officialTask: Promise.resolve(),
    done: Promise.resolve(),
  }
  if (!trimmed) {
    rows.set(taskId, row)
    return snapshotOf(row)
  }

  // 官方题源：识别期就发请求（缓存命中则不重复请求）
  const officialTask = (async () => {
    const started = Date.now()
    try {
      const hit = row.officialHit ?? (await lookupOfficialSolution(trimmed, trace))
      row.officialHit = hit
      row.snapshot.official = {
        state: hit.found ? 'found' : 'miss',
        site: hit.site_name,
        site_name: hit.site_name,
        priority: hit.priority ?? null,
        url: hit.url,
        ms: Date.now() - started,
        notice: hit.notice,
      }
    } catch (e) {
      row.snapshot.official = { state: 'failed', site: null, url: null, ms: Date.now() - started, notice: (e as Error).message.slice(0, 160) }
      logger.warn({ err: (e as Error).message, task: taskId }, '识别期官方解答检索失败')
    }
  })()

  // 另一路 AI：按题面独立解答（官方命中时只作互校参考，不替代官方）
  const modelKey = officialCacheKey(trimmed)
  const modelTask = (async () => {
    if (effectiveMode !== 'live') {
      row.snapshot.model = { state: 'skipped', ms: 0, self_check: '演示模式不调用解题模型' }
      return
    }
    const cached = modelCache.get(modelKey)
    if (cached && Date.now() - cached.at < 6 * 3600 * 1000) {
      row.model = cached.solution
      row.snapshot.model = { state: row.model ? 'ready' : 'failed', ms: 0, self_check: row.model?.self_check.note ?? '缓存' }
      return
    }
    const started = Date.now()
    try {
      const solved = await solveWithAgent({ stemText: trimmed, evidence: '', trace })
      row.model = solved
      modelCache.set(modelKey, { at: Date.now(), solution: solved })
      row.snapshot.model = { state: 'ready', ms: Date.now() - started, self_check: solved.self_check.note }
    } catch (e) {
      row.snapshot.model = { state: 'failed', ms: Date.now() - started, self_check: (e as Error).message.slice(0, 120) }
      logger.warn({ err: (e as Error).message, task: taskId }, '识别期模型解答失败')
    }
  })()

  row.officialTask = officialTask
  row.done = (async () => {
    await Promise.allSettled([officialTask, modelTask])
    row.snapshot.status = row.snapshot.official?.state === 'failed' && !row.officialHit ? 'failed' : 'done'
  })()

  rows.set(taskId, row)
  if (rows.size > 200) {
    const oldest = Array.from(rows.values()).sort((a, b) => a.started - b.started)[0]
    if (oldest) rows.delete(oldest.taskId)
  }
  return snapshotOf(row)
}

export function getPrefetch(taskId: string): PrefetchSnapshot | null {
  const row = rows.get(taskId)
  return row ? snapshotOf(row) : null
}

/** 等预取完成（最多 waitMs）：批改触发时不必为官方检索干等整轮 */
export async function awaitPrefetch(taskId: string, waitMs: number): Promise<Row | null> {
  const row = rows.get(taskId)
  if (!row) return null
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    row.done,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, waitMs))
    }),
  ])
  if (timer) clearTimeout(timer)
  return row
}

export function prefetchedOfficial(taskId: string): OfficialSolutionHit | null {
  return rows.get(taskId)?.officialHit ?? null
}

export function hasPrefetch(taskId: string): boolean {
  return rows.has(taskId)
}

/** 等官方那一路（不重复发请求）；超时返回 null，由调用方按「官方未命中」继续 */
export async function awaitOfficial(taskId: string, waitMs: number): Promise<OfficialSolutionHit | null> {
  const row = rows.get(taskId)
  if (!row) return null
  if (row.snapshot.official?.state === 'skipped') return null
  let timer: NodeJS.Timeout | undefined
  await Promise.race([
    row.officialTask,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, waitMs))
    }),
  ])
  if (timer) clearTimeout(timer)
  return row.officialHit
}

export function prefetchedModel(taskId: string, stem: string): AgentSolution | null {
  const row = rows.get(taskId)
  if (row && officialCacheKey(row.stem) === officialCacheKey(stem)) return row.model
  return modelCache.get(officialCacheKey(stem))?.solution ?? null
}

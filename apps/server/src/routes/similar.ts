import type { FastifyInstance } from 'fastify'
import { requireOwner } from '../owner'
import { ApiError } from '../lib/errors'
import { env } from '../env'
import { recommendSimilar } from '../modules/similar/service'

/**
 * T3/T4：类似题推荐路由。
 *  GET  /api/gradings/:task_id/similar?limit=5&force=1
 *  POST /api/gradings/:task_id/similar/refresh   （强制重算，按 owner 限流）
 */

const refreshHits = new Map<string, number[]>()
export function __resetSimilarRefreshQuota(): void {
  refreshHits.clear()
}

function consumeRefreshQuota(ownerId: string): boolean {
  const now = Date.now()
  const limit = Math.max(1, env.similar.refreshQuotaPerHour || 10)
  const list = (refreshHits.get(ownerId) ?? []).filter((t) => now - t < 3600_000)
  if (list.length >= limit) {
    refreshHits.set(ownerId, list)
    return false
  }
  list.push(now)
  refreshHits.set(ownerId, list)
  return true
}

function parseLimit(raw: unknown): number | undefined {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.max(1, Math.min(10, Math.floor(n)))
}

export default async function similarRoutes(app: FastifyInstance) {
  app.get('/api/gradings/:task_id/similar', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const q = (req.query ?? {}) as { limit?: string; force?: string }
    return recommendSimilar({
      ownerId: user.user_id,
      gradeTaskId: task_id,
      limit: parseLimit(q.limit),
      force: String(q.force ?? '') === '1',
    })
  })

  app.post('/api/gradings/:task_id/similar/refresh', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    if (!consumeRefreshQuota(user.user_id)) {
      const e = new ApiError(429, 'QUOTA_EXCEEDED', '刷新类似题过于频繁，请稍后再试', '每人每小时最多刷新 10 次')
      e.retryAfter = 3600
      throw e
    }
    const q = (req.body ?? {}) as { limit?: number }
    return recommendSimilar({
      ownerId: user.user_id,
      gradeTaskId: task_id,
      limit: parseLimit(q.limit),
      force: true,
    })
  })
}

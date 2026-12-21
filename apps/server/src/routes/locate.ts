import type { FastifyInstance } from 'fastify'
import { requireOwner } from '../owner'
import { applyLocateChoice } from '../locate/service'
import { repo } from '../store/db'
import { ApiError } from '../lib/errors'

export default async function locateRoutes(app: FastifyInstance) {
  /** 双路检索未达成一致时，学生从候选中确认原题（人工裁定） */
  app.post('/api/locate/choice', async (req) => {
    const owner = requireOwner(req)
    const body = (req.body ?? {}) as { confirm_id?: string; source?: string; question_id?: string }
    const confirmId = String(body.confirm_id ?? '').trim()
    const source = String(body.source ?? '').trim()
    const questionId = String(body.question_id ?? '').trim()
    if (!confirmId || !source || !questionId) {
      throw new ApiError(400, 'MISSING_FIELDS', '缺少 confirm_id / source / question_id')
    }
    if (source !== 'self_built_bank' && source !== 'user_pool') {
      throw new ApiError(400, 'CANDIDATE_NOT_FOUND', '候选来源不合法')
    }
    const result = await applyLocateChoice({ confirmId, ownerId: owner.user_id, source, questionId })
    await repo.settle()
    // 同 /api/locate：不在定位阶段下发完整推导正文
    return { ...result, meta: { ...result.meta, derivation: [] } }
  })
}

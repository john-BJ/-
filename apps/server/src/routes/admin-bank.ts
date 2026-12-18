import type { FastifyInstance } from 'fastify'
import { env } from '../env'
import { ApiError } from '../lib/errors'
import { bankInfo } from '../bank/questions'
import { bankStats, commit, getJob, listJobs, preview, rollback } from '../bank/import'
import { currentDataRoot, currentRequest } from '../host-context'

function requireAdmin(): string {
  currentDataRoot()
  const teacher = currentRequest().context.teacher
  if (!teacher) throw new ApiError(403, 'FORBIDDEN', '需要平台教师身份，请从查看作答/结果入口进入')
  return teacher.userId
}
export default async function adminBankRoutes(app: FastifyInstance) {
  const P = env.adminApiPrefix === '/' ? '' : env.adminApiPrefix
  app.get(`${P}/bank/stats`, async () => { requireAdmin(); return { bank: bankInfo(), stats: bankStats() } })
  app.get(`${P}/bank/import`, async () => { requireAdmin(); return { items: listJobs(20) } })
  app.post(`${P}/bank/import/preview`, async (request) => {
    const operator = requireAdmin()
    let buffer: Buffer | undefined
    let fileName: string | undefined
    let filePath: string | undefined
    let mode: string | undefined
    let strict = false
    if (String(request.headers['content-type'] || '').includes('multipart/form-data')) {
      const file = await request.file({ limits: { fileSize: env.bankMaxImportMb * 1024 * 1024 } })
      if (!file) throw new ApiError(400, 'BAD_REQUEST', '缺少 file 字段')
      buffer = await file.toBuffer()
      fileName = file.filename
      const fields = file.fields as Record<string, { value?: unknown } | undefined>
      mode = typeof fields.mode?.value === 'string' ? fields.mode.value : undefined
      strict = String(fields.strict?.value) === 'true'
    } else {
      const body = (request.body || {}) as { path?: string; mode?: string; strict?: boolean }
      filePath = body.path
      mode = body.mode
      strict = body.strict === true
    }
    const result = preview({ buffer, fileName, filePath, mode, strict, operator, ip: request.ip || null })
    return { ok: result.errors.length === 0, ...result }
  })
  app.post(`${P}/bank/import/commit`, async (request) => {
    const operator = requireAdmin()
    const body = (request.body || {}) as { job_id?: string; mode?: string; confirm?: boolean }
    if (!body.job_id) throw new ApiError(400, 'BAD_REQUEST', '缺少 job_id')
    return commit(body.job_id, String(body.mode || ''), body.confirm === true, operator)
  })
  app.get(`${P}/bank/import/:jobId`, async (request) => {
    requireAdmin()
    return getJob(String((request.params as { jobId: string }).jobId))
  })
  app.post(`${P}/bank/import/:jobId/rollback`, async (request) => {
    const operator = requireAdmin()
    const body = (request.body || {}) as { confirm?: boolean }
    return rollback(String((request.params as { jobId: string }).jobId), body.confirm === true, operator)
  })
}

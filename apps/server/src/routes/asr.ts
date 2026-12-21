import type { FastifyInstance } from 'fastify'
import { requireOwner } from '../owner'
import { modelQuota } from '../lib/rate-limit'
import { err } from '../lib/errors'
import { call } from '../gateway'
import { logger } from '../lib/logger'

/**
 * 语音输入（V4 §6.4）：录完再转，单段 ≤60s；音频不长期落盘，只回传文本。
 * 转写结果必须回到可编辑文本框，学生确认后才提交（与 ②b 同一原则）。
 */
export default async function asrRoutes(app: FastifyInstance) {
  app.post('/api/asr', async (req) => {
    const user = requireOwner(req)
    modelQuota.hit(user.account_id)
    const file = await req.file({ limits: { fileSize: 10 * 1024 * 1024 } })
    if (!file) throw err.badRequest('缺少音频文件', 'NO_FILE')
    const buf = await file.toBuffer()
    if (!buf.length) throw err.badRequest('音频为空', 'EMPTY_FILE')
    if (!file.mimetype.startsWith('audio/')) throw err.badRequest('只接受音频文件', 'BAD_MIME')

    const started = Date.now()
    const res = await call<{ text: string; mock?: boolean }>(
      'asr',
      { audio: buf, audioMime: file.mimetype, filename: file.filename || 'answer.webm' },
      [],
    )
    // 只记录元数据，不落音频内容（§6.4 / §10.1）
    logger.info({ user: user.user_id, bytes: buf.length, mime: file.mimetype, ms: Date.now() - started }, 'asr.transcribe')
    return {
      text: res.text,
      meta: { bytes: buf.length, mime: file.mimetype, duration_hint_ms: null, mock: Boolean(res.mock) },
    }
  })
}

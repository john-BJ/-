import fs from 'node:fs'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { env } from '../env'
import { ApiError } from '../lib/errors'

/**
 * 用户协议（下一迭代 A3）
 *
 * - 正文按版本存放为 markdown：<TERMS_DIR>/terms-<version>.md，便于法务改文本不改代码；
 * - 版本号变更后，登录接口会把 terms.accepted 置为 false，前端要求重新勾选；
 * - 未部署协议文本时显式 503，不用占位文本糊弄，避免"看起来同意了但没条款"。
 */
export default async function legalRoutes(app: FastifyInstance) {
  app.get('/api/legal/terms', async () => {
    const file = path.join(env.termsDir, `terms-${env.termsVersion}.md`)
    if (!fs.existsSync(file)) {
      throw new ApiError(
        503,
        'TERMS_NOT_DEPLOYED',
        '用户协议文本未部署，暂不接受登录',
        `请把协议放到 ${file}，或通过 TERMS_DIR / TERMS_VERSION 指定`,
      )
    }
    return {
      version: env.termsVersion,
      effective_at: env.termsEffectiveAt,
      operator: env.termsOperator || null,
      body_md: fs.readFileSync(file, 'utf8'),
    }
  })
}

import type { FastifyInstance } from 'fastify'
import { requireAccount } from '../owner'
import { repo } from '../store/db'
import {
  archiveProfile,
  createProfile,
  listProfilesView,
  profileView,
  renameProfile,
  restoreProfile,
  updateProfileByPatch,
} from '../profiles'
import { ApiError } from '../lib/errors'

/**
 * 学习档案接口（账号级鉴权；通过 account_id 归属校验保证跨账号 404）。
 * 请求头 X-Profile-Id 只影响业务数据请求，本组接口永远忽略它。
 */
export default async function profileRoutes(app: FastifyInstance) {
  app.get('/api/profiles', async (req) => {
    const account = requireAccount(req)
    const q = (req.query ?? {}) as { include_archived?: string }
    const includeArchived = q.include_archived === '1' || q.include_archived === 'true'
    return listProfilesView(account, includeArchived)
  })

  app.post('/api/profiles', async (req) => {
    const account = requireAccount(req)
    const { name } = (req.body ?? {}) as { name?: unknown }
    const rec = createProfile(account, name)
    await repo.settle()
    return { profile: profileView(rec) }
  })

  app.patch('/api/profiles/:profile_id', async (req) => {
    const account = requireAccount(req)
    const { profile_id } = req.params as { profile_id: string }
    const body = (req.body ?? {}) as { name?: unknown; archived?: unknown }
    if (body.name === undefined && body.archived === undefined) {
      throw new ApiError(400, 'MISSING_FIELDS', '缺少要修改的字段（name 或 archived）')
    }
    if (body.archived !== undefined && typeof body.archived !== 'boolean') {
      throw new ApiError(400, 'MISSING_FIELDS', 'archived 必须为布尔值')
    }
    let rec
    if (body.name !== undefined && body.archived === undefined) {
      rec = renameProfile(account, profile_id, body.name)
    } else if (body.archived === true && body.name === undefined) {
      rec = archiveProfile(account, profile_id)
    } else if (body.archived === false && body.name === undefined) {
      rec = restoreProfile(account, profile_id)
    } else {
      rec = updateProfileByPatch(account, profile_id, body)
    }
    await repo.settle()
    return { profile: profileView(rec) }
  })

  /** DELETE = 软归档非默认档案（可恢复） */
  app.delete('/api/profiles/:profile_id', async (req) => {
    const account = requireAccount(req)
    const { profile_id } = req.params as { profile_id: string }
    const rec = archiveProfile(account, profile_id)
    await repo.settle()
    return { ok: true, profile: profileView(rec) }
  })
}

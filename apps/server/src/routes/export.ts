import type { FastifyInstance } from 'fastify'
import { requireAccount, requireOwner } from '../owner'
import { repo, type LearnerProfileRec } from '../store/db'
import { ensureDefaultProfile, profileView } from '../profiles'
import type { PublicUser } from '../types'

const EXPORT_NOTE = '图片以 /api/images/<image_id>/sign 获取短时链接；本次导出不含追问原文与模型密钥。'

function accountInfo(account: PublicUser) {
  return { user_id: account.user_id, username: account.username, display_name: account.display_name }
}

function profileExportData(ownerId: string) {
  const gradings = repo.listGradings(ownerId, { limit: 10000 }).map((r) => {
    const g = repo.getGrading(r.task_id)
    return {
      ...r,
      result: g?.result ?? null,
      derivation: g?.derivation ?? [],
      created_at: g?.created_at ?? r.created_at,
    }
  })
  const schedules = repo.listSchedules(ownerId)
  return {
    gradings,
    copies: gradings
      .map((g) => repo.listCopyAttempts(ownerId, g.task_id))
      .flat()
      .map((c) => ({
        copy_id: c.copy_id,
        grade_task_id: c.grade_task_id,
        stem: c.stem,
        steps_count: c.steps_count,
        overall: c.grading?.overall ?? null,
        created_at: c.created_at,
      })),
    review: {
      // 只导出当前数据域到期队列，不含他人/其它档案的调度
      schedules: schedules.length ? schedules : [],
      attempts: gradings.flatMap((g) => repo.listAttempts(ownerId, g.task_id)),
    },
    feynman: gradings.flatMap((g) =>
      repo.listSessions(ownerId, g.task_id).map((s) => ({
        session: s,
        // 追问原文属于内部评分依据，不随导出外泄
        rounds: repo.listRounds(s.session_id).map((r) => ({ ...r, q_text: '' })),
      })),
    ),
  }
}

/**
 * 数据导出（F2）：
 * - 默认只导出当前学习档案，响应带 profile:{profile_id,name,is_default}，顶层 user 为账号信息；
 * - ?all=1 按账号导出全部档案（含已归档）→ { exported_at, version, user, profiles:[{profile,data}] }；
 * - 不导出追问原文与模型密钥；跨账号不可见。
 */
export default async function exportRoutes(app: FastifyInstance) {
  app.get('/api/export', async (req) => {
    const query = (req.query ?? {}) as { all?: string }
    const wantAll = query.all === '1' || query.all === 'true'
    if (wantAll) {
      const account = requireAccount(req)
      ensureDefaultProfile(account)
      const profiles: LearnerProfileRec[] = repo.listProfiles(account.user_id, true)
      return {
        exported_at: new Date().toISOString(),
        version: 1,
        user: accountInfo(account),
        profiles: profiles.map((p) => ({
          profile: profileView(p),
          data: profileExportData(p.owner_id),
        })),
        note: EXPORT_NOTE,
      }
    }
    const owner = requireOwner(req)
    const profile = repo.getProfile(owner.profile_id)
    return {
      exported_at: new Date().toISOString(),
      version: 1,
      user: accountInfo(owner.account),
      profile: profile
        ? { profile_id: profile.profile_id, name: profile.name, is_default: profile.is_default }
        : { profile_id: owner.profile_id, name: owner.display_name, is_default: owner.is_default_profile },
      ...profileExportData(owner.user_id),
      note: EXPORT_NOTE,
    }
  })
}

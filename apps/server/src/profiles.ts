import { repo, type LearnerProfileRec } from './store/db'
import { ApiError } from './lib/errors'
import { newId, nowIso } from './lib/util'
import type { PublicUser } from './types'

/**
 * 学习档案业务（不依赖 Fastify）：
 * - 默认档案零迁移：profile_id = owner_id = account_id；
 * - 新建档案：profile_id = owner_id = newId('pf')；
 * - 同账号最多 5 个未归档档案；名称 1–20 字（去首尾空白、连续空白合并）；同账号未归档不重名；
 * - 归档 = 软删可恢复；默认档案不可归档；
 * - 所有查询/修改均校验 account_id 归属，跨账号统一 404（不泄露存在性）。
 */

export const PROFILE_ACTIVE_LIMIT = 5

function normName(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/\s+/g, ' ')
  if (!s) throw new ApiError(400, 'PROFILE_NAME_INVALID', '档案名不能为空', '请输入 1–20 个字')
  if (Array.from(s).length > 20) throw new ApiError(400, 'PROFILE_NAME_INVALID', '档案名最多 20 个字', '请缩短后重试')
  return s
}

function notFound(): never {
  throw new ApiError(404, 'PROFILE_NOT_FOUND', '学习档案不存在')
}

export function profileView(p: LearnerProfileRec) {
  return {
    profile_id: p.profile_id,
    account_id: p.account_id,
    owner_id: p.owner_id,
    name: p.name,
    is_default: p.is_default,
    created_at: p.created_at,
    updated_at: p.updated_at,
    archived_at: p.archived_at,
  }
}

export function ensureDefaultProfile(account: PublicUser): LearnerProfileRec {
  return repo.ensureDefaultProfile(account)
}

export function defaultProfileOf(account: PublicUser): LearnerProfileRec {
  const p = repo.findDefaultProfile(account.user_id)
  if (p) return p
  return ensureDefaultProfile(account)
}

export function listProfilesView(account: PublicUser, includeArchived = false) {
  ensureDefaultProfile(account)
  const items = repo.listProfiles(account.user_id, includeArchived)
  const def = repo.findDefaultProfile(account.user_id)
  return {
    items: items.map(profileView),
    default_profile_id: def?.profile_id ?? account.user_id,
    active_limit: PROFILE_ACTIVE_LIMIT,
  }
}

export function profileExtras(account: PublicUser) {
  const view = listProfilesView(account, false)
  return { profiles: view.items, default_profile_id: view.default_profile_id }
}

/** 解析当前请求的档案：无 header → 默认档案；有 header → 必须归属当前账号且未归档，否则统一 404 */
export function resolveProfile(account: PublicUser, requestedId?: string | null): LearnerProfileRec {
  const def = defaultProfileOf(account)
  const pid = String(requestedId ?? '').trim()
  if (!pid) return def
  const p = repo.getProfile(pid)
  if (!p || p.account_id !== account.user_id || p.archived_at) notFound()
  return p
}

function assertNameAvailable(accountId: string, name: string, excludeId?: string) {
  const dup = repo
    .listProfiles(accountId, false)
    .some((p) => p.profile_id !== excludeId && p.name.trim() === name)
  if (dup) throw new ApiError(409, 'PROFILE_NAME_TAKEN', `已有同名档案「${name}」`, '请换一个名称')
}

export function createProfile(account: PublicUser, rawName: unknown): LearnerProfileRec {
  ensureDefaultProfile(account)
  const name = normName(rawName)
  if (repo.countActiveProfiles(account.user_id) >= PROFILE_ACTIVE_LIMIT) {
    throw new ApiError(
      409,
      'PROFILE_LIMIT_REACHED',
      `最多只能创建 ${PROFILE_ACTIVE_LIMIT} 个学习档案`,
      '可先归档不再使用的档案，再新建',
    )
  }
  assertNameAvailable(account.user_id, name)
  const now = nowIso()
  const id = newId('pf')
  const rec: LearnerProfileRec = {
    profile_id: id,
    account_id: account.user_id,
    owner_id: id,
    name,
    is_default: false,
    created_at: now,
    updated_at: now,
    archived_at: null,
  }
  repo.insertProfile(rec)
  return rec
}

function ownedProfile(account: PublicUser, profileId: string): LearnerProfileRec {
  const p = repo.getProfile(String(profileId ?? ''))
  if (!p || p.account_id !== account.user_id) notFound()
  return p
}

export function renameProfile(account: PublicUser, profileId: string, rawName: unknown): LearnerProfileRec {
  const p = ownedProfile(account, profileId)
  if (p.archived_at) notFound()
  const name = normName(rawName)
  if (name === p.name) return p
  assertNameAvailable(account.user_id, name, p.profile_id)
  return repo.updateProfile(p.profile_id, { name, updated_at: nowIso() })!
}

export function archiveProfile(account: PublicUser, profileId: string): LearnerProfileRec {
  const p = ownedProfile(account, profileId)
  if (p.is_default) {
    throw new ApiError(409, 'PROFILE_NOT_DELETABLE', '默认学习档案不能归档', '可以给它改名，但不能归档或删除')
  }
  if (p.archived_at) return p
  return repo.updateProfile(p.profile_id, { archived_at: nowIso(), updated_at: nowIso() })!
}

export function restoreProfile(account: PublicUser, profileId: string): LearnerProfileRec {
  const p = ownedProfile(account, profileId)
  if (!p.archived_at) return p
  if (repo.countActiveProfiles(account.user_id) >= PROFILE_ACTIVE_LIMIT) {
    throw new ApiError(
      409,
      'PROFILE_LIMIT_REACHED',
      `未归档档案已达上限 ${PROFILE_ACTIVE_LIMIT} 个`,
      '请先归档其他档案再恢复',
    )
  }
  assertNameAvailable(account.user_id, p.name, p.profile_id)
  return repo.updateProfile(p.profile_id, { archived_at: null, updated_at: nowIso() })!
}

export function updateProfileByPatch(
  account: PublicUser,
  profileId: string,
  patch: { name?: unknown; archived?: unknown },
): LearnerProfileRec {
  let cur = ownedProfile(account, profileId)
  if (patch.archived === true) cur = archiveProfile(account, profileId)
  else if (patch.archived === false) cur = restoreProfile(account, profileId)
  if (patch.name !== undefined) cur = renameProfile(account, profileId, patch.name)
  return repo.getProfile(cur.profile_id) ?? cur
}

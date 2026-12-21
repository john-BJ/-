import type { FastifyRequest } from 'fastify'
import { requireUser } from './auth'
import { defaultProfileOf, resolveProfile } from './profiles'
import type { LearnerProfileRec } from './store/db'
import type { PublicUser } from './types'

/**
 * 账号层 / 档案层鉴权：
 * - requireAccount(req)：账号级操作（登录、刷新、退出、协议、模型、导出全部档案），返回账号身份；
 * - requireOwner(req)：业务数据操作，解析当前学习档案后返回 OwnerPrincipal。
 *   · 无 X-Profile-Id → 默认档案（旧账号惰性 ensureDefaultProfile，旧客户端/旧脚本兼容）；
 *   · 有 X-Profile-Id → 必须归属当前账号且未归档，否则统一 404 PROFILE_NOT_FOUND；
 *   · 不会在校验失败时回退默认档案继续写。
 * - 不信任请求体里的 owner_id / user_id / profile_id；切换档案不需要换 token。
 */
export interface OwnerPrincipal extends PublicUser {
  /** 当前档案的数据归属 id（默认档案 = account_id；新档案 = profile_id） */
  user_id: string
  /** 学习档案显示名（PDF 封面 / 导出界面名） */
  display_name: string
  account_id: string
  profile_id: string
  is_default_profile: boolean
  email?: string
  account: PublicUser
}

export function requireAccount(req: FastifyRequest): PublicUser {
  return requireUser(req)
}

function headerProfileId(req: FastifyRequest): string | null {
  const raw = (req?.headers as any)?.['x-profile-id']
  const val = Array.isArray(raw) ? raw[0] : raw
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return trimmed || null
}

export function ownerFromProfile(account: PublicUser, profile: LearnerProfileRec): OwnerPrincipal {
  return {
    user_id: profile.owner_id,
    username: account.username,
    display_name: profile.name,
    account_id: account.user_id,
    profile_id: profile.profile_id,
    is_default_profile: profile.is_default,
    email: (account as any).email,
    account,
  }
}

export function requireOwner(req: FastifyRequest): OwnerPrincipal {
  const account = requireAccount(req)
  const pid = headerProfileId(req)
  const profile = pid ? resolveProfile(account, pid) : defaultProfileOf(account)
  return ownerFromProfile(account, profile)
}

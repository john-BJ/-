import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import type { FastifyRequest } from 'fastify'
import { env } from './env'
import { identityProvider, setIdentityProvider } from './identity'
import { jwtIdentityProvider } from './identity/jwt'
import { ApiError, err } from './lib/errors'
import { hashPassword, repo } from './store/db'
import { USERNAME_RE, usernameFormatError, usernameKey } from './lib/username'
import type { PublicUser } from './types'

/** access ≤30 分钟；退出/轮换靠 token_version 立即失效（BUG-10） */
const ACCESS_TTL_SEC = 30 * 60
const REFRESH_TTL_SEC = 30 * 24 * 3600
const PASSWORD_MIN = 6
const PASSWORD_MAX = 72

function publicUser(u: { user_id: string; username: string; display_name: string }): PublicUser {
  return { user_id: u.user_id, username: u.username, display_name: u.display_name }
}

function jtiHash(jti: string): string {
  return crypto.createHash('sha256').update(jti).digest('hex')
}

export function signTokens(user: PublicUser) {
  const tv = repo.tokenVersion(user.user_id)
  const jti = crypto.randomBytes(16).toString('hex')
  const access_token = jwt.sign(
    { sub: user.user_id, username: user.username, name: user.display_name, typ: 'access', tv },
    env.jwtSecret,
    { expiresIn: ACCESS_TTL_SEC },
  )
  const refresh_token = jwt.sign({ sub: user.user_id, typ: 'refresh', tv, jti }, env.jwtSecret, {
    expiresIn: REFRESH_TTL_SEC,
  })
  // 多设备并存：每个设备一条 jti 记录；轮换时只失效被用掉的那条
  repo.addRefreshJti(user.user_id, jtiHash(jti))
  return { access_token, refresh_token, expires_in: ACCESS_TTL_SEC, user }
}

function decode(token: string, typ: 'access' | 'refresh'): jwt.JwtPayload {
  let p: jwt.JwtPayload
  try {
    p = jwt.verify(token, env.jwtSecret) as jwt.JwtPayload
  } catch {
    throw err.unauthorized()
  }
  const sub = p.sub
  if (p.typ !== typ || typeof sub !== 'string') throw err.unauthorized()
  // 版本不一致：已退出登录或被强制下线
  if (Number(p.tv ?? 0) !== repo.tokenVersion(sub)) throw err.unauthorized()
  return p
}

/* ------------------------------ 用户协议同意 ------------------------------ */

export interface ConsentInput {
  terms_version?: string
  accepted?: boolean
}

export function termsState(userId: string) {
  const c = repo.getConsent(userId)
  return {
    version: env.termsVersion,
    accepted: c.version === env.termsVersion,
    accepted_version: c.version,
    accepted_at: c.at,
    operator: env.termsOperator || null,
    url: '/api/legal/terms',
  }
}

/** 勾选同意：版本必须与当前一致；返回最新协议状态 */
export function acceptTerms(userId: string, input: ConsentInput) {
  if (!input?.accepted) throw err.badRequest('请先阅读并勾选同意用户协议', 'TERMS_REQUIRED')
  if (String(input.terms_version ?? '') !== env.termsVersion) {
    throw new ApiError(409, 'TERMS_VERSION_MISMATCH', '协议已更新，请重新阅读后勾选', '刷新页面获取最新协议')
  }
  repo.setConsent(userId, env.termsVersion)
  return termsState(userId)
}

/** 账户名校验（注册用）：不合法直接 400，带可读原因 */
export function assertUsernameInput(username: string): string {
  const uname = String(username ?? '').trim()
  const problem = usernameFormatError(uname)
  if (problem) {
    if (!uname) throw err.badRequest('请输入账户名', 'USERNAME_REQUIRED')
    throw err.badRequest(`账户名不合规：${problem}（需为 6–15 位中文、字母、数字或下划线）`, 'INVALID_USERNAME')
  }
  return uname
}

/** 账户名可用性检测（注册页输入后自动调用；不暴露其它用户信息） */
export function usernameAvailability(username: string): {
  username: string
  valid: boolean
  available: boolean
  reason: string | null
} {
  const uname = String(username ?? '').trim()
  const problem = usernameFormatError(uname)
  if (problem) {
    return { username: uname, valid: false, available: false, reason: problem }
  }
  const taken = repo.usernameTaken(usernameKey(uname))
  return {
    username: uname,
    valid: true,
    available: !taken,
    reason: taken ? '该账户名已被占用，请换一个' : null,
  }
}

/** 登录：仅账户名 + 密码（忽略大小写）；兼容旧邮箱账号输入历史邮箱兜底，不要求邮箱 */
export function login(username: string, password: string, consent?: ConsentInput) {
  const name = String(username ?? '').trim()
  const user = repo.findUserByUsername(name) ?? repo.findUserByEmail(name)
  if (!user || hashPassword(String(password ?? ''), user.password_salt) !== user.password_hash) {
    throw new ApiError(401, 'BAD_CREDENTIALS', '账户名或密码不正确')
  }
  if (consent?.accepted) acceptTerms(user.user_id, consent)
  const tokens = signTokens(publicUser(user))
  return { ...tokens, terms: termsState(user.user_id) }
}

export function assertRegisterInput(username: string, password: string, confirmPassword: string, displayName: string) {
  assertUsernameInput(username)
  const pwd = String(password ?? '')
  const name = String(displayName ?? '').trim()
  if (pwd.length < PASSWORD_MIN) throw err.badRequest('密码至少 6 位', 'WEAK_PASSWORD')
  if (pwd.length > PASSWORD_MAX) throw err.badRequest('密码最多 72 位', 'PASSWORD_TOO_LONG')
  if (pwd !== String(confirmPassword ?? '')) throw err.badRequest('两次输入的密码不一致', 'PASSWORD_MISMATCH')
  if (name.length > 20) throw err.badRequest('昵称最多 20 个字', 'BAD_NAME')
}

export function register(
  username: string,
  password: string,
  confirmPassword: string,
  displayName: string,
  consent?: ConsentInput,
) {
  const uname = assertUsernameInput(username)
  const name = String(displayName ?? '').trim()
  const pwd = String(password ?? '')

  assertRegisterInput(uname, pwd, confirmPassword, name)
  // 账户名已被占用：明确 409（注册页已自动查重，这里兜并发抢占）
  if (repo.usernameTaken(uname)) {
    throw new ApiError(409, 'USERNAME_TAKEN', '该账户名已被占用，请换一个')
  }
  // 注册需同一请求带上"已阅读并同意"（未带则按旧兼容放行但记录由前端保证；带了必须为同意且版本一致）
  if (consent && !consent.accepted) {
    throw err.badRequest('请先阅读并勾选同意用户协议', 'TERMS_REQUIRED')
  }
  if (consent && String(consent.terms_version ?? '') !== env.termsVersion) {
    throw new ApiError(409, 'TERMS_VERSION_MISMATCH', '协议已更新，请重新阅读后勾选', '刷新页面获取最新协议')
  }

  const created = repo.createUser({ username: uname, display_name: name, password: pwd })
  // 新账号首次创建即初始化默认学习档案（profile_id = owner_id = account_id）
  repo.ensureDefaultProfile(created)
  if (consent?.accepted) repo.setConsent(created.user_id, env.termsVersion)
  return { ok: true, username: created.username, message: '注册成功，请使用该账户名登录' }
}

export function refresh(refreshToken: string) {
  const p = decode(refreshToken, 'refresh')
  const sub = String(p.sub)
  const jti = String(p.jti ?? '')
  if (!jti || !repo.hasRefreshJti(sub, jtiHash(jti))) throw err.unauthorized()
  const user = repo.findUserById(sub)
  if (!user) throw err.unauthorized()
  // 轮换：先吊销本条，再签发新的（其它设备不受影响）
  repo.removeRefreshJti(sub, jtiHash(jti))
  return signTokens(publicUser(user))
}

/**
 * 退出登录：
 * - 带 refresh_token → 只吊销该设备，其它设备继续可用；
 * - 不带 → 递增 token_version，所有设备立即失效（兼容旧客户端与"全端下线"语义）。
 */
export function logout(userId: string, refreshToken?: string) {
  if (refreshToken) {
    try {
      const p = jwt.verify(refreshToken, env.jwtSecret) as jwt.JwtPayload
      if (p.typ === 'refresh' && String(p.sub) === userId && p.jti) {
        repo.removeRefreshJti(userId, jtiHash(String(p.jti)))
        return { ok: true, scope: 'device' }
      }
    } catch {
      /* 令牌损坏按全端下线处理 */
    }
  }
  repo.bumpTokenVersion(userId)
  return { ok: true, scope: 'all' }
}

/**
 * 身份入口：具体实现由 IdentityProvider 决定。
 * 独立站走 JWT，rdfz 集成仓改为宿主注入；业务路由不直接读 token，换认证方式无需改动。
 */
export function requireUser(req: FastifyRequest): PublicUser {
  const user = identityProvider().resolve(req)
  if (!user) throw err.unauthorized()
  return user
}

// 独立站默认实现；rdfz 集成仓在启动时替换为 HostIdentityProvider
setIdentityProvider(jwtIdentityProvider)

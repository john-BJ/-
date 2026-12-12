import crypto from 'node:crypto'
import jwt from 'jsonwebtoken'
import type { FastifyRequest } from 'fastify'
import { env } from './env'
import { ApiError, err } from './lib/errors'
import { hashPassword, repo } from './store/db'
import type { PublicUser } from './types'

/** access ≤30 分钟；退出/轮换靠 token_version 立即失效（BUG-10） */
const ACCESS_TTL_SEC = 30 * 60
const REFRESH_TTL_SEC = 30 * 24 * 3600
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

function publicUser(u: { user_id: string; email: string; display_name: string }): PublicUser {
  return { user_id: u.user_id, email: u.email, display_name: u.display_name }
}

function jtiHash(jti: string): string {
  return crypto.createHash('sha256').update(jti).digest('hex')
}

export function signTokens(user: PublicUser) {
  const tv = repo.tokenVersion(user.user_id)
  const jti = crypto.randomBytes(16).toString('hex')
  const access_token = jwt.sign(
    { sub: user.user_id, email: user.email, name: user.display_name, typ: 'access', tv },
    env.jwtSecret,
    { expiresIn: ACCESS_TTL_SEC },
  )
  const refresh_token = jwt.sign({ sub: user.user_id, typ: 'refresh', tv, jti }, env.jwtSecret, {
    expiresIn: REFRESH_TTL_SEC,
  })
  // 只保存 jti 哈希：旧 refresh 轮换后立即失效
  repo.setRefreshJti(user.user_id, jtiHash(jti))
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

export function login(email: string, password: string) {
  const user = repo.findUserByEmail(email)
  if (!user || hashPassword(password, user.password_salt) !== user.password_hash) {
    throw new ApiError(401, 'BAD_CREDENTIALS', '邮箱或密码不正确')
  }
  return signTokens(publicUser(user))
}

export function assertRegisterInput(email: string, password: string, displayName: string) {
  const mail = String(email ?? '').trim()
  const name = String(displayName ?? '').trim()
  const pwd = String(password ?? '')
  if (!EMAIL_RE.test(mail)) throw err.badRequest('请输入有效的邮箱地址', 'BAD_EMAIL')
  if (pwd.length < 6) throw err.badRequest('密码至少 6 位', 'WEAK_PASSWORD')
  if (name.length > 20) throw err.badRequest('昵称最多 20 个字', 'BAD_NAME')
}

export function register(email: string, password: string, displayName: string) {
  const mail = String(email ?? '').trim()
  const name = String(displayName ?? '').trim()
  const pwd = String(password ?? '')

  assertRegisterInput(mail, pwd, name)

  // 已注册与未注册返回同一响应体，避免邮箱枚举；两种情况都由前端引导去登录（BUG-11）
  if (!repo.findUserByEmail(mail)) {
    repo.createUser({ email: mail, display_name: name, password: pwd })
  }
  return { pending: true, message: '注册请求已受理，请使用该邮箱登录' }
}

export function refresh(refreshToken: string) {
  const p = decode(refreshToken, 'refresh')
  const sub = String(p.sub)
  const stored = repo.getRefreshJti(sub)
  if (!stored || !p.jti || jtiHash(String(p.jti)) !== stored) throw err.unauthorized()
  const user = repo.findUserById(sub)
  if (!user) throw err.unauthorized()
  return signTokens(publicUser(user))
}

/** 退出登录：递增版本，已签发的 access 与 refresh 全部失效 */
export function logout(userId: string) {
  repo.bumpTokenVersion(userId)
  return { ok: true }
}

/** 只接受 Authorization: Bearer；不再支持 ?token=（BUG-09） */
export function requireUser(req: FastifyRequest): PublicUser {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) throw err.unauthorized()
  const token = header.slice(7)
  const p = decode(token, 'access')
  const user = repo.findUserById(String(p.sub))
  if (!user) throw err.unauthorized()
  return publicUser(user)
}

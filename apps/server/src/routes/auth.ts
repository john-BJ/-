import type { FastifyInstance } from 'fastify'
import {
  acceptTerms,
  assertRegisterInput,
  login,
  logout,
  refresh,
  register,
  requireUser,
  termsState,
  usernameAvailability,
  type ConsentInput,
} from '../auth'
import { err } from '../lib/errors'
import { loginBurst, loginHourly, loginIpLimiter, registerLimiter } from '../lib/rate-limit'
import { profileExtras } from '../profiles'

type Body = {
  /** 账户名（登录/注册唯一标识；不再使用邮箱） */
  username?: string
  password?: string
  /** 注册时第二次输入的密码 */
  confirm_password?: string
  display_name?: string
  refresh_token?: string
  consent?: ConsentInput
  terms_version?: string
  accepted?: boolean
}

export default async function authRoutes(app: FastifyInstance) {
  /** 注册页自动查重：账户名是否可用（不暴露其他账号信息） */
  app.get('/api/auth/username-available', async (req) => {
    const { username } = (req.query ?? {}) as { username?: string }
    return usernameAvailability(String(username ?? ''))
  })

  app.post('/api/auth/register', async (req) => {
    const { username, password, confirm_password, display_name, consent, terms_version, accepted } =
      (req.body ?? {}) as Body
    if (!username || !password || !confirm_password) {
      throw err.badRequest('请填写账户名、密码和确认密码', 'MISSING_FIELDS')
    }
    // 先校验格式/两次密码一致再计限流：无效输入不消耗配额，也不会把 400 变成 429
    assertRegisterInput(username, password, confirm_password, display_name ?? '')
    registerLimiter.hit(req.ip)
    const c: ConsentInput | undefined =
      consent ?? (terms_version ? { terms_version, accepted: Boolean(accepted) } : undefined)
    return register(username, password, confirm_password, display_name ?? '', c)
  })

  app.post('/api/auth/login', async (req) => {
    const { username, password, consent, terms_version, accepted } = (req.body ?? {}) as Body
    if (!username || !password) throw err.badRequest('缺少账户名或密码', 'MISSING_FIELDS')
    const key = String(username).trim().toLowerCase()
    loginHourly.check(key)
    loginBurst.hit(key)
    loginIpLimiter.hit(req.ip)
    const c: ConsentInput | undefined =
      consent ?? (terms_version ? { terms_version, accepted: Boolean(accepted) } : undefined)
    try {
      const out = login(String(username), String(password), c)
      loginHourly.reset(key)
      return { ...out, ...profileExtras(out.user) }
    } catch (e) {
      loginBurst.fail(key)
      loginHourly.fail(key)
      throw e
    }
  })

  /** 登录后补勾同意（协议版本升级时用）：记录版本与时间，供审计 */
  app.post('/api/auth/consent', async (req) => {
    const user = requireUser(req)
    const { terms_version, accepted } = (req.body ?? {}) as Body
    return { ok: true, terms: acceptTerms(user.user_id, { terms_version, accepted: Boolean(accepted) }) }
  })

  app.post('/api/auth/refresh', async (req) => {
    const { refresh_token } = (req.body ?? {}) as { refresh_token?: string }
    if (!refresh_token) throw err.badRequest('缺少 refresh_token', 'MISSING_FIELDS')
    return refresh(refresh_token)
  })

  app.post('/api/auth/logout', async (req) => {
    const user = requireUser(req)
    const { refresh_token } = (req.body ?? {}) as { refresh_token?: string }
    return logout(user.user_id, refresh_token)
  })

  app.get('/api/auth/me', async (req) => {
    const user = requireUser(req)
    return { user, terms: termsState(user.user_id), ...profileExtras(user) }
  })
}

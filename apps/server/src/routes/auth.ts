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
  type ConsentInput,
} from '../auth'
import { err } from '../lib/errors'
import { loginBurst, loginHourly, loginIpLimiter, registerLimiter } from '../lib/rate-limit'

type Body = {
  email?: string
  password?: string
  display_name?: string
  refresh_token?: string
  consent?: ConsentInput
  terms_version?: string
  accepted?: boolean
}

export default async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', async (req) => {
    const { email, password, display_name, consent, terms_version, accepted } = (req.body ?? {}) as Body
    if (!email || !password) throw err.badRequest('缺少邮箱或密码', 'MISSING_FIELDS')
    // 先校验格式再计限流：无效输入不消耗配额，也不会把 400 变成 429
    assertRegisterInput(email, password, display_name ?? '')
    registerLimiter.hit(req.ip)
    const c: ConsentInput | undefined = consent ?? (terms_version ? { terms_version, accepted: Boolean(accepted) } : undefined)
    return register(email, password, display_name ?? '', c)
  })

  app.post('/api/auth/login', async (req) => {
    const { email, password, consent, terms_version, accepted } = (req.body ?? {}) as Body
    if (!email || !password) throw err.badRequest('缺少邮箱或密码', 'MISSING_FIELDS')
    const key = String(email).toLowerCase()
    loginHourly.check(key)
    loginBurst.hit(key)
    loginIpLimiter.hit(req.ip)
    const c: ConsentInput | undefined = consent ?? (terms_version ? { terms_version, accepted: Boolean(accepted) } : undefined)
    try {
      const out = login(String(email), String(password), c)
      loginHourly.reset(key)
      return out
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
    return { user, terms: termsState(user.user_id) }
  })
}

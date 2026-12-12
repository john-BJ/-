import type { FastifyInstance } from 'fastify'
import { assertRegisterInput, login, logout, refresh, register, requireUser } from '../auth'
import { err } from '../lib/errors'
import { loginBurst, loginHourly, loginIpLimiter, registerLimiter } from '../lib/rate-limit'

export default async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', async (req) => {
    const { email, password, display_name } = (req.body ?? {}) as {
      email?: string
      password?: string
      display_name?: string
    }
    if (!email || !password) throw err.badRequest('缺少邮箱或密码', 'MISSING_FIELDS')
    // 先校验格式再计限流：无效输入不消耗配额，也不会把 400 变成 429
    assertRegisterInput(email, password, display_name ?? '')
    registerLimiter.hit(req.ip)
    return register(email, password, display_name ?? '')
  })

  app.post('/api/auth/login', async (req) => {
    const { email, password } = (req.body ?? {}) as { email?: string; password?: string }
    if (!email || !password) throw err.badRequest('缺少邮箱或密码', 'MISSING_FIELDS')
    const key = String(email).toLowerCase()
    loginHourly.check(key)
    loginBurst.hit(key)
    loginIpLimiter.hit(req.ip)
    try {
      const out = login(String(email), String(password))
      loginHourly.reset(key)
      return out
    } catch (e) {
      loginBurst.fail(key)
      loginHourly.fail(key)
      throw e
    }
  })

  app.post('/api/auth/refresh', async (req) => {
    const { refresh_token } = (req.body ?? {}) as { refresh_token?: string }
    if (!refresh_token) throw err.badRequest('缺少 refresh_token', 'MISSING_FIELDS')
    return refresh(refresh_token)
  })

  app.post('/api/auth/logout', async (req) => {
    const user = requireUser(req)
    return logout(user.user_id)
  })

  app.get('/api/auth/me', async (req) => ({ user: requireUser(req) }))
}

import type { FastifyInstance } from 'fastify'
import { acceptTerms, requireUser, termsState } from '../auth'

export default async function authRoutes(app: FastifyInstance) {
  app.get('/api/auth/me', async (request) => {
    const user = requireUser(request)
    return { user, terms: termsState(user.user_id) }
  })
  app.post('/api/auth/consent', async (request) => {
    const user = requireUser(request)
    const body = (request.body || {}) as { terms_version?: string; accepted?: boolean }
    return { ok: true, terms: acceptTerms(user.user_id, { terms_version: body.terms_version, accepted: body.accepted === true }) }
  })
}

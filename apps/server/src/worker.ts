import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import { env } from './env'
import { repo } from './store/db'
import { setIdentityProvider } from './identity'
import { ApiError } from './lib/errors'
import { currentRequest, currentDataRoot, hostRequest, type LessonContext, type ModelInput } from './host-context'
import authRoutes from './routes/auth'
import metaRoutes from './routes/meta'
import flowRoutes from './routes/flow'
import recordRoutes from './routes/records'
import modelRoutes from './routes/models'
import reviewRoutes from './routes/review'
import feynmanRoutes from './routes/feynman'
import ledgerRoutes from './routes/ledger'
import adminBankRoutes from './routes/admin-bank'
import legalRoutes from './routes/legal'
import exportRoutes from './routes/export'
import pdfRoutes from './routes/pdf'

const app = Fastify({ bodyLimit: 16 * 1024 * 1024 })
await app.register(multipart, { limits: { fileSize: env.bankMaxImportMb * 1024 * 1024, files: 1 } })
setIdentityProvider({
  name: 'rdfz',
  resolve() {
    const { context, signal } = currentRequest()
    signal.throwIfAborted()
    currentDataRoot()
    const student = context.student
    if (!student) return null
    const id = 'rdfz_' + crypto.createHash('sha256').update(JSON.stringify([student.schoolId, student.kind, student.studentId])).digest('hex')
    let user = repo.findUserById(id)
    if (!user) user = repo.createUser({ user_id: id, email: id + '@platform.invalid', display_name: student.name, password: crypto.randomBytes(48).toString('hex') })
    return { user_id: id, email: '', display_name: student.name }
  },
})
app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ApiError) {
    if (error.retryAfter) reply.header('retry-after', String(error.retryAfter))
    return reply.code(error.status).send({ error: { code: error.code, message: error.message, hint: error.hint || null } })
  }
  return reply.code(error.statusCode || 500).send({ error: { code: 'INTERNAL', message: '本次处理失败，请重试' } })
})
for (const route of [authRoutes, metaRoutes, flowRoutes, recordRoutes, modelRoutes, reviewRoutes, feynmanRoutes, ledgerRoutes, adminBankRoutes, legalRoutes, exportRoutes, pdfRoutes]) await app.register(route)
app.post('/api/asr', async (_request, reply) => reply.code(501).send({ error: { code: 'ASR_UNAVAILABLE', message: '平台未提供语音转写，请使用文字作答' } }))
app.get('/api/figures/:name', async (request, reply) => {
  const context = currentRequest().context
  currentDataRoot()
  if (!context.student && !context.teacher) return reply.code(401).send()
  const name = String((request.params as { name: string }).name)
  if (!name || path.basename(name) !== name || name.startsWith('.')) return reply.code(400).send()
  const file = path.join(env.bankFiguresDir, name)
  if (!fs.existsSync(file)) return reply.code(404).send()
  const type = name.endsWith('.svg') ? 'image/svg+xml' : name.endsWith('.png') ? 'image/png' : 'image/jpeg'
  return reply.type(type).header('cache-control', 'private, no-store').send(fs.createReadStream(file))
})
await app.ready()

interface Incoming {
  type: 'request'
  id: string
  context: LessonContext
  method: string
  url: string
  headers: Record<string, string>
  body: string
}
const controllers = new Map<string, AbortController>()
const calls = new Map<string, { resolve(value: { content: string }): void; reject(error: Error): void }>()
const send = (value: unknown) => { if (process.connected) process.send?.(value) }
function completion(id: string, input: ModelInput): Promise<{ content: string }> {
  const signal = currentRequest().signal
  signal.throwIfAborted()
  const callId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const abort = () => { calls.delete(callId); reject(new Error('application_request_cancelled')) }
    const finish = () => signal.removeEventListener('abort', abort)
    calls.set(callId, { resolve(value) { finish(); resolve(value) }, reject(error) { finish(); reject(error) } })
    signal.addEventListener('abort', abort, { once: true })
    const { signal: ignored, ...payload } = input
    void ignored
    send({ type: 'model', id, callId, input: payload })
  })
}
function method(value: string): 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' {
  switch (value) {
    case 'GET': case 'HEAD': case 'POST': case 'PUT': case 'PATCH': case 'DELETE': case 'OPTIONS': return value
    default: throw new Error('method_not_allowed')
  }
}
async function dispatch(message: Incoming) {
  const controller = new AbortController()
  controllers.set(message.id, controller)
  const tasks = new Set<Promise<void>>()
  try {
    await hostRequest.run({ id: message.id, context: message.context, signal: controller.signal, tasks, runtimeServices: { chatCompletion: (input) => completion(message.id, input) } }, async () => {
      currentDataRoot()
      const headers = { ...message.headers }
      delete headers.authorization
      delete headers['x-rdfz-application-context']
      delete headers['x-rdfz-application-token']
      delete headers['content-length']
      const result = await app.inject({ method: method(message.method), url: message.url, headers, payload: message.body ? Buffer.from(message.body, 'base64') : undefined })
      while (tasks.size) await Promise.all([...tasks])
      await repo.settle()
      const outputHeaders: Record<string, string> = {}
      for (const [key, value] of Object.entries(result.headers)) if (value !== undefined) outputHeaders[key] = Array.isArray(value) ? value.join(', ') : String(value)
      send({ type: 'response', id: message.id, status: result.statusCode, headers: outputHeaders, body: result.rawPayload.toString('base64') })
    })
  } catch {
    send({ type: 'response', id: message.id, status: 503, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: { code: 'APPLICATION_UNAVAILABLE', message: '本次处理未完成，请重试' } })).toString('base64') })
  } finally { controllers.delete(message.id) }
}
let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  for (const controller of controllers.values()) controller.abort()
  for (const call of calls.values()) call.reject(new Error('application_request_cancelled'))
  calls.clear()
  await app.close().catch(() => undefined)
  repo.close()
  process.exit(0)
}
process.on('message', (message: Incoming | { type: 'cancel'; id: string } | { type: 'shutdown' } | { type: 'model-result'; callId: string; value?: { content: string }; error?: string }) => {
  if (message.type === 'request') { void dispatch(message); return }
  if (message.type === 'cancel') { controllers.get(message.id)?.abort(); return }
  if (message.type === 'shutdown') { void shutdown(); return }
  const call = calls.get(message.callId)
  calls.delete(message.callId)
  if (!call) return
  if (message.error || !message.value) call.reject(new Error(message.error || 'MODEL_EMPTY_OUTPUT'))
  else call.resolve(message.value)
})
process.on('disconnect', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
send({ type: 'ready' })

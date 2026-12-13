import { fork, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { LessonContext, ModelInput, RuntimeServices } from './host-context'

process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex')
process.env.PROVIDER_MODE = 'live'
process.env.BASE_PATH = '/'
const require = createRequire(import.meta.url)
interface Dispatch {
  request: Request
  context: LessonContext
  pathSegments: string[]
  runtimeServices: RuntimeServices
}
const { startLessonApplication }: { startLessonApplication(handler: (input: Dispatch) => Promise<Response>): void } = require('../runtime.cjs')
const publicAppPromise = (async () => {
  const [{ default: Fastify }, { default: meta }, { default: legal }] = await Promise.all([
    import('fastify'), import('./routes/meta'), import('./routes/legal'),
  ])
  const app = Fastify()
  await app.register(meta)
  await app.register(legal)
  await app.ready()
  return app
})()
interface ReplyMessage { type: 'response'; id: string; status: number; headers: Record<string, string>; body: string }
interface ModelMessage { type: 'model'; id: string; callId: string; input: Omit<ModelInput, 'signal'> }
interface Pending {
  resolve(value: ReplyMessage): void
  reject(error: Error): void
  services: RuntimeServices
  signal: AbortSignal
  abort(): void
}
interface WorkerState { child: ChildProcess; pending: Map<string, Pending>; ready: Promise<void> }
const workers = new Map<string, Promise<WorkerState>>()
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } })
const errorResponse = (status: number, code: string, message: string) => json({ error: { code, message } }, status)

async function scopeWorker(root: string): Promise<WorkerState> {
  const existing = workers.get(root)
  if (existing) return existing
  const creating = (async () => {
    const bankDir = path.join(root, 'rdfz-bank')
    fs.mkdirSync(bankDir, { recursive: true })
    const bankFile = path.join(bankDir, 'questions.json')
    try {
      fs.copyFileSync(fileURLToPath(new URL('../assets/bank/questions.json', import.meta.url)), bankFile, fs.constants.COPYFILE_EXCL)
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
    }
    const child = fork(fileURLToPath(new URL('./worker.js', import.meta.url)), [], {
      env: {
        ...process.env,
        DATA_DIR: root,
        JWT_SECRET: crypto.randomBytes(48).toString('hex'),
        BASE_PATH: '/',
        PROVIDER_MODE: 'live',
        BANK_FILE: bankFile,
        BANK_BACKUP_DIR: path.join(bankDir, 'backups'),
        BANK_IMPORT_DIR: path.join(bankDir, 'inbox'),
        BANK_JOB_DIR: bankDir,
        BANK_FIGURES_DIR: path.join(bankDir, 'figures'),
      },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    const pending = new Map<string, Pending>()
    let readyResolve!: () => void
    let readyReject!: (error: Error) => void
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject })
    const state: WorkerState = { child, pending, ready }
    child.on('message', (message: ReplyMessage | ModelMessage | { type: 'ready' }) => {
      if (message.type === 'ready') { readyResolve(); return }
      const request = pending.get(message.id)
      if (message.type === 'response') {
        if (request) { pending.delete(message.id); request.signal.removeEventListener('abort', request.abort); request.resolve(message) }
        return
      }
      if (message.type === 'model') {
        if (!request || request.signal.aborted) {
          child.send({ type: 'model-result', callId: message.callId, error: 'application_request_cancelled' })
          return
        }
        void request.services.chatCompletion({ ...message.input, signal: request.signal }).then(
          (value) => { if (child.connected) child.send({ type: 'model-result', callId: message.callId, value }) },
          (error: unknown) => { if (child.connected) child.send({ type: 'model-result', callId: message.callId, error: error instanceof Error ? error.message : String(error) }) },
        )
      }
    })
    const failed = (error: Error) => {
      readyReject(error)
      workers.delete(root)
      for (const request of pending.values()) {
        request.signal.removeEventListener('abort', request.abort)
        request.reject(error)
      }
      pending.clear()
    }
    child.on('error', failed)
    child.on('exit', () => failed(new Error('业务进程已退出，请重试')))
    await ready
    return state
  })()
  workers.set(root, creating)
  creating.catch(() => { if (workers.get(root) === creating) workers.delete(root) })
  return creating
}

startLessonApplication(async ({ request, context, runtimeServices, pathSegments }) => {
  const apiPath = '/' + pathSegments.join('/')
  const url = new URL(request.url)
  if (request.method === 'GET' && apiPath === '/api/health') return json({ ok: true })
  const publicPath = apiPath === '/api/meta' || apiPath.startsWith('/api/bank/') || apiPath === '/api/legal/terms'
  if (!context.student && !context.teacher) {
    if (request.method === 'GET' && publicPath) {
      const app = await publicAppPromise
      const result = await app.inject({ method: 'GET', url: apiPath + url.search })
      return new Response(new Uint8Array(result.rawPayload), { status: result.statusCode, headers: { 'content-type': String(result.headers['content-type'] || 'application/json'), 'cache-control': 'private, no-store' } })
    }
    return errorResponse(401, 'UNAUTHORIZED', '请先点击学生登录，再继续本次操作')
  }
  if (!context.dataScope?.dataRoot) return errorResponse(409, 'DATA_SCOPE_REQUIRED', '请在平台选定课件使用班级')
  if (apiPath.startsWith('/api/admin/') && !context.teacher) return errorResponse(403, 'FORBIDDEN', '需要平台教师身份')
  if (apiPath === '/api/auth/login' || apiPath === '/api/auth/register' || apiPath === '/api/auth/refresh' || apiPath === '/api/auth/logout') {
    return errorResponse(405, 'HOST_IDENTITY_REQUIRED', '请通过平台身份选择框登录、切换或退出')
  }
  try {
    const state = await scopeWorker(context.dataScope.dataRoot)
    request.signal.throwIfAborted()
    const body = ['GET', 'HEAD'].includes(request.method) ? '' : Buffer.from(await request.arrayBuffer()).toString('base64')
    const id = crypto.randomUUID()
    const result = await new Promise<ReplyMessage>((resolve, reject) => {
      const abort = () => {
        state.pending.delete(id)
        if (state.child.connected) state.child.send({ type: 'cancel', id })
        reject(new Error('application_request_cancelled'))
      }
      state.pending.set(id, { resolve, reject, services: runtimeServices, signal: request.signal, abort })
      request.signal.addEventListener('abort', abort, { once: true })
      if (request.signal.aborted) { abort(); return }
      state.child.send({ type: 'request', id, context, method: request.method, url: apiPath + url.search, headers: Object.fromEntries(request.headers), body }, (error) => {
        if (error) { state.pending.delete(id); request.signal.removeEventListener('abort', abort); reject(error) }
      })
    })
    const headers = new Headers(result.headers)
    headers.delete('content-length')
    headers.delete('x-frame-options')
    headers.set('cache-control', 'private, no-store')
    return new Response(request.method === 'HEAD' || result.status === 204 || result.status === 304 ? null : new Uint8Array(Buffer.from(result.body, 'base64')), { status: result.status, headers })
  } catch (error) {
    console.error('lesson request failed', error instanceof Error ? error.message : 'unknown')
    return errorResponse(503, 'APPLICATION_UNAVAILABLE', '本次处理未完成，请稍后重试')
  }
})
process.on('SIGTERM', () => {
  for (const worker of workers.values()) void worker.then(({ child }) => { if (child.connected) child.send({ type: 'shutdown' }) }).catch(() => undefined)
})

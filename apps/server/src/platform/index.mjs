import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'
import runtime from '../../../../rdfz-runtime/server.cjs'
import { SAMPLES } from '../bank/samples'
import { QUESTIONS } from '../bank/questions'
import { GRAPHS } from '../bank/graph'
import { ERROR_LABELS } from '../types'
import { platformUser } from './request'

const { startLessonApplication, withLessonRequest } = runtime
const scopes = new Map()
const json = (value, status = 200) => Response.json(value, {
  status,
  headers: { 'cache-control': 'private, no-store' },
})
const modelMetadata = {
  mode: 'live',
  provider: '宿主模型服务',
  models: { ocr: 'platform', vision: 'platform', reason: 'platform', feynman: 'platform', asr: 'disabled' },
}

function closeScope(root, scope) {
  if (scope.pending.size || scopes.get(root) !== scope) return
  scopes.delete(root)
  clearTimeout(scope.timer)
  scope.worker.postMessage({ type: 'close' })
}

function scopeFor(root) {
  let scope = scopes.get(root)
  if (scope) {
    clearTimeout(scope.timer)
    return scope
  }
  const worker = new Worker(new URL('./scope.mjs', import.meta.url), { workerData: { dataRoot: root } })
  scope = { worker, pending: new Map(), timer: null }
  scopes.set(root, scope)
  worker.on('message', async (message) => {
    const pending = scope.pending.get(message.requestId)
    if (message.type === 'model') {
      if (!pending || pending.signal.aborted) {
        worker.postMessage({ type: 'model-result', callId: message.callId, error: 'application_request_cancelled' })
        return
      }
      try {
        const value = await withLessonRequest(root, pending.signal, () =>
          pending.runtimeServices.chatCompletion({ ...message.input, signal: pending.signal }),
        )
        if (scope.pending.has(message.requestId) && !pending.signal.aborted) {
          worker.postMessage({ type: 'model-result', callId: message.callId, value })
        }
      } catch (error) {
        worker.postMessage({ type: 'model-result', callId: message.callId, error: error instanceof Error ? error.message : 'model_failed' })
      }
      return
    }
    if (message.type !== 'response' || !pending) return
    scope.pending.delete(message.requestId)
    pending.cleanup()
    const headers = new Headers()
    for (const [name, value] of Object.entries(message.headers ?? {})) {
      if (value != null && name.toLowerCase() !== 'content-length') {
        headers.set(name, Array.isArray(value) ? value.join(', ') : String(value))
      }
    }
    headers.set('cache-control', 'private, no-store')
    pending.resolve(new Response(message.body?.length ? message.body : null, { status: message.status, headers }))
    if (!scope.pending.size) scope.timer = setTimeout(() => closeScope(root, scope), 60000)
  })
  const failed = () => {
    if (scopes.get(root) === scope) scopes.delete(root)
    clearTimeout(scope.timer)
    for (const pending of scope.pending.values()) {
      pending.cleanup()
      pending.resolve(json({ error: { code: 'SCOPE_UNAVAILABLE', message: '数据服务暂不可用，请重试' } }, 503))
    }
    scope.pending.clear()
  }
  worker.on('error', failed)
  worker.on('exit', failed)
  return scope
}

startLessonApplication(async ({ request, context, pathSegments, runtimeServices }) => {
  const route = '/' + pathSegments.join('/')
  if (route === '/api/health' && request.method === 'GET') {
    return json({ ok: true, storage: 'sqlite', mode: 'live' })
  }
  if (route === '/api/auth/me' && request.method === 'GET') {
    return json({ user: context.dataScope ? platformUser(context.student ?? null) : null })
  }
  if (route.startsWith('/api/auth/')) {
    return json({ error: { code: 'HOST_IDENTITY_REQUIRED', message: '请使用课件中的宿主登录入口' } }, 405)
  }
  if (request.method === 'GET') {
    if (route === '/api/meta') return json({
      mode: modelMetadata,
      is_mock: false,
      error_labels: ERROR_LABELS,
      samples: SAMPLES.map((sample) => ({
        sample_id: sample.sample_id,
        title: sample.title,
        tag: sample.tag,
        image_url: `/samples/${sample.image_file}`,
        question_id: sample.question_id,
      })),
      bank: {
        math_questions: QUESTIONS.length,
        exponential: QUESTIONS.filter((q) => q.topic === 'exponential').length,
        logarithm: QUESTIONS.filter((q) => q.topic === 'logarithm').length,
      },
      features: { review_scheduling: true, feynman_followup: true, pdf_archive: false, similar_questions: false, asr: false },
    })
    if (route === '/api/labels') return json({ labels: ERROR_LABELS })
    if (route === '/api/bank/graph') {
      const subject = new URL(request.url).searchParams.get('subject') ?? 'math'
      return Object.hasOwn(GRAPHS, subject) ? json(GRAPHS[subject]) : json({ error: 'unknown subject' }, 404)
    }
    if (route === '/api/bank/questions') {
      const topic = new URL(request.url).searchParams.get('topic')
      const items = topic ? QUESTIONS.filter((q) => q.topic === topic) : QUESTIONS
      return json({ total: items.length, items })
    }
  }
  if (!context.student || !context.dataScope?.dataRoot) {
    return json({ error: { code: 'UNAUTHORIZED', message: '请先确认学生身份' } }, 401)
  }
  if (route === '/api/asr') {
    return json({ error: { code: 'ASR_UNAVAILABLE', message: '宿主未提供语音转写，请使用文字作答' } }, 410)
  }
  const root = context.dataScope.dataRoot
  const body = ['GET', 'HEAD'].includes(request.method) ? undefined : new Uint8Array(await request.arrayBuffer())
  if (body && body.byteLength > 16 * 1024 * 1024) {
    return json({ error: { code: 'FILE_TOO_LARGE', message: '请求内容过大' } }, 413)
  }
  request.signal.throwIfAborted()
  const scope = scopeFor(root)
  const requestId = randomUUID()
  return new Promise((resolve) => {
    const abort = () => {
      scope.pending.delete(requestId)
      scope.worker.postMessage({ type: 'cancel', requestId })
      resolve(json({ error: { code: 'REQUEST_CANCELLED', message: '请求已取消' } }, 499))
      if (!scope.pending.size) scope.timer = setTimeout(() => closeScope(root, scope), 60000)
    }
    const cleanup = () => request.signal.removeEventListener('abort', abort)
    scope.pending.set(requestId, { resolve, cleanup, signal: request.signal, runtimeServices })
    request.signal.addEventListener('abort', abort, { once: true })
    scope.worker.postMessage({
      type: 'request',
      requestId,
      student: context.student,
      dataRoot: root,
      method: request.method,
      url: route + new URL(request.url).search,
      headers: Object.fromEntries(request.headers),
      body,
    })
    if (request.signal.aborted) abort()
  })
})

process.on('SIGTERM', () => {
  for (const scope of scopes.values()) scope.worker.postMessage({ type: 'close' })
})

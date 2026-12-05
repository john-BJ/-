import { parentPort, workerData } from 'node:worker_threads'

// 每个工作线程只对应宿主提供的一个 dataRoot。必须在加载旧 Repo 构造器前设置。
// 根进程的健康检查、会话和公开题库不会导入 Repo，也不会创建数据库。
process.env.DATA_DIR = workerData.dataRoot
process.env.RDFZ_SCOPE_ROOT = workerData.dataRoot
process.env.PROVIDER_MODE = 'live'

const [{ default: Fastify }, { default: multipart }, { repo }, { ApiError }, scopeModule] = await Promise.all([
  import('fastify'),
  import('@fastify/multipart'),
  import('../store/db'),
  import('../lib/errors'),
  import('./request'),
])
const app = Fastify({ bodyLimit: 16 * 1024 * 1024, disableRequestLogging: true })
await app.register(multipart, { limits: { fileSize: 12 * 1024 * 1024, files: 1 } })
app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ApiError) {
    reply.code(error.status).send({ error: { code: error.code, message: error.message, hint: error.hint ?? null } })
    return
  }
  if (error.statusCode === 413) {
    reply.code(413).send({ error: { code: 'FILE_TOO_LARGE', message: '图片超过大小限制' } })
    return
  }
  reply.code(500).send({ error: { code: 'INTERNAL', message: '处理失败，请重试' } })
})
for (const route of [
  await import('../routes/flow'),
  await import('../routes/records'),
  await import('../routes/models'),
  await import('../routes/review'),
  await import('../routes/feynman'),
  await import('../routes/ledger'),
]) await app.register(route.default)
await app.ready()

const controllers = new Map()
const calls = new Map()
let closing = false

async function closeWhenIdle() {
  if (!closing || controllers.size) return
  await app.close()
  repo.close()
  parentPort.close()
}

parentPort.on('message', async (message) => {
  if (message.type === 'model-result') {
    const call = calls.get(message.callId)
    if (!call) return
    calls.delete(message.callId)
    call.cleanup()
    if (message.error) call.reject(new Error(message.error))
    else call.resolve(message.value)
    return
  }
  if (message.type === 'cancel') {
    controllers.get(message.requestId)?.abort()
    return
  }
  if (message.type === 'close') {
    closing = true
    for (const controller of controllers.values()) controller.abort()
    await closeWhenIdle()
    return
  }
  if (message.type !== 'request' || closing) return
  const controller = new AbortController()
  controllers.set(message.requestId, controller)
  try {
    if (message.dataRoot !== workerData.dataRoot) throw new Error('application_scope_denied')
    const runtimeServices = {
      chatCompletion(input) {
        controller.signal.throwIfAborted()
        const callId = `${message.requestId}:${crypto.randomUUID()}`
        return new Promise((resolve, reject) => {
          const abort = () => {
            calls.delete(callId)
            reject(new Error('application_request_cancelled'))
          }
          const cleanup = () => controller.signal.removeEventListener('abort', abort)
          calls.set(callId, { resolve, reject, cleanup })
          controller.signal.addEventListener('abort', abort, { once: true })
          const { signal, ...payload } = input
          parentPort.postMessage({ type: 'model', requestId: message.requestId, callId, input: payload })
          if (controller.signal.aborted) abort()
        })
      },
    }
    const response = await scopeModule.withPlatformRequest({
      student: message.student,
      dataRoot: message.dataRoot,
      signal: controller.signal,
      runtimeServices,
    }, () => app.inject({
      method: message.method,
      url: message.url,
      headers: message.headers,
      payload: message.body ? Buffer.from(message.body) : undefined,
    }))
    parentPort.postMessage({ type: 'response', requestId: message.requestId, status: response.statusCode, headers: response.headers, body: response.rawPayload })
  } catch {
    parentPort.postMessage({
      type: 'response', requestId: message.requestId, status: 503,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ error: { code: 'SCOPE_UNAVAILABLE', message: '处理已中断，请重试' } })),
    })
  } finally {
    controllers.delete(message.requestId)
    await closeWhenIdle()
  }
})

import fs from 'node:fs'
import path from 'node:path'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { APP_ROOT, PUBLIC_SAMPLE_DIR, SERVER_ROOT, effectiveMode, env, ensureDirs } from './env'
import { logger } from './lib/logger'
import { ApiError } from './lib/errors'
import { repo } from './store/db'
import authRoutes from './routes/auth'
import metaRoutes from './routes/meta'
import flowRoutes from './routes/flow'
import recordRoutes from './routes/records'
import modelRoutes from './routes/models'
import reviewRoutes from './routes/review'
import feynmanRoutes from './routes/feynman'
import ledgerRoutes from './routes/ledger'
import asrRoutes from './routes/asr'
import adminBankRoutes from './routes/admin-bank'
import legalRoutes from './routes/legal'
import exportRoutes from './routes/export'
import pdfRoutes from './routes/pdf'
import similarRoutes from './routes/similar'
import locateRoutes from './routes/locate'
import profileRoutes from './routes/profiles'
import { warmDualIndex } from './locate/dual-index'

ensureDirs()
repo.seedDemoUser()

const BP = env.basePath === '/' ? '' : env.basePath
const app = Fastify({
  logger,
  bodyLimit: 16 * 1024 * 1024,
  disableRequestLogging: true,
})

const corsOrigins = String(process.env.CORS_ORIGINS ?? '')
  .split(',')
  .map((v) => v.trim())
  .filter(Boolean)
await app.register(cors, {
  origin: corsOrigins.length ? corsOrigins : false,
  credentials: false,
  allowedHeaders: ['content-type', 'authorization', 'x-profile-id'],
})

app.addHook('onSend', async (req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff')
  reply.header('X-Frame-Options', 'DENY')
  reply.header('Referrer-Policy', 'no-referrer')
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
  )
  if (String(req.headers['x-forwarded-proto'] ?? '') === 'https') {
    reply.header('Strict-Transport-Security', 'max-age=31536000')
  }
  return payload
})
await app.register(multipart, { limits: { fileSize: env.bankMaxImportMb * 1024 * 1024, files: 1 } })

// 演示样本图片（公开资源，不含用户数据）
await app.register(fastifyStatic, {
  root: PUBLIC_SAMPLE_DIR,
  prefix: BP + '/samples/',
  decorateReply: false,
  cacheControl: true,
  maxAge: '1h',
})

// 题库题图（BANK_FIGURES_DIR，导入题库的 figures[].url 指向 /figures/<file>）
const bankFiguresDir = env.bankFiguresDir
if (fs.existsSync(bankFiguresDir)) {
  await app.register(fastifyStatic, {
    root: bankFiguresDir,
    prefix: BP + '/figures/',
    decorateReply: false,
    cacheControl: true,
    maxAge: '7d',
  })
} else {
  logger.warn({ dir: bankFiguresDir }, '题库题图目录不存在，/figures 未挂载')
}

// 构建后的前端（npm run build 之后可直接用 BFF 单进程跑通）
const standaloneWeb = path.join(SERVER_ROOT, 'public')
const webDist = fs.existsSync(path.join(standaloneWeb, 'index.html')) ? standaloneWeb : path.join(APP_ROOT, 'apps/web/dist')
if (fs.existsSync(webDist)) {
  await app.register(fastifyStatic, {
    root: webDist,
    prefix: BP + '/',
    decorateReply: false,
    // 入口页与 SW 脚本必须每次协商缓存，避免微信内置浏览器长期停留旧版外壳（V0.8.0 等）
    setHeaders(res, filePath) {
      if (/[\\/](index\.html|sw\.js)$/.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
        res.setHeader('Pragma', 'no-cache')
      }
    },
  })
  app.setNotFoundHandler((req, reply) => {
    const pathname = (req.url.split('?')[0] || '/').replace(/\/+$/, '') || '/'
    const notFound = () => reply.code(404).send({ error: { code: 'NOT_FOUND', message: '资源不存在' } })
    if (req.url.startsWith(BP + '/api') || req.url.startsWith(BP + '/samples')) {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } })
      return
    }
    // 带扩展名的静态资源缺失 → 404，不能回 index.html（BUG-23）
    if (/\.[a-z0-9]{2,5}$/i.test(pathname)) {
      notFound()
      return
    }
    // hash 路由下应用只有基址根入口，其它路径一律 404
    const rel = BP && pathname.startsWith(BP) ? pathname.slice(BP.length) || '/' : pathname
    if (rel !== '/') {
      notFound()
      return
    }
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate')
    reply.header('Pragma', 'no-cache')
    reply.type('text/html').send(fs.createReadStream(path.join(webDist, 'index.html')))
  })
}

app.setErrorHandler((error, _req, reply) => {
  if (error instanceof ApiError) {
    if (error.retryAfter) reply.header('Retry-After', String(error.retryAfter))
    reply.code(error.status).send({
      error: { code: error.code, message: error.message, hint: error.hint ?? null },
    })
    return
  }
  if ((error as any).statusCode === 413) {
    reply.code(413).send({ error: { code: 'FILE_TOO_LARGE', message: '图片超过 12MB 限制' } })
    return
  }
  logger.error({ err: error }, 'unhandled error')
  reply.code(500).send({ error: { code: 'INTERNAL', message: '服务内部错误，请重试' } })
})

await app.register(authRoutes, { prefix: BP })
await app.register(metaRoutes, { prefix: BP })
await app.register(flowRoutes, { prefix: BP })
await app.register(recordRoutes, { prefix: BP })
await app.register(modelRoutes, { prefix: BP })
await app.register(reviewRoutes, { prefix: BP })
await app.register(feynmanRoutes, { prefix: BP })
await app.register(ledgerRoutes, { prefix: BP })
await app.register(asrRoutes, { prefix: BP })
await app.register(adminBankRoutes, { prefix: BP })
await app.register(legalRoutes, { prefix: BP })
await app.register(exportRoutes, { prefix: BP })
await app.register(pdfRoutes, { prefix: BP })
await app.register(similarRoutes, { prefix: BP })
await app.register(locateRoutes, { prefix: BP })
await app.register(profileRoutes, { prefix: BP })

app.get(BP + '/api/health', async () => ({
  ok: true,
  mode: effectiveMode,
  storage: 'json',
  users: repo.countUsers(),
  time: new Date().toISOString(),
}))

// 双路检索向量索引：后台预热，不阻塞监听（未配置/演示模式/托管默认关闭时直接 disabled）
warmDualIndex()

app
  .listen({ port: env.port, host: env.host })
  .then(() => {
    logger.info(
      { port: env.port, mode: effectiveMode, data: env.dataDir },
      '错题本 MVP BFF 已启动',
    )
  })
  .catch((e) => {
    logger.error({ err: e }, '启动失败')
    process.exit(1)
  })

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    repo.close()
    app.close().finally(() => process.exit(0))
  })
}

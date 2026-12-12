import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'

const here = path.dirname(fileURLToPath(import.meta.url))
const compiled = path.basename(here) === 'dist' && fs.existsSync(path.join(here, '..', 'package.json'))
export const SERVER_ROOT = path.resolve(here, '..')
// 源码态：apps/server/src → 仓库根；编译态：build/server/dist → build/server
export const APP_ROOT = compiled ? SERVER_ROOT : path.resolve(here, '../../..')

// 密钥只从服务端 .env / 环境变量读取，禁止出现在前端与日志（§2.2 / §10.1）
dotenv.config({ path: path.join(APP_ROOT, '.env') })

function str(v: string | undefined, fallback = ''): string {
  return (v ?? fallback).trim()
}

function normalizeBase(v: string): string {
  const t = ('/' + v.trim() + '/').replace(/\/+/g, '/')
  return t === '/' ? '/' : t.replace(/\/$/, '')
}

/** HOSTNAME 仅在显式给出可绑定地址时生效；容器默认主机名不参与，保证默认 127.0.0.1 */
function resolveHost(): string {
  const hn = str(process.env.HOSTNAME)
  const bindable = hn === 'localhost' || hn === '::' || hn === '::1' || /^(\d{1,3}\.){3}\d{1,3}$/.test(hn)
  return (bindable ? hn : '') || str(process.env.HOST, '127.0.0.1')
}

export const env = {
  port: Number(str(process.env.PORT, '8790')) || 8790,
  host: resolveHost(),
  basePath: normalizeBase(str(process.env.BASE_PATH, '/')),
  dataDir: path.resolve(APP_ROOT, str(process.env.DATA_DIR, 'data')),
  jwtSecret: str(process.env.JWT_SECRET) || 'dev-only-insecure-secret-please-change',
  providerMode: (str(process.env.PROVIDER_MODE, 'auto') || 'auto') as 'auto' | 'mock' | 'live',
  llmTimeoutSec: Number(str(process.env.LLM_TIMEOUT_SEC, '120')) || 120,
  // 印刷体通道优先快速失败：模型不兼容时尽快切到视觉兜底，而不是让学生等 120 秒
  ocrTimeoutSec: Number(str(process.env.OCR_TIMEOUT_SEC, '25')) || 25,
  // 真题仅作来源标记，允许调用模型（BUG-15）
  modelExamPolicy: str(process.env.MODEL_EXAM_POLICY, 'allow'),

  siliconflow: {
    baseUrl: str(process.env.SILICONFLOW_BASE_URL, 'https://api.siliconflow.cn/v1'),
    keyOcr: str(process.env.SILICONFLOW_KEY_OCR),
    keyDeepseek: str(process.env.SILICONFLOW_KEY_DEEPSEEK),
    keyAsr: str(process.env.SILICONFLOW_KEY_ASR),
    modelOcr: str(process.env.MODEL_OCR, 'deepseek-ai/DeepSeek-OCR'),
    modelDeepseek: str(process.env.MODEL_DEEPSEEK, 'deepseek-ai/DeepSeek-V4.1-Flash'),
    modelAsr: str(process.env.MODEL_ASR, 'XingChenAGI/XingChenASR-V3.2-Ultra'),
    modelFeynman: str(
      process.env.MODEL_FEYNMAN,
      str(process.env.MODEL_DEEPSEEK, 'deepseek-ai/DeepSeek-V4.1-Flash'),
    ),
  },
  zhipu: {
    baseUrl: str(process.env.ZHIPU_BASE_URL, 'https://open.bigmodel.cn/api/paas/v4'),
    keyGlm: str(process.env.ZHIPU_KEY_GLM),
    modelGlm: str(process.env.MODEL_GLM, 'GLM-5.3-Flash'),
  },
  feynmanTemplateVersion: str(process.env.FEYNMAN_TEMPLATE_VERSION, 'feynman-tpl-2.0.0'),
  pdfTemplateVersion: 'tpl-1.0.0',
  pdfRenderVersion: 'pdf-render-1.0.0',
}

/** 三把密钥齐备才算 live 可用；否则自动降级为 mock，并在 UI 明示（不允许静默伪装真实识别） */
export const liveReady = Boolean(
  env.siliconflow.keyOcr && env.zhipu.keyGlm && env.siliconflow.keyDeepseek,
)

export const effectiveMode: 'mock' | 'live' =
  env.providerMode === 'auto' ? (liveReady ? 'live' : 'mock') : env.providerMode

const DEFAULT_JWT = 'dev-only-insecure-secret-please-change'
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET === DEFAULT_JWT)) {
  throw new Error('生产环境必须显式配置 JWT_SECRET（当前为空或使用默认值），拒绝启动')
}

export function ensureDirs() {
  for (const d of ['', 'uploads', 'tasks', 'samples', 'pdf', 'audio', 'batches']) {
    fs.mkdirSync(path.join(env.dataDir, d), { recursive: true })
  }
}

export const UPLOAD_DIR = path.join(env.dataDir, 'uploads')
export const PUBLIC_SAMPLE_DIR = path.join(SERVER_ROOT, 'public', 'samples')

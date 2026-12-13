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
  ocrTimeoutSec: Number(str(process.env.OCR_TIMEOUT_SEC, '20')) || 20,
  /** 视觉档位：fast=8B（约 15–30s）| quality=32B（约 60–130s，更稳） */
  visionProfile: (str(process.env.VISION_PROFILE, 'fast') || 'fast') === 'quality' ? 'quality' : 'fast',
  /** 视觉单次超时：fast 90s / quality 180s，可用 VISION_TIMEOUT_SEC 覆盖 */
  visionTimeoutSec:
    Number(str(process.env.VISION_TIMEOUT_SEC, '')) ||
    ((str(process.env.VISION_PROFILE, 'fast') || 'fast') === 'quality' ? 180 : 90),
  // 真题仅作来源标记，允许调用模型（BUG-15）
  modelExamPolicy: str(process.env.MODEL_EXAM_POLICY, 'allow'),
  /** 视觉通道走哪家：siliconflow（默认，Qwen3-VL）| zhipu（GLM） */
  visionProvider: (str(process.env.VISION_PROVIDER, 'siliconflow') || 'siliconflow') as 'siliconflow' | 'zhipu',

  siliconflow: {
    baseUrl: str(process.env.SILICONFLOW_BASE_URL, 'https://api.siliconflow.cn/v1'),
    keyOcr: str(process.env.SILICONFLOW_KEY_OCR),
    keyDeepseek: str(process.env.SILICONFLOW_KEY_DEEPSEEK),
    keyAsr: str(process.env.SILICONFLOW_KEY_ASR),
    modelOcr: str(process.env.MODEL_OCR, 'Qwen/Qwen3-VL-8B-Instruct'),
    modelVision: str(
      process.env.MODEL_VISION,
      (str(process.env.VISION_PROFILE, 'fast') || 'fast') === 'quality'
        ? 'Qwen/Qwen3-VL-32B-Instruct'
        : 'Qwen/Qwen3-VL-8B-Instruct',
    ),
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
  /** PDF 渲染方式：chrome=本机 Chrome/Edge 出真 PDF（默认）；html=只产可打印 HTML（降级） */
  pdfRenderer: (str(process.env.PDF_RENDERER, 'chrome') || 'chrome') === 'html' ? ('html' as const) : ('chrome' as const),
  /** 显式指定浏览器可执行文件；为空时按常见安装位置探测 */
  pdfChromePath: str(process.env.PDF_CHROME_PATH),
  /** PDF 正文字体族：缺字体时中文会变方框，Windows/macOS 默认值已覆盖 */
  pdfFontFamily: str(process.env.PDF_FONT_FAMILY, '"Microsoft YaHei","PingFang SC","Noto Sans CJK SC",sans-serif'),
  /** 单次渲染超时（秒） */
  pdfTimeoutSec: Number(str(process.env.PDF_TIMEOUT_SEC, '30')) || 30,
  /** 单份合订最多题数 */
  pdfMaxItems: Number(str(process.env.PDF_MAX_ITEMS, '50')) || 50,
  /** 每人每小时生成次数上限（防止反复点按钮把内存打满） */
  pdfQuotaPerHour: Number(str(process.env.PDF_QUOTA_PER_HOUR, '10')) || 10,
  /** 是否内嵌学生原图缩略图：体积换可读性，默认开 */
  pdfIncludeImages: str(process.env.PDF_INCLUDE_IMAGES, '1') !== '0',

  /* ---------------- 用户协议（登录勾选同意，版本变化要求重新同意） ---------------- */
  termsVersion: str(process.env.TERMS_VERSION, 'v1'),
  /** 协议生效日期（展示用，需与法务文本一致） */
  termsEffectiveAt: str(process.env.TERMS_EFFECTIVE_AT, '2026-12-11'),
  /** 协议展示用的运营主体；未配置时页面显式标注"待确认" */
  termsOperator: str(process.env.TERMS_OPERATOR),
  /** 协议正文目录：<APP_ROOT>/docs/legal/terms-<version>.md */
  termsDir: path.resolve(APP_ROOT, str(process.env.TERMS_DIR, 'docs/legal')),

  /* ---------------- 题库定位阈值 ---------------- */
  /** 相似度命中的候选间距下限：top1-top2 小于该值视为"疑似命中"，不自动复用标准解 */
  locateMargin: Number(str(process.env.LOCATE_MARGIN, '0.08')) || 0.08,
  /** 高于该相似度视为强命中（同模板换数字的误命中主要出现在中段区间） */
  locateHighScore: Number(str(process.env.LOCATE_HIGH_SCORE, '0.85')) || 0.85,

  /* ---------------- 联网检索（未配置时显式降级，不伪造来源） ---------------- */
  search: {
    /** none=未接入；searxng=自建 SearXNG JSON 接口；bing=Bing Web Search v7 */
    provider: (str(process.env.SEARCH_PROVIDER, 'none') || 'none') as 'none' | 'searxng' | 'bing',
    baseUrl: str(process.env.SEARCH_BASE_URL, 'https://api.bing.microsoft.com/v7.0/search'),
    key: str(process.env.SEARCH_KEY),
    timeoutSec: Number(str(process.env.SEARCH_TIMEOUT_SEC, '8')) || 8,
    maxResults: Number(str(process.env.SEARCH_MAX_RESULTS, '5')) || 5,
  },
  /** 解题自检（第二遍验算修订）：默认开启，可用 REASON_SELF_CHECK=0 关闭 */
  reasonSelfCheck: str(process.env.REASON_SELF_CHECK, '1') !== '0',

  /* ---------------- 题库导入（BANK_* / ADMIN_*，见题库导入需求说明 §8.2） ---------------- */
  /**
   * 题库数据文件；默认随代码入库的 assets/bank/questions.json（换机器不再退回演示题）。
   * 部署仍可用 BANK_FILE 指向任意绝对路径；备份/导入/作业日志留在 <DATA_DIR>/bank/。
   */
  bankFile: path.resolve(APP_ROOT, str(process.env.BANK_FILE, path.join('assets', 'bank', 'questions.json'))),
  /** 导入前快照目录 */
  bankBackupDir: path.resolve(APP_ROOT, str(process.env.BANK_BACKUP_DIR, path.join(str(process.env.DATA_DIR, 'data'), 'bank', 'backups'))),
  /** 允许从服务器目录读取导入文件的目录（path 参数只接受该目录下） */
  bankImportDir: path.resolve(APP_ROOT, str(process.env.BANK_IMPORT_DIR, path.join(str(process.env.DATA_DIR, 'data'), 'bank', 'inbox'))),
  /** 题图静态目录（figures/*.png） */
  bankFiguresDir: path.resolve(APP_ROOT, str(process.env.BANK_FIGURES_DIR, path.join(str(process.env.DATA_DIR, 'data'), 'bank', 'figures'))),
  /** 导入任务与审计日志目录 */
  bankJobDir: path.resolve(APP_ROOT, str(process.env.BANK_JOB_DIR, path.join(str(process.env.DATA_DIR, 'data'), 'bank'))),
  bankMaxImportMb: Number(str(process.env.MAX_IMPORT_MB, '50')) || 50,
  bankMaxImportCount: Number(str(process.env.MAX_IMPORT_COUNT, '5000')) || 5000,
  bankBackupKeep: Number(str(process.env.BACKUP_KEEP, '10')) || 10,
  /** 管理接口前缀（需求 §9.1 的 <ADMIN_API_PREFIX>） */
  adminApiPrefix: normalizeBase(str(process.env.ADMIN_API_PREFIX, '/api/admin')),
  /** 管理令牌：唯一的管理员闸门；未配置时管理接口 503（需求 §8.3 允许的临时方案） */
  adminToken: str(process.env.ADMIN_TOKEN),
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
/** PDF 产物目录：文件名 <pdf_id>.pdf / <pdf_id>.html（降级） */
export function getPdfDir(): string {
  return path.join(env.dataDir, 'pdf')
}
export const PUBLIC_SAMPLE_DIR = path.join(SERVER_ROOT, 'public', 'samples')

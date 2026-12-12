import { effectiveMode, env } from '../env'
import { ApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import { sleep } from '../lib/util'
import type { SolutionNode } from '../types'
import { liveAsr, liveFeynman, liveOcr, liveOcrFallback, liveReason, liveVision, probeChat } from './live'
import { mockOcr, mockReasonSolution, mockVision, sampleOf, type OcrOutput, type VisionOutput } from './mock'

export type Role = 'ocr' | 'vision' | 'reason' | 'feynman' | 'asr'

export interface CallTrace {
  role: string
  model: string
  ms: number
}

export interface CallInput {
  imageBase64?: string
  mime?: string
  sampleId?: string | null
  stemText?: string
  /** feynman：系统提示词与结构化 payload（模型只填槽/评分，不写问句） */
  prompt?: string
  payload?: string
  /** asr：录好的音频（非实时流） */
  audio?: Buffer
  audioMime?: string
  filename?: string
  /** 真题/考试原卷标记：命中则拒绝送往生成式模型（§4 硬口径） */
  isExamQuestion?: boolean
}

const RETRY_MAX = 2 // 首次 + 最多 2 次重试（§12.2）
const RETRY_BASE_MS = 600

function retryable(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false
  return e.code === 'MODEL_UPSTREAM_BUSY' || e.code === 'MODEL_UPSTREAM_ERROR' || e.code === 'MODEL_EMPTY_OUTPUT'
}

async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    try {
      return await fn()
    } catch (e) {
      lastErr = e
      if (!retryable(e) || attempt === RETRY_MAX) break
      const wait = RETRY_BASE_MS * 2 ** attempt
      logger.warn({ label, attempt: attempt + 1, wait, code: (e as ApiError).code }, '模型调用失败，指数退避重试')
      await sleep(wait)
    }
  }
  throw lastErr
}

/**
 * 统一网关：所有模型调用必须经过这里。
 * 职责：模式路由（mock/live）、内容合规闸门、超时、重试、耗时埋点、日志脱敏。
 */
export async function call<T>(role: Role, input: CallInput, trace: CallTrace[] = []): Promise<T> {
  // 真题标记仅作来源记录与展示；按 V4 新口径允许调用模型

  const started = Date.now()
  const model =
    effectiveMode === 'mock'
      ? `mock:${role}`
      : role === 'ocr'
        ? env.siliconflow.modelOcr
        : role === 'vision'
          ? env.zhipu.modelGlm
          : role === 'feynman'
            ? env.siliconflow.modelFeynman
            : role === 'asr'
              ? env.siliconflow.modelAsr
              : env.siliconflow.modelDeepseek

  try {
    if (effectiveMode === 'mock') {
      // mock 也走同一调度骨架，只是把等待时间模拟成真实量级，便于前端验证轮询与进度
      await sleep(role === 'vision' ? 1200 : role === 'ocr' ? 900 : 700)
      if (role === 'ocr') {
        const s = sampleOf(input.sampleId)
        if (!s) throw new ApiError(400, 'MOCK_SAMPLE_REQUIRED', '当前为演示模式，未绑定样本', '从右侧选一张演示样本，或在 .env 配置三把模型密钥后重启服务')
        return mockOcr(s) as unknown as T
      }
      if (role === 'vision') {
        const s = sampleOf(input.sampleId)
        if (!s) throw new ApiError(400, 'MOCK_SAMPLE_REQUIRED', '当前为演示模式，未绑定样本', '从右侧选一张演示样本，或在 .env 配置三把模型密钥后重启服务')
        return mockVision(s) as unknown as T
      }
      if (role === 'feynman') {
        // 演示模式没有评分模型：返回中性分并明确标注，不伪装成真实判定
        return {
          concept: 0.5,
          condition: 0.5,
          causality: 0.5,
          completeness: 0.5,
          gap: '演示模式：未接入评分模型，本次不构成真实判定',
          jargon: [],
          mock: true,
        } as unknown as T
      }
      if (role === 'asr') {
        return { text: '（演示模式）这段录音没有被真实转写，请配置 SILICONFLOW_KEY_ASR 后重试', mock: true } as unknown as T
      }
      const s = sampleOf(input.sampleId)
      if (!s) throw new ApiError(400, 'MOCK_SAMPLE_REQUIRED', '当前为演示模式，未绑定样本', '从右侧选一张演示样本，或在 .env 配置三把模型密钥后重启服务')
      const r = mockReasonSolution(s.sample_id)
      return {
        solution: r.solution,
        derivation: r.derivation,
        nodes: r.nodes as SolutionNode[],
      } as unknown as T
    }

    if (role === 'ocr') {
      if (!input.imageBase64 || !input.mime) throw new ApiError(400, 'MISSING_IMAGE', '缺少图片数据')
      try {
        return (await withRetry(
          () => liveOcr({ imageBase64: input.imageBase64!, mime: input.mime!, timeoutMs: env.ocrTimeoutSec * 1000 }),
          'ocr',
        )) as unknown as T
      } catch (e) {
        // 空白图属「无内容」而非「通道故障」：不触发视觉兜底，避免另一个模型继续编造
        if ((e as ApiError)?.code === 'OCR_BLANK_IMAGE') throw e
        // OCR 主通道不可用 → 视觉模型兜底，并在结果里标 fallback（§8.3 不确定即标注）
        logger.warn({ code: (e as ApiError).code, role: 'ocr' }, 'OCR 主通道失败，切换视觉兜底')
        return (await liveOcrFallback({
          imageBase64: input.imageBase64!,
          mime: input.mime!,
          timeoutMs: env.llmTimeoutSec * 1000,
        })) as unknown as T
      }
    }
    if (role === 'vision') {
      if (!input.imageBase64 || !input.mime) throw new ApiError(400, 'MISSING_IMAGE', '缺少图片数据')
      return (await withRetry(
        () => liveVision({ imageBase64: input.imageBase64!, mime: input.mime!, timeoutMs: env.llmTimeoutSec * 1000 }),
        'vision',
      )) as unknown as T
    }
    if (role === 'feynman') {
      if (!input.prompt || !input.payload) throw new ApiError(400, 'MISSING_PROMPT', '缺少费曼评分参数')
      return (await withRetry(
        () => liveFeynman({ prompt: input.prompt!, payload: input.payload!, timeoutMs: env.llmTimeoutSec * 1000 }),
        'feynman',
      )) as unknown as T
    }
    if (role === 'asr') {
      if (!input.audio) throw new ApiError(400, 'MISSING_AUDIO', '缺少音频数据')
      return (await withRetry(
        () =>
          liveAsr({
            audio: input.audio!,
            mime: input.audioMime ?? 'audio/webm',
            filename: input.filename ?? 'answer.webm',
            timeoutMs: env.llmTimeoutSec * 1000,
          }),
        'asr',
      )) as unknown as T
    }
    if (input.prompt && input.payload) {
      return (await withRetry(
        () => liveFeynman({ prompt: input.prompt!, payload: input.payload!, timeoutMs: env.llmTimeoutSec * 1000 }),
        'reason-json',
      )) as unknown as T
    }
    if (!input.stemText) throw new ApiError(400, 'MISSING_STEM', '缺少题干文本')
    return (await withRetry(
      () => liveReason({ stemText: input.stemText!, timeoutMs: env.llmTimeoutSec * 1000 }),
      'reason',
    )) as unknown as T
  } finally {
    const ms = Date.now() - started
    trace.push({ role, model, ms })
    // 只记录元数据，不记录题干/图片内容（§10.1 日志脱敏）
    logger.info({ role, model, ms, mode: effectiveMode }, 'gateway.call')
  }
}

export function gatewayMode() {
  return {
    mode: effectiveMode,
    provider: effectiveMode === 'mock' ? 'mock（未配置密钥，使用 8 条标注样本）' : 'live',
    models: {
      ocr: effectiveMode === 'mock' ? 'mock:ocr' : env.siliconflow.modelOcr,
      vision: effectiveMode === 'mock' ? 'mock:vision' : env.zhipu.modelGlm,
      reason: effectiveMode === 'mock' ? 'mock:reason' : env.siliconflow.modelDeepseek,
      feynman: effectiveMode === 'mock' ? 'mock:feynman' : env.siliconflow.modelFeynman,
      asr: effectiveMode === 'mock' ? 'mock:asr' : env.siliconflow.modelAsr,
    },
  }
}

export type { OcrOutput, VisionOutput }

export interface ProviderHealth {
  role: Role
  label: string
  model: string
  configured: boolean
  status: 'ok' | 'unconfigured' | 'failed' | 'mock' | 'unverified'
  latency_ms?: number
  error?: string
}

/**
 * 五通道连接自检。只发 1 token 的探活请求，不会把任何题目内容送出去。
 * 在 mock 模式下明确返回 unconfigured，避免把「演示」伪装成「已接真模型」。
 */
export async function healthCheck(): Promise<{
  mode: 'mock' | 'live'
  live_ready: boolean
  providers: ProviderHealth[]
  checked_at: string
}> {
  const defs: { role: Role; label: string; baseUrl: string; key: string; model: string }[] = [
    {
      role: 'ocr',
      label: '硅基流动 · 版面/公式 OCR',
      baseUrl: env.siliconflow.baseUrl,
      key: env.siliconflow.keyOcr,
      model: env.siliconflow.modelOcr,
    },
    {
      role: 'vision',
      label: '智谱 · 手写识别',
      baseUrl: env.zhipu.baseUrl,
      key: env.zhipu.keyGlm,
      model: env.zhipu.modelGlm,
    },
    {
      role: 'reason',
      label: '硅基流动 · 解题推理',
      baseUrl: env.siliconflow.baseUrl,
      key: env.siliconflow.keyDeepseek,
      model: env.siliconflow.modelDeepseek,
    },
    {
      role: 'feynman',
      label: '硅基流动 · 费曼评分',
      baseUrl: env.siliconflow.baseUrl,
      key: env.siliconflow.keyDeepseek,
      model: env.siliconflow.modelFeynman,
    },
    {
      role: 'asr',
      label: '硅基流动 · 语音转写',
      baseUrl: env.siliconflow.baseUrl,
      key: env.siliconflow.keyAsr,
      model: env.siliconflow.modelAsr,
    },
  ]

  const providers: ProviderHealth[] = await Promise.all(
    defs.map(async (d) => {
      if (!d.key) {
        return { role: d.role, label: d.label, model: d.model, configured: false, status: 'unconfigured' as const }
      }
      if (effectiveMode === 'mock') {
        return {
          role: d.role,
          label: d.label,
          model: d.model,
          configured: true,
          status: 'mock' as const,
          error: 'PROVIDER_MODE=mock，已配置但未启用',
        }
      }
      if (d.role === 'asr') {
        // ASR 不是 chat 模型，无法用 chat/completions 探活；只校验密钥存在，真实转写在提交音频时验证
        return { role: d.role, label: d.label, model: d.model, configured: true, status: 'unverified' as const, error: '仅校验密钥存在，未发送音频' }
      }
      const r = await probeChat(d.baseUrl, d.key, d.model)
      return {
        role: d.role,
        label: d.label,
        model: d.model,
        configured: true,
        status: r.ok ? ('ok' as const) : ('failed' as const),
        latency_ms: r.ms,
        error: r.error,
      }
    }),
  )

  return {
    mode: effectiveMode,
    live_ready: effectiveMode === 'live' && providers.every((p) => p.status === 'ok'),
    providers,
    checked_at: new Date().toISOString(),
  }
}

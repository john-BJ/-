import { effectiveMode, env } from '../env'
import { ApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import { sleep } from '../lib/util'
import { liveAsr, liveFeynman, liveOcr, liveOcrFallback, liveReason, liveVision, probeChat } from './live'
import { mockOcr, mockReasonSolution, mockVision, sampleOf, type OcrOutput, type VisionOutput } from './mock'
import { platformMode } from '../platform/request'
import { platformCall } from '../platform/models'

export type Role = 'ocr' | 'vision' | 'reason' | 'feynman' | 'asr'
export interface CallTrace { role: string; model: string; ms: number }
export interface CallInput {
  imageBase64?: string
  mime?: string
  sampleId?: string | null
  stemText?: string
  prompt?: string
  payload?: string
  audio?: Buffer
  audioMime?: string
  filename?: string
  isExamQuestion?: boolean
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await fn() } catch (error) {
      if (!(error instanceof ApiError) || attempt >= 2 || !['MODEL_UPSTREAM_BUSY', 'MODEL_UPSTREAM_ERROR', 'MODEL_EMPTY_OUTPUT'].includes(error.code)) throw error
      await sleep(600 * 2 ** attempt)
    }
  }
}

function standaloneModel(role: Role) {
  if (effectiveMode === 'mock') return `mock:${role}`
  return role === 'ocr' ? env.siliconflow.modelOcr : role === 'vision' ? env.zhipu.modelGlm : role === 'feynman' ? env.siliconflow.modelFeynman : role === 'asr' ? env.siliconflow.modelAsr : env.siliconflow.modelDeepseek
}

export async function call<T>(role: Role, input: CallInput, trace: CallTrace[] = []): Promise<T> {
  if (role !== 'ocr' && input.isExamQuestion && env.modelExamPolicy === 'block' && (platformMode || effectiveMode === 'live')) {
    throw new ApiError(451, 'MODEL_EXAM_BLOCKED', '该题被标记为真题/考试原卷，按硬口径不送往生成式模型', '请取消「真题」标记后再试，或改用人工录入')
  }
  const started = Date.now()
  const model = platformMode ? `platform:${role}` : standaloneModel(role)
  try {
    // 平台入口没有供应商回退。独立运行入口才使用原来的 live/mock 实现。
    if (platformMode) return await withRetry(() => platformCall(role, input)) as T
    if (effectiveMode === 'mock') {
      await sleep(role === 'vision' ? 1200 : role === 'ocr' ? 900 : 700)
      if (role === 'feynman') return { concept: 0.5, condition: 0.5, causality: 0.5, completeness: 0.5, gap: '演示模式：未接入评分模型，本次不构成真实判定', jargon: [], mock: true } as T
      if (role === 'asr') return { text: '（演示模式）这段录音没有被真实转写，请配置 SILICONFLOW_KEY_ASR 后重试', mock: true } as T
      const sample = sampleOf(input.sampleId)
      if (!sample) throw new ApiError(400, 'MOCK_SAMPLE_REQUIRED', '当前为演示模式，未绑定样本', '请选择演示样本，或配置独立运行的模型服务')
      if (role === 'ocr') return mockOcr(sample) as T
      if (role === 'vision') return mockVision(sample) as T
      const result = mockReasonSolution(sample.sample_id)
      return { solution: result.solution, derivation: result.derivation, nodes: result.nodes } as T
    }
    if (role === 'ocr' || role === 'vision') {
      if (!input.imageBase64 || !input.mime) throw new ApiError(400, 'MISSING_IMAGE', '缺少图片数据')
      const image = { imageBase64: input.imageBase64, mime: input.mime, timeoutMs: env.llmTimeoutSec * 1000 }
      if (role === 'vision') return await withRetry(() => liveVision(image)) as T
      try {
        return await withRetry(() => liveOcr({ ...image, timeoutMs: env.ocrTimeoutSec * 1000 })) as T
      } catch (error) {
        if (error instanceof ApiError && error.code === 'OCR_BLANK_IMAGE') throw error
        return await liveOcrFallback(image) as T
      }
    }
    if (role === 'asr') {
      if (!input.audio) throw new ApiError(400, 'MISSING_AUDIO', '缺少音频数据')
      return await withRetry(() => liveAsr({ audio: input.audio!, mime: input.audioMime ?? 'audio/webm', filename: input.filename ?? 'answer.webm', timeoutMs: env.llmTimeoutSec * 1000 })) as T
    }
    if (input.prompt && input.payload) {
      return await withRetry(() => liveFeynman({ prompt: input.prompt!, payload: input.payload!, timeoutMs: env.llmTimeoutSec * 1000 })) as T
    }
    if (role === 'feynman') throw new ApiError(400, 'MISSING_PROMPT', '缺少费曼评分参数')
    if (!input.stemText) throw new ApiError(400, 'MISSING_STEM', '缺少题干文本')
    return await withRetry(() => liveReason({ stemText: input.stemText!, timeoutMs: env.llmTimeoutSec * 1000 })) as T
  } finally {
    const ms = Date.now() - started
    trace.push({ role, model, ms })
    logger.info({ role, model, ms, mode: platformMode ? 'live' : effectiveMode }, 'gateway.call')
  }
}

export function gatewayMode() {
  if (platformMode) return {
    mode: 'live', provider: '宿主模型服务',
    models: { ocr: 'platform', vision: 'platform', reason: 'platform', feynman: 'platform', asr: 'disabled' },
  }
  return {
    mode: effectiveMode,
    provider: effectiveMode === 'mock' ? 'mock（未配置密钥，使用 8 条标注样本）' : 'live',
    models: { ocr: standaloneModel('ocr'), vision: standaloneModel('vision'), reason: standaloneModel('reason'), feynman: standaloneModel('feynman'), asr: standaloneModel('asr') },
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

export async function healthCheck(): Promise<{ mode: 'mock' | 'live'; live_ready: boolean; providers: ProviderHealth[]; checked_at: string }> {
  if (platformMode) {
    const started = Date.now()
    try {
      await platformCall('feynman', { prompt: '只输出 JSON。', payload: '{"ping":true}' })
      return { mode: 'live', live_ready: true, providers: [{ role: 'reason', label: '宿主模型服务', model: 'platform', configured: true, status: 'ok', latency_ms: Date.now() - started }], checked_at: new Date().toISOString() }
    } catch (error) {
      return { mode: 'live', live_ready: false, providers: [{ role: 'reason', label: '宿主模型服务', model: 'platform', configured: true, status: 'failed', error: error instanceof Error ? error.message : '服务不可用' }], checked_at: new Date().toISOString() }
    }
  }
  const definitions: { role: Role; label: string; baseUrl: string; key: string; model: string }[] = [
    { role: 'ocr', label: '硅基流动 · 版面/公式 OCR', baseUrl: env.siliconflow.baseUrl, key: env.siliconflow.keyOcr, model: env.siliconflow.modelOcr },
    { role: 'vision', label: '智谱 · 手写识别', baseUrl: env.zhipu.baseUrl, key: env.zhipu.keyGlm, model: env.zhipu.modelGlm },
    { role: 'reason', label: '硅基流动 · 解题推理', baseUrl: env.siliconflow.baseUrl, key: env.siliconflow.keyDeepseek, model: env.siliconflow.modelDeepseek },
    { role: 'feynman', label: '硅基流动 · 费曼评分', baseUrl: env.siliconflow.baseUrl, key: env.siliconflow.keyDeepseek, model: env.siliconflow.modelFeynman },
    { role: 'asr', label: '硅基流动 · 语音转写', baseUrl: env.siliconflow.baseUrl, key: env.siliconflow.keyAsr, model: env.siliconflow.modelAsr },
  ]
  const providers: ProviderHealth[] = await Promise.all(definitions.map(async (definition) => {
    const common = { role: definition.role, label: definition.label, model: definition.model }
    if (!definition.key) return { ...common, configured: false, status: 'unconfigured' as const }
    if (effectiveMode === 'mock') return { ...common, configured: true, status: 'mock' as const, error: 'PROVIDER_MODE=mock，已配置但未启用' }
    if (definition.role === 'asr') return { ...common, configured: true, status: 'unverified' as const, error: '仅校验密钥存在，未发送音频' }
    const result = await probeChat(definition.baseUrl, definition.key, definition.model)
    return { ...common, configured: true, status: result.ok ? 'ok' as const : 'failed' as const, latency_ms: result.ms, error: result.error }
  }))
  return { mode: effectiveMode, live_ready: effectiveMode === 'live' && providers.filter((provider) => provider.role !== 'asr').every((provider) => provider.status === 'ok'), providers, checked_at: new Date().toISOString() }
}

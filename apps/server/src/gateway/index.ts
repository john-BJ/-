import { ApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import { currentRequest } from '../host-context'
import { liveFeynman, liveFeynmanProbe, liveOcr, liveOcrFallback, liveReason, liveVision } from './live'
import type { OcrOutput, VisionOutput } from './mock'
export type { OcrOutput, VisionOutput }
export type Role = 'ocr' | 'vision' | 'reason' | 'feynman' | 'feynman_probe' | 'asr'
export interface CallTrace { role: string; model: string; ms: number }
export interface CallInput {
  imageBase64?: string; mime?: string; sampleId?: string | null; stemText?: string; evidence?: string; retryNote?: string;
  prompt?: string; payload?: string; probeContext?: string; audio?: Buffer; audioMime?: string; filename?: string; isExamQuestion?: boolean;
}
async function retry<T>(run: () => Promise<T>): Promise<T> {
  let last: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    currentRequest().signal.throwIfAborted()
    try { return await run() } catch (error) {
      last = error
      if (!(error instanceof ApiError) || !['MODEL_UPSTREAM_BUSY', 'MODEL_UPSTREAM_ERROR', 'MODEL_EMPTY_OUTPUT'].includes(error.code)) throw error
    }
  }
  throw last
}
export async function call<T>(role: Role, input: CallInput, trace: CallTrace[] = []): Promise<T> {
  const request = currentRequest()
  request.signal.throwIfAborted()
  if (!request.context.student) throw new ApiError(401, 'UNAUTHORIZED', '请先学生登录再使用模型')
  const started = Date.now()
  const timeoutMs = 120000
  try {
    let value: unknown
    if (role === 'asr') throw new ApiError(501, 'ASR_UNAVAILABLE', '平台未提供语音转写，请使用文字作答')
    if (role === 'ocr' || role === 'vision') {
      if (!input.imageBase64 || !input.mime) throw new ApiError(400, 'MISSING_IMAGE', '缺少图片数据')
      const image = { imageBase64: input.imageBase64, mime: input.mime, timeoutMs }
      if (role === 'vision') value = await liveVision(image)
      else {
        try { value = await liveOcr({ ...image, timeoutMs: 20000 }) } catch (error) {
          if (request.signal.aborted || error instanceof ApiError && error.code === 'OCR_BLANK_IMAGE') throw error
          value = await liveOcrFallback(image)
        }
      }
    } else if (role === 'feynman_probe') {
      if (!input.probeContext) throw new ApiError(400, 'MISSING_PROBE_CONTEXT', '缺少追问生成参数')
      value = await retry(() => liveFeynmanProbe({ payload: input.probeContext!, timeoutMs }))
    } else if (input.prompt && input.payload) {
      value = await retry(() => liveFeynman({ prompt: input.prompt!, payload: input.payload!, timeoutMs }))
    } else {
      if (!input.stemText) throw new ApiError(400, 'MISSING_STEM', '缺少题干文本')
      value = await retry(() => liveReason({ stemText: input.stemText!, evidence: input.evidence, retryNote: input.retryNote, timeoutMs }))
    }
    return value as T
  } finally {
    const ms = Date.now() - started
    trace.push({ role, model: '平台选择', ms })
    logger.info({ role, model: '平台选择', ms }, 'gateway.call')
  }
}
export function gatewayMode() {
  return { mode: 'live' as const, provider: '平台模型', models: { ocr: '平台选择', vision: '平台选择', reason: '平台选择', feynman: '平台选择', feynman_probe: '平台选择', asr: '未提供，已停用' } }
}
export interface ProviderHealth {
  role: Role; label: string; model: string; configured: boolean;
  status: 'ok' | 'unconfigured' | 'failed' | 'mock' | 'unverified'; latency_ms?: number; error?: string;
}
export async function healthCheck() {
  return {
    mode: 'live' as const, live_ready: true, checked_at: new Date().toISOString(),
    providers: (['ocr', 'vision', 'reason', 'feynman', 'feynman_probe'] as const).map((role): ProviderHealth => ({
      role, label: role, model: '平台选择', configured: true, status: 'unverified', error: '平台按实际业务请求授权；此处未发送模型请求',
    })),
  }
}

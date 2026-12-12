import sharp from 'sharp'
import { env } from '../env'
import { ApiError } from '../lib/errors'
import { ERROR_LABELS } from '../types'
import { OCR_SYSTEM_PROMPT, isDegenerateOcrText, normalizeModelText, textToOcrOutput } from '../modules/ocr-text'
import type { ErrorLabel, OcrBlock, OcrFormula, RemovedMark, SolutionNode, VisionStep } from '../types'
import type { OcrOutput, VisionOutput } from './mock'

/**
 * Live Provider：通过 OpenAI 兼容协议调用真实模型。
 *
 * ⚠ 本文件为「按技术说明 §2.3 实现、但本轮未联调」的通道：
 *    密钥留空时网关会自动走 mock；填入密钥后若返回结构不符，一律抛 MODEL_BAD_OUTPUT，
 *    由前端呈现错误态，绝不把不可信输出当成识别结果（§4 不编造）。
 */

const JSON_ONLY = '只输出一个 JSON 对象，不要输出解释、不要使用 Markdown 代码块。'

async function postChat(
  baseUrl: string,
  key: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const retryable = res.status === 429 || res.status >= 500
      const hint =
        res.status === 401 || res.status === 403
          ? '密钥无效或权限不足，请检查 .env 中的 KEY'
          : res.status === 404
            ? '模型名可能不存在，或该模型不支持 /chat/completions，请调整 MODEL_* 配置'
            : res.status === 400
              ? '请求被上游拒绝，常见原因是模型不支持图片输入或参数不合法'
              : undefined
      throw new ApiError(
        retryable ? 503 : 502,
        retryable ? 'MODEL_UPSTREAM_BUSY' : 'MODEL_UPSTREAM_ERROR',
        `模型服务返回 ${res.status}`,
        hint ? `${hint}${text ? `（${text.slice(0, 120)}）` : ''}` : text.slice(0, 200),
      )
    }
    const data = (await res.json()) as any
    const content = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || !content.trim()) {
      throw new ApiError(502, 'MODEL_EMPTY_OUTPUT', '模型返回空内容')
    }
    return content
  } finally {
    clearTimeout(timer)
  }
}

function parseJsonObject(text: string): any {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new ApiError(502, 'MODEL_BAD_OUTPUT', '模型输出不是合法 JSON')
  }
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new ApiError(502, 'MODEL_BAD_OUTPUT', '模型输出 JSON 解析失败')
  }
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

function bboxOf(v: unknown): [number, number, number, number] | null {
  if (!Array.isArray(v) || v.length < 4) return null
  const b = v.slice(0, 4).map((x) => num(x, 0)) as [number, number, number, number]
  return b.every((x) => Number.isFinite(x)) ? b : null
}

/**
 * 兼容分支：模型若直接返回带 bbox 的 JSON（如 GLM 视觉），按原契约解析；
 * 纯文本模型（DeepSeek-OCR）返回 null，交给 textToOcrOutput。
 */
function structuredOcrOrNull(text: string): OcrOutput | null {
  if (!text.includes('{') || !text.includes('}')) return null
  try {
    const raw = parseJsonObject(text)
    if (!Array.isArray(raw?.stem) || !Array.isArray(raw?.formulas)) return null
    const stem = raw.stem
      .map((b: any, i: number) => {
        const bbox = bboxOf(b?.bbox)
        if (!bbox) return null
        return { id: String(b?.id ?? `b${i + 1}`), type: 'stem' as const, text: String(b?.text ?? ''), bbox, conf: num(b?.conf, 0.5) }
      })
      .filter(Boolean) as OcrBlock[]
    const formulas = raw.formulas
      .map((f: any, i: number) => {
        const bbox = bboxOf(f?.bbox)
        if (!bbox) return null
        return { id: String(f?.id ?? `f${i + 1}`), latex: String(f?.latex ?? ''), bbox, conf: num(f?.conf, 0.5) }
      })
      .filter(Boolean) as OcrFormula[]
    if (!stem.length && !formulas.length) return null
    return { stem, formulas, layout: { regions: [] }, layout_source: 'model', conf_source: 'model' }
  } catch {
    return null
  }
}

/** 近乎空白的图片直接判空：OCR 模型在无内容图上会编造题干（实测） */
async function assertNotBlank(imageBase64: string): Promise<void> {
  const buf = Buffer.from(imageBase64, 'base64')
  const { data, info } = await sharp(buf)
    .greyscale()
    .resize({ width: 400, withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true })
  let dark = 0
  for (let i = 0; i < data.length; i++) if (data[i] < 200) dark++
  if (dark / (info.width * info.height) < 0.0015) {
    throw new ApiError(400, 'OCR_BLANK_IMAGE', '图片近乎空白，没有可识别的印刷体内容', '请重新拍摄：让题目占满画面、避免逆光或纯白纸张')
  }
}

export async function liveOcr(input: {
  imageBase64: string
  mime: string
  timeoutMs: number
}): Promise<OcrOutput> {
  await assertNotBlank(input.imageBase64)
  const content = await postChat(
    env.siliconflow.baseUrl,
    env.siliconflow.keyOcr,
    {
      model: env.siliconflow.modelOcr,
      temperature: 0,
      max_tokens: 2000,
      messages: [
        {
          role: 'system',
          content: OCR_SYSTEM_PROMPT,
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: '转写图片中的印刷体文字与公式。' },
            { type: 'image_url', image_url: { url: `data:${input.mime};base64,${input.imageBase64}` } },
          ],
        },
      ],
    },
    input.timeoutMs,
  )

  // 兼容两种模型：直出 JSON 的按原契约解析；纯文本的交给适配层。
  const text = normalizeModelText(content)
  const structured = structuredOcrOrNull(text)
  if (structured) return structured
  if (isDegenerateOcrText(text)) {
    throw new ApiError(
      502,
      'OCR_DEGENERATE',
      'OCR 输出退化（重复符号），判定为无效识别',
      '已自动切换视觉兜底；若持续出现，请更换 MODEL_OCR',
    )
  }
  const out = textToOcrOutput(text)
  if (!out.stem.length && !out.formulas.length) {
    throw new ApiError(502, 'OCR_EMPTY_OUTPUT', 'OCR 未识别出题干或公式')
  }
  return out
}

export async function liveVision(input: {
  imageBase64: string
  mime: string
  timeoutMs: number
}): Promise<VisionOutput> {
  const content = await postChat(
    env.zhipu.baseUrl,
    env.zhipu.keyGlm,
    {
      model: env.zhipu.modelGlm,
      temperature: 0,
      max_tokens: 4000,
      messages: [
        {
          role: 'system',
          content:
            '你是手写解题过程识别引擎。逐行切片学生的书写步骤，保留原始写法，不要纠正错误、不要补全步骤。' +
            '被划掉/涂改的内容放进 removed_marks，不要混入 steps。' + JSON_ONLY,
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                '按此 schema 输出：{"steps":[{"idx":1,"text":"","latex":"","bbox":[x,y,w,h],"readable":true,"conf":0.8,' +
                '"status":"verified"}],"removed_marks":[{"idx":1,"reason":"crossed_out","text":"","bbox":[x,y,w,h]}]}。' +
                '公式用 LaTeX；看不清的步骤 readable=false、conf<0.4。',
            },
            { type: 'image_url', image_url: { url: `data:${input.mime};base64,${input.imageBase64}` } },
          ],
        },
      ],
    },
    input.timeoutMs,
  )

  const raw = parseJsonObject(content)
  if (!Array.isArray(raw?.steps)) {
    throw new ApiError(502, 'MODEL_BAD_OUTPUT', '手写识别输出缺少 steps 数组')
  }

  const steps: VisionStep[] = raw.steps.map((s: any, i: number) => {
    const readable = s?.readable !== false
    const conf = num(s?.conf, readable ? 0.75 : 0.3)
    return {
      idx: i + 1,
      text: String(s?.text ?? ''),
      latex: typeof s?.latex === 'string' && s.latex.trim() ? s.latex : null,
      bbox: bboxOf(s?.bbox),
      readable,
      conf,
      status: !readable ? 'unreadable' : conf < 0.6 ? 'conflict' : 'verified',
    }
  })

  const removed_marks: RemovedMark[] = Array.isArray(raw?.removed_marks)
    ? raw.removed_marks.map((r: any, i: number) => ({
        idx: i + 1,
        reason: r?.reason === 'draft' || r?.reason === 'margin' ? r.reason : 'crossed_out',
        text: String(r?.text ?? ''),
        bbox: bboxOf(r?.bbox),
      }))
    : []

  return { steps, removed_marks }
}

export async function liveReason(input: {
  stemText: string
  timeoutMs: number
}): Promise<{
  solution: { method: string; nodes: SolutionNode[]; answer: string }
  derivation: { text: string; latex: string | null }[]
}> {
  const content = await postChat(
    env.siliconflow.baseUrl,
    env.siliconflow.keyDeepseek,
    {
      model: env.siliconflow.modelDeepseek,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            '你是高中数学解题助手。只根据题目已知条件作答；证据不足时把 confidence 设为 0.3 并在 basis 说明缺什么，禁止编造条件。' +
            JSON_ONLY,
        },
        {
          role: 'user',
          content:
            `题目：${input.stemText}\n\n按此 schema 输出：{"method":"","answer":"LaTeX","nodes":[{"node_id":"n1","goal":"",` +
            '"formula":"LaTeX","depends_on":[],"common_errors":["概念误用"]}],"derivation":[{"text":"","latex":""}],' +
            '"confidence":0.8,"basis":""}。nodes 3-7 个，common_errors 只能取：' +
            ERROR_LABELS.join('、') +
            '。',
        },
      ],
    },
    input.timeoutMs,
  )

  const raw = parseJsonObject(content)
  if (!Array.isArray(raw?.nodes) || raw.nodes.length < 1) {
    throw new ApiError(502, 'MODEL_BAD_OUTPUT', '解题输出缺少 nodes')
  }

  const nodes: SolutionNode[] = raw.nodes.slice(0, 7).map((n: any, i: number) => ({
    node_id: String(n?.node_id ?? `n${i + 1}`),
    goal: String(n?.goal ?? ''),
    formula: String(n?.formula ?? ''),
    depends_on: Array.isArray(n?.depends_on) ? n.depends_on.map(String) : [],
    common_errors: Array.isArray(n?.common_errors)
      ? n.common_errors.filter((x: string) => (ERROR_LABELS as string[]).includes(x)).slice(0, 2)
      : [],
  }))
  nodes.forEach((n) => {
    if (!n.common_errors.length) n.common_errors = ['跳步'] as ErrorLabel[]
  })

  return {
    solution: {
      method: String(raw?.method ?? '模型独立解答'),
      nodes,
      answer: String(raw?.answer ?? ''),
    },
    derivation: Array.isArray(raw?.derivation)
      ? raw.derivation.map((d: any) => ({
          text: String(d?.text ?? ''),
          latex: typeof d?.latex === 'string' ? d.latex : null,
        }))
      : [],
  }
}

/** 轻量探活：只发 1 token 的请求，用于「模型连接」自检，不产生实质费用 */
export async function probeChat(
  baseUrl: string,
  key: string,
  model: string,
  timeoutMs = 12000,
): Promise<{ ok: boolean; status?: number; error?: string; ms: number }> {
  const started = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        temperature: 0,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: ctrl.signal,
    })
    const ms = Date.now() - started
    if (res.ok) return { ok: true, ms }
    let detail = ''
    try {
      const j: any = await res.json()
      detail = j?.error?.message ?? j?.message ?? ''
    } catch {
      /* ignore */
    }
    return { ok: false, status: res.status, error: detail || `HTTP ${res.status}`, ms }
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? (e.name === 'AbortError' ? '请求超时' : e.message) : '网络异常',
      ms: Date.now() - started,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 费曼填槽/评分：纯文本，温度 0，返回 JSON 对象 */
export async function liveFeynman(input: {
  prompt: string
  payload: string
  timeoutMs: number
}): Promise<any> {
  const content = await postChat(
    env.siliconflow.baseUrl,
    env.siliconflow.keyDeepseek,
    {
      model: env.siliconflow.modelFeynman,
      temperature: 0,
      max_tokens: 2000,
      messages: [
        { role: 'system', content: input.prompt },
        { role: 'user', content: input.payload },
      ],
    },
    input.timeoutMs,
  )
  return parseJsonObject(content)
}

/** ASR：语音转文字（recorded file, 非实时流） */
export async function liveAsr(input: {
  audio: Buffer
  mime: string
  filename: string
  timeoutMs: number
}): Promise<{ text: string }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), input.timeoutMs)
  try {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(input.audio)], { type: input.mime }), input.filename)
    form.append('model', env.siliconflow.modelAsr)
    const res = await fetch(`${env.siliconflow.baseUrl.replace(/\/$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.siliconflow.keyAsr}` },
      body: form,
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new ApiError(502, 'ASR_UPSTREAM_ERROR', `语音转写失败（${res.status}）`, text.slice(0, 160))
    }
    const data = (await res.json()) as any
    return { text: String(data?.text ?? '') }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * OCR 兜底：PaddleOCR-VL 若不可用（非 chat 协议 / 超时），改用智谱视觉模型做同样的版面识别。
 * 返回结果会带 fallback 标记，前端据此提示「单通道降级」，不会伪装成双通道一致。
 */
export async function liveOcrFallback(input: {
  imageBase64: string
  mime: string
  timeoutMs: number
}): Promise<any> {
  const content = await postChat(
    env.zhipu.baseUrl,
    env.zhipu.keyGlm,
    {
      model: env.zhipu.modelGlm,
      temperature: 0,
      max_tokens: 4000,
      messages: [
        {
          role: 'system',
          content:
            '你是试卷版面与公式 OCR 引擎。只识别印刷体题干与公式，不识别手写。只输出 JSON。' +
            '无法辨认处把 conf 设为 0.3 以下，禁止猜测补全。',
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                '输出 {"stem":[{"id":"b1","type":"stem","text":"","bbox":[x,y,w,h],"conf":0.9}],' +
                '"formulas":[{"id":"f1","latex":"","bbox":[x,y,w,h],"conf":0.9}],"layout":{"regions":[]}}',
            },
            { type: 'image_url', image_url: { url: `data:${input.mime};base64,${input.imageBase64}` } },
          ],
        },
      ],
    },
    input.timeoutMs,
  )
  const raw = parseJsonObject(content)
  const stem = Array.isArray(raw?.stem)
    ? raw.stem
        .map((b: any, i: number) => {
          const bbox = bboxOf(b?.bbox)
          return bbox ? { id: String(b?.id ?? `b${i + 1}`), type: 'stem' as const, text: String(b?.text ?? ''), bbox, conf: num(b?.conf, 0.5) } : null
        })
        .filter(Boolean)
    : []
  const formulas = Array.isArray(raw?.formulas)
    ? raw.formulas
        .map((f: any, i: number) => {
          const bbox = bboxOf(f?.bbox)
          return bbox ? { id: String(f?.id ?? `f${i + 1}`), latex: String(f?.latex ?? ''), bbox, conf: num(f?.conf, 0.5) } : null
        })
        .filter(Boolean)
    : []
  if (!stem.length && !formulas.length) throw new ApiError(502, 'OCR_FALLBACK_EMPTY', '视觉兜底也未识别出题干')
  return { stem, formulas, layout: { regions: [] }, fallback: 'glm', layout_source: 'model', conf_source: 'model' }
}

import sharp from 'sharp'
import { ApiError } from '../lib/errors'
import { ERROR_LABELS } from '../types'
import { OCR_SYSTEM_PROMPT, isDegenerateOcrText, normalizeModelText, textToOcrOutput } from '../modules/ocr-text'
import { currentPlatformRequest } from './request'
import type { ModelInput } from './request'
import type { CallInput, Role } from '../gateway'

const JSON_ONLY = '只输出一个 JSON 对象，不要输出解释、不要使用 Markdown 代码块。'

export async function platformCompletion(runtimeServices: { chatCompletion: (input: ModelInput) => Promise<{ content: string }> }, messages: ModelInput['messages'], options: Omit<ModelInput, 'messages'> = {}) {
  const result = await runtimeServices.chatCompletion({ messages, ...options })
  if (typeof result.content !== 'string' || !result.content.trim()) {
    throw new ApiError(502, 'MODEL_EMPTY_OUTPUT', '模型返回空内容')
  }
  return result.content
}

function parseObject(text: string): any {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  try {
    if (start < 0 || end <= start) throw new Error('missing_json')
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    throw new ApiError(502, 'MODEL_BAD_OUTPUT', '模型输出 JSON 解析失败')
  }
}

function num(value: unknown, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function bbox(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length < 4) return null
  const values = value.slice(0, 4).map(Number)
  if (!values.every(Number.isFinite)) return null
  return [values[0], values[1], values[2], values[3]]
}

function structuredOcr(raw: any) {
  const stem = Array.isArray(raw?.stem) ? raw.stem.flatMap((block: any, index: number) => {
    const bounds = bbox(block?.bbox)
    return bounds ? [{ id: String(block?.id ?? `b${index + 1}`), type: 'stem' as const, text: String(block?.text ?? ''), bbox: bounds, conf: num(block?.conf, 0.5) }] : []
  }) : []
  const formulas = Array.isArray(raw?.formulas) ? raw.formulas.flatMap((formula: any, index: number) => {
    const bounds = bbox(formula?.bbox)
    return bounds ? [{ id: String(formula?.id ?? `f${index + 1}`), latex: String(formula?.latex ?? ''), bbox: bounds, conf: num(formula?.conf, 0.5) }] : []
  }) : []
  if (!stem.length && !formulas.length) throw new ApiError(502, 'OCR_EMPTY_OUTPUT', 'OCR 未识别出题干或公式')
  return { stem, formulas, layout: { regions: [] }, layout_source: 'model' as const, conf_source: 'model' as const }
}

export async function platformCall(role: Role, input: CallInput): Promise<unknown> {
  const request = currentPlatformRequest()
  if (!request?.student) throw new ApiError(401, 'UNAUTHORIZED', '请先确认学生身份')
  if (role === 'asr') throw new ApiError(410, 'ASR_UNAVAILABLE', '宿主未提供语音转写，请使用文字作答')
  async function chat(system: string, content: unknown, maxTokens = 4000, timeoutMs = 120000) {
    request!.signal.throwIfAborted()
    return platformCompletion(request!.runtimeServices, [
      { role: 'system', content: system },
      { role: 'user', content },
    ], { maxTokens, timeoutMs, signal: request!.signal })
  }
  function imageContent(text: string) {
    if (!input.imageBase64 || !input.mime) throw new ApiError(400, 'MISSING_IMAGE', '缺少图片数据')
    return [
      { type: 'text', text },
      { type: 'image', image: { data: input.imageBase64, mimeType: input.mime } },
    ]
  }
  if (role === 'ocr') {
    const content = imageContent('转写图片中的印刷体文字与公式。')
    const { data, info } = await sharp(Buffer.from(input.imageBase64!, 'base64'))
      .greyscale().resize({ width: 400, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true })
    let dark = 0
    for (const value of data) if (value < 200) dark++
    if (dark / (info.width * info.height) < 0.0015) {
      throw new ApiError(400, 'OCR_BLANK_IMAGE', '图片近乎空白，没有可识别的印刷体内容', '请重新拍摄：让题目占满画面、避免逆光或纯白纸张')
    }
    try {
      const text = normalizeModelText(await chat(OCR_SYSTEM_PROMPT, content, 2000, 25000))
      if (text.includes('{')) {
        try {
          const raw = parseObject(text)
          if (Array.isArray(raw.stem) && Array.isArray(raw.formulas)) return structuredOcr(raw)
        } catch {}
      }
      if (isDegenerateOcrText(text)) throw new ApiError(502, 'OCR_DEGENERATE', 'OCR 输出退化，判定为无效识别')
      const output = textToOcrOutput(text)
      if (!output.stem.length && !output.formulas.length) throw new ApiError(502, 'OCR_EMPTY_OUTPUT', 'OCR 未识别出题干或公式')
      return output
    } catch (error) {
      request.signal.throwIfAborted()
      const fallback = await chat(
        '你是试卷版面与公式 OCR 引擎。只识别印刷体题干与公式，不识别手写。只输出 JSON。无法辨认处把 conf 设为 0.3 以下，禁止猜测补全。',
        imageContent('输出 {"stem":[{"id":"b1","type":"stem","text":"","bbox":[x,y,w,h],"conf":0.9}],"formulas":[{"id":"f1","latex":"","bbox":[x,y,w,h],"conf":0.9}],"layout":{"regions":[]}}'),
      )
      return { ...structuredOcr(parseObject(fallback)), fallback: 'glm' }
    }
  }
  if (role === 'vision') {
    const raw = parseObject(await chat(
      '你是手写解题过程识别引擎。逐行切片学生的书写步骤，保留原始写法，不要纠正错误、不要补全步骤。被划掉/涂改的内容放进 removed_marks，不要混入 steps。' + JSON_ONLY,
      imageContent('按此 schema 输出：{"steps":[{"idx":1,"text":"","latex":"","bbox":[x,y,w,h],"readable":true,"conf":0.8,"status":"verified"}],"removed_marks":[{"idx":1,"reason":"crossed_out","text":"","bbox":[x,y,w,h]}]}。公式用 LaTeX；看不清的步骤 readable=false、conf<0.4。'),
    ))
    if (!Array.isArray(raw.steps)) throw new ApiError(502, 'MODEL_BAD_OUTPUT', '手写识别输出缺少 steps 数组')
    return {
      steps: raw.steps.map((step: any, index: number) => {
        const readable = step?.readable !== false
        const conf = num(step?.conf, readable ? 0.75 : 0.3)
        return { idx: index + 1, text: String(step?.text ?? ''), latex: typeof step?.latex === 'string' && step.latex.trim() ? step.latex : null, bbox: bbox(step?.bbox), readable, conf, status: !readable ? 'unreadable' : conf < 0.6 ? 'conflict' : 'verified' }
      }),
      removed_marks: Array.isArray(raw.removed_marks) ? raw.removed_marks.map((mark: any, index: number) => ({ idx: index + 1, reason: mark?.reason === 'draft' || mark?.reason === 'margin' ? mark.reason : 'crossed_out', text: String(mark?.text ?? ''), bbox: bbox(mark?.bbox) })) : [],
    }
  }
  if (input.prompt && input.payload) {
    return parseObject(await chat(input.prompt, input.payload, 2000))
  }
  if (!input.stemText) throw new ApiError(400, 'MISSING_STEM', '缺少题干文本')
  const raw = parseObject(await chat(
    '你是高中数学解题助手。只根据题目已知条件作答；证据不足时把 confidence 设为 0.3 并在 basis 说明缺什么，禁止编造条件。' + JSON_ONLY,
    `题目：${input.stemText}\n\n按此 schema 输出：{"method":"","answer":"LaTeX","nodes":[{"node_id":"n1","goal":"","formula":"LaTeX","depends_on":[],"common_errors":["概念误用"]}],"derivation":[{"text":"","latex":""}],"confidence":0.8,"basis":""}。nodes 3-7 个，common_errors 只能取：${ERROR_LABELS.join('、')}。`,
  ))
  if (!Array.isArray(raw.nodes) || !raw.nodes.length) throw new ApiError(502, 'MODEL_BAD_OUTPUT', '解题输出缺少 nodes')
  const nodes = raw.nodes.slice(0, 7).map((node: any, index: number) => {
    const common_errors = Array.isArray(node?.common_errors) ? node.common_errors.filter((label: string) => ERROR_LABELS.some((allowed) => allowed === label)).slice(0, 2) : []
    return { node_id: String(node?.node_id ?? `n${index + 1}`), goal: String(node?.goal ?? ''), formula: String(node?.formula ?? ''), depends_on: Array.isArray(node?.depends_on) ? node.depends_on.map(String) : [], common_errors: common_errors.length ? common_errors : ['跳步'] }
  })
  return {
    solution: { method: String(raw.method ?? '模型独立解答'), nodes, answer: String(raw.answer ?? '') },
    derivation: Array.isArray(raw.derivation) ? raw.derivation.map((step: any) => ({ text: String(step?.text ?? ''), latex: typeof step?.latex === 'string' ? step.latex : null })) : [],
  }
}

import sharp from 'sharp'
import { ApiError } from '../lib/errors'
import { ERROR_LABELS } from '../types'
import { OCR_SYSTEM_PROMPT, isDegenerateOcrText, normalizeModelText, textToOcrOutput } from '../modules/ocr-text'
import { currentRequest, platformCompletion, type ModelMessage } from '../host-context'
import type { ErrorLabel, OcrBlock, OcrFormula, RemovedMark, SolutionNode, VisionStep } from '../types'
import type { OcrOutput, VisionOutput } from './mock'

const JSON_ONLY = '只输出一个 JSON 对象，不要输出解释、不要使用 Markdown 代码块。'
async function chat(messages: ModelMessage[], timeoutMs: number, maxTokens = 4000): Promise<string> {
  const request = currentRequest()
  if (!request.context.student) throw new ApiError(401, 'UNAUTHORIZED', '请先学生登录')
  try {
    return await platformCompletion(request.runtimeServices, messages, { timeoutMs, maxTokens, signal: request.signal })
  } catch (error) {
    if (request.signal.aborted) throw error
    throw new ApiError(502, 'MODEL_UPSTREAM_ERROR', '平台模型处理失败，请稍后重试', error instanceof Error ? error.message : undefined)
  }
}
function balanceJson(src: string): string {
  let out = src, inStr = false, esc = false
  const stack: string[] = []
  for (const ch of out) {
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue }
    if (ch === '"') inStr = true
    else if (ch === '{' || ch === '[') stack.push(ch)
    else if (ch === '}' || ch === ']') stack.pop()
  }
  if (inStr) out += '"'
  while (stack.length) out += stack.pop() === '{' ? '}' : ']'
  return out
}
function parseJsonObject(text: string): any {
  const raw = String(text || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/i, '').trim()
  const start = raw.indexOf('{'), end = raw.lastIndexOf('}')
  for (const candidate of [start >= 0 && end > start ? raw.slice(start, end + 1) : '', start >= 0 ? balanceJson(raw.slice(start)) : '', balanceJson(raw)].filter(Boolean)) {
    try { return JSON.parse(candidate) } catch { /* 尝试下一个候选 */ }
  }
  throw new ApiError(502, 'MODEL_BAD_OUTPUT', '模型输出 JSON 解析失败')
}
function num(value: unknown, fallback: number): number { const n = Number(value); return Number.isFinite(n) ? n : fallback }
function bboxOf(value: unknown): [number, number, number, number] | null {
  if (!Array.isArray(value) || value.length < 4) return null
  return [num(value[0], 0), num(value[1], 0), num(value[2], 0), num(value[3], 0)]
}
function removedReason(value: unknown): RemovedMark['reason'] {
  switch (value) {
    case 'crossed_out': case 'draft': case 'margin': return value
    default: return 'crossed_out'
  }
}
function structuredOcrOrNull(text: string): OcrOutput | null {
  if (!text.includes('{') || !text.includes('}')) return null
  try {
    const raw = parseJsonObject(text)
    if (!Array.isArray(raw?.stem) || !Array.isArray(raw?.formulas)) return null
    const stem: OcrBlock[] = [], formulas: OcrFormula[] = []
    raw.stem.forEach((b: any, i: number) => {
      const bbox = bboxOf(b?.bbox)
      if (bbox) stem.push({ id: String(b?.id ?? `b${i + 1}`), type: 'stem', text: String(b?.text ?? ''), bbox, conf: num(b?.conf, 0.5) })
    })
    raw.formulas.forEach((f: any, i: number) => {
      const bbox = bboxOf(f?.bbox)
      if (bbox) formulas.push({ id: String(f?.id ?? `f${i + 1}`), latex: String(f?.latex ?? ''), bbox, conf: num(f?.conf, 0.5) })
    })
    return stem.length || formulas.length ? { stem, formulas, layout: { regions: [] }, layout_source: 'model', conf_source: 'model' } : null
  } catch { return null }
}
async function assertNotBlank(imageBase64: string): Promise<void> {
  const { data, info } = await sharp(Buffer.from(imageBase64, 'base64')).greyscale().resize({ width: 400, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true })
  let dark = 0
  for (const byte of data) if (byte < 200) dark++
  if (dark / (info.width * info.height) < 0.0015) throw new ApiError(400, 'OCR_BLANK_IMAGE', '图片近乎空白，没有可识别的印刷体内容', '请重新拍摄：让题目占满画面、避免逆光或纯白纸张')
}
interface ImageInput { imageBase64: string; mime: string; timeoutMs: number }
function imageMessage(text: string, input: ImageInput): ModelMessage {
  return { role: 'user', content: [{ type: 'text', text }, { type: 'image', image: { data: input.imageBase64, mimeType: input.mime } }] }
}
export async function liveOcr(input: ImageInput): Promise<OcrOutput> {
  await assertNotBlank(input.imageBase64)
  const content = await chat([{ role: 'system', content: OCR_SYSTEM_PROMPT }, imageMessage('转写图片中的印刷体文字与公式。', input)], input.timeoutMs, 2000)
  const text = normalizeModelText(content)
  const structured = structuredOcrOrNull(text)
  if (structured) return structured
  if (isDegenerateOcrText(text)) throw new ApiError(502, 'OCR_DEGENERATE', 'OCR 输出退化（重复符号），判定为无效识别', '已自动切换视觉兜底；若持续出现，请稍后重试')
  const out = textToOcrOutput(text)
  if (!out.stem.length && !out.formulas.length) throw new ApiError(502, 'OCR_EMPTY_OUTPUT', 'OCR 未识别出题干或公式')
  return out
}
function parseVisionOutput(content: string): VisionOutput {
  const raw = parseJsonObject(content)
  if (!Array.isArray(raw?.steps)) throw new ApiError(502, 'MODEL_BAD_OUTPUT', '手写识别输出缺少 steps 数组')
  const steps: VisionStep[] = raw.steps.map((s: any, i: number) => {
    const readable = s?.readable !== false, conf = num(s?.conf, readable ? 0.75 : 0.3)
    return { idx: i + 1, text: String(s?.text ?? ''), latex: typeof s?.latex === 'string' && s.latex.trim() ? s.latex : null, bbox: bboxOf(s?.bbox), readable, conf, status: !readable ? 'unreadable' : conf < 0.6 ? 'conflict' : 'verified' }
  })
  const removed_marks: RemovedMark[] = []
  if (Array.isArray(raw?.removed_marks)) raw.removed_marks.forEach((r: any, i: number) => {
    const bbox = bboxOf(r?.bbox)
    if (bbox) removed_marks.push({ idx: Number(r?.idx ?? i + 1), reason: removedReason(r?.reason), text: String(r?.text ?? ''), bbox })
  })
  return { steps, removed_marks }
}
const VISION_SYSTEM = '你是手写解题过程识别引擎。图片可能整体被旋转（0/90/180/270 度），请按文字实际方向阅读，不要按画面方向。' + '逐行切片学生的书写步骤，保留原始写法，不要纠正错误、不要补全步骤。' + '被划掉/涂改的内容放进 removed_marks，不要混入 steps。只输出一个 JSON 对象，禁止在 steps 里再嵌套 steps。' + JSON_ONLY
const VISION_USER = '按此 schema 输出：{"steps":[{"idx":1,"text":"","latex":"","bbox":[x,y,w,h],"readable":true,"conf":0.8,' + '"status":"verified"}],"removed_marks":[{"idx":1,"reason":"crossed_out","text":"","bbox":[x,y,w,h]}]}。' + '公式用 LaTeX；看不清的步骤 readable=false、conf<0.4。'
export async function liveVision(input: ImageInput): Promise<VisionOutput> {
  return parseVisionOutput(await chat([{ role: 'system', content: VISION_SYSTEM }, imageMessage(VISION_USER, input)], input.timeoutMs, 8000))
}
export async function liveReason(input: { stemText: string; timeoutMs: number; evidence?: string; retryNote?: string }): Promise<{
  solution: { method: string; nodes: SolutionNode[]; answer: string }; derivation: { text: string; latex: string | null }[]; knowledge_points: string[]; confidence: number | null; basis: string;
}> {
  const evidence = String(input.evidence ?? '').trim(), retry = String(input.retryNote ?? '').trim()
  const content = await chat([
    { role: 'system', content: '你是高中数学解题助手。只根据题目已知条件作答；证据不足时把 confidence 设为 0.3 并在 basis 说明缺什么，禁止编造条件。' + (evidence ? '\n用户会给出联网检索材料：只把它当作线索，必须自己验算，材料与题目冲突时以题目为准。' : '') + (retry ? '\n这是修订轮：上一次的结论与推导不自洽，请重新审题、逐步核对。' : '') + JSON_ONLY },
    { role: 'user', content: `题目：${input.stemText}\n` + (evidence ? `\n联网检索材料（可能不准确，仅供线索）：\n${evidence}\n` : '') + (retry ? `\n修订要求：${retry}\n` : '') + '\n按此 schema 输出：{"method":"","answer":"LaTeX","knowledge_points":[""],"nodes":[{"node_id":"n1","goal":"","formula":"LaTeX","depends_on":[],"common_errors":["概念误用"],"pass_criteria":"","misconceptions":[{"id":"m1","claim":""}],"mutation_candidates":[{"op":"","from":"","to":""}]}],"derivation":[{"text":"","latex":""}],"confidence":0.8,"basis":""}。' + 'nodes 3-7 个；pass_criteria 写"写对什么算过这一步"（可为空字符串）；misconceptions 给 1-2 条本题常见错法；mutation_candidates 给 1 条可替换的条件；common_errors 只能取：' + ERROR_LABELS.join('、') + '。' },
  ], input.timeoutMs, 8000)
  const raw = parseJsonObject(content)
  if (!Array.isArray(raw?.nodes) || !raw.nodes.length) throw new ApiError(502, 'MODEL_BAD_OUTPUT', '解题输出缺少 nodes')
  const nodes: SolutionNode[] = raw.nodes.slice(0, 7).map((n: any, i: number) => ({
    node_id: String(n?.node_id ?? `n${i + 1}`), goal: String(n?.goal ?? ''), formula: String(n?.formula ?? ''),
    depends_on: Array.isArray(n?.depends_on) ? n.depends_on.map(String) : [],
    common_errors: Array.isArray(n?.common_errors) ? n.common_errors.filter((x: string) => (ERROR_LABELS as string[]).includes(x)).slice(0, 2) : [],
    pass_criteria: typeof n?.pass_criteria === 'string' && n.pass_criteria.trim() ? n.pass_criteria.trim() : undefined,
    misconceptions: Array.isArray(n?.misconceptions) ? n.misconceptions.map((m: any, j: number) => ({ id: String(m?.id ?? `m${j + 1}`), claim: String(m?.claim ?? '') })).filter((m: { claim: string }) => m.claim).slice(0, 2) : undefined,
    mutation_candidates: Array.isArray(n?.mutation_candidates) ? n.mutation_candidates.map((m: any) => ({ op: String(m?.op ?? ''), from: String(m?.from ?? ''), to: String(m?.to ?? '') })).filter((m: { from: string; to: string }) => m.from && m.to).slice(0, 1) : undefined,
  }))
  nodes.forEach((n) => { if (!n.common_errors.length) n.common_errors = ['跳步'] as ErrorLabel[] })
  return {
    solution: { method: String(raw?.method ?? '模型独立解答'), nodes, answer: String(raw?.answer ?? '') },
    derivation: Array.isArray(raw?.derivation) ? raw.derivation.map((d: any) => ({ text: String(d?.text ?? ''), latex: typeof d?.latex === 'string' ? d.latex : null })) : [],
    knowledge_points: Array.isArray(raw?.knowledge_points) ? raw.knowledge_points.map((k: any) => String(k ?? '')).filter(Boolean).slice(0, 6) : [],
    confidence: Number.isFinite(Number(raw?.confidence)) ? Number(raw.confidence) : null, basis: String(raw?.basis ?? ''),
  }
}
export async function liveFeynmanProbe(input: { payload: string; timeoutMs: number }): Promise<{ probes: { probe_text: string; target_error: string; key_idea: string; difficulty: number; probe_type: string }[] }> {
  const content = await chat([
    { role: 'system', content: '你在为一道错题设计"追问"，用途是检验学生是否真的理解，而不是让学生复述答案。' + '追问要直击：①本次错误所在步骤的错因；②这一步的关键思路；③本题难点。' + '每条 ≤60 字、第一人称、口语化，禁止"请解释/请说明/请指出/请回答"。' + '同时给出 target_error（七类错因之一）、key_idea（这一步为什么必须这么做）、difficulty（1-3）。' + JSON_ONLY },
    { role: 'user', content: `上下文：${input.payload}\n\n按此 schema 输出：{"probes":[{"probe_text":"","target_error":"概念误用",` + '"key_idea":"","difficulty":2,"probe_type":"causality"}]}。probe_type 取：counterexample/boundary/causality/transfer；target_error 只能取：' + ERROR_LABELS.join('、') + '。最多 3 条。' },
  ], input.timeoutMs)
  const raw = parseJsonObject(content)
  const rows = Array.isArray(raw?.probes) ? raw.probes : []
  const probes = rows.map((p: any) => ({ probe_text: String(p?.probe_text ?? '').trim(), target_error: String(p?.target_error ?? '').trim(), key_idea: String(p?.key_idea ?? '').trim(), difficulty: Math.min(3, Math.max(1, Number(p?.difficulty) || 2)), probe_type: String(p?.probe_type ?? 'causality') })).filter((p: { probe_text: string }) => p.probe_text).slice(0, 3)
  if (!probes.length) throw new ApiError(502, 'MODEL_BAD_OUTPUT', '追问生成结果为空')
  return { probes }
}
export async function liveFeynman(input: { prompt: string; payload: string; timeoutMs: number }): Promise<any> {
  return parseJsonObject(await chat([{ role: 'system', content: input.prompt }, { role: 'user', content: input.payload }], input.timeoutMs, 2000))
}
export async function liveOcrFallback(input: ImageInput): Promise<OcrOutput> {
  const content = await chat([
    { role: 'system', content: '你是试卷 OCR 引擎。只转写图片中的印刷体文字与公式，不转写手写笔迹。图片可能旋转，请按文字实际方向阅读。只输出 JSON，不要 Markdown 代码块。看不清就少写，禁止猜测补全。' },
    imageMessage('输出 {"stem":[{"id":"b1","type":"stem","text":"","bbox":[x,y,w,h],"conf":0.9}],"formulas":[{"id":"f1","latex":"","bbox":[x,y,w,h],"conf":0.9}],"layout":{"regions":[]}}。', input),
  ], input.timeoutMs, 1500)
  const raw = parseJsonObject(content)
  const stem: OcrBlock[] = Array.isArray(raw?.stem) ? raw.stem.map((b: any, i: number) => ({ id: String(b?.id ?? `b${i + 1}`), type: 'stem', text: String(b?.text ?? ''), bbox: bboxOf(b?.bbox) ?? [0, 0, 0, 0], conf: num(b?.conf, 0.5) })).filter((b: OcrBlock) => b.text) : []
  const formulas: OcrFormula[] = Array.isArray(raw?.formulas) ? raw.formulas.map((f: any, i: number) => ({ id: String(f?.id ?? `f${i + 1}`), latex: String(f?.latex ?? ''), bbox: bboxOf(f?.bbox) ?? [0, 0, 0, 0], conf: num(f?.conf, 0.5) })).filter((f: OcrFormula) => f.latex) : []
  if (!stem.length && !formulas.length) throw new ApiError(502, 'OCR_FALLBACK_EMPTY', '视觉兜底也未识别出题干')
  return { stem, formulas, layout: { regions: [] }, fallback: 'platform-vision', layout_source: 'model', conf_source: 'model' }
}

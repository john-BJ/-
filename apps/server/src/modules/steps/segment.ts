import { env } from '../../env'
import type { CallTrace } from '../../gateway'
import { call } from '../../gateway'
import type { BBox, LogicalStep, VisionStep } from '../../types'

/**
 * 学生步骤逻辑分步（需求②的第一步）。
 *
 * 口径变了：识别阶段只负责「学生写了什么」（逐行切片、原样转写），
 * 分步是在拿到全部内容之后，按**学生自己的书写逻辑**重新划分：
 *
 *  - 有显式标记（①②、（1）、解法一、综上…）→ 标记处必断；
 *  - 上一行没写完（以运算符/等号/逗号结尾）、下一行是接续（以运算符/右括号开头）→ 合并；
 *  - 只有标记没有内容的行（如「（2）」）→ 与下一行合并，避免出现空步；
 *  - 一条逻辑步最多合并 maxLinesPerStep 行，防止整页并成一步。
 *
 * 规则分步是可回放、免费的；模型复核（STEP_SEGMENT_AI=1）只做纠偏，
 * 且必须返回「完整覆盖所有切片、顺序不变」的划分，否则整份丢弃、保留规则结果。
 */

const MARKER_RE = /^(?:[①②③④⑤⑥⑦⑧⑨⑩]|[（(]\s*\d{1,2}\s*[)）]|\d{1,2}[、.．]|解法?\s*[一二三四\d]|法[一二三四]|解[:：]|证明[:：]|综上|所以|因此|故|则|由|因为|又|而|即)/

const OPEN_TAIL = /(?:[+\-×÷*/=<>≤≥≈≠→⇒⟹,，、&（(\[{]|\\left|\\cdot|\\times|\\div)$/
const OPEN_HEAD = /^[+\-×÷=<>≤≥≈≠→⇒)）\]}、，,]/

export function markerOf(text: string): string | null {
  const m = MARKER_RE.exec(String(text ?? '').trim())
  return m ? m[0] : null
}

/** 只有标记、没有实际内容（如「（2）」「②」） */
function isMarkerOnly(text: string): boolean {
  const t = String(text ?? '').trim()
  const marker = markerOf(t)
  if (!marker) return false
  return t.slice(marker.length).replace(/[。．.、:：\s]/g, '').length === 0
}

function tailOf(step: VisionStep): string {
  return String(step.latex ?? step.text ?? '').trim().slice(-24)
}

function headOf(step: VisionStep): string {
  return String(step.latex ?? step.text ?? '').trim().slice(0, 24)
}

function mergeBBox(list: VisionStep[]): BBox | null {
  const boxes = list.map((s) => s.bbox).filter(Boolean) as BBox[]
  if (!boxes.length) return null
  const x = Math.min(...boxes.map((b) => b[0]))
  const y = Math.min(...boxes.map((b) => b[1]))
  const x2 = Math.max(...boxes.map((b) => b[0] + b[2]))
  const y2 = Math.max(...boxes.map((b) => b[1] + b[3]))
  return [x, y, x2 - x, y2 - y]
}

const HAS_CN = /[\u4e00-\u9fff]/

/**
 * 合并步骤时的 text 清洗：纯公式行（无中文叙述）已有 latex 承载时不再重复写进 text，
 * 避免识别公式原文混在中文叙述里，确认页渲染成密集符号堆叠。
 */
function cleanTextParts(items: VisionStep[]): string {
  const kept: string[] = []
  for (const s of items) {
    const t = String(s.text ?? '').trim()
    if (!t) continue
    if (!HAS_CN.test(t) && String(s.latex ?? '').trim()) continue
    kept.push(t)
  }
  return kept.join('；')
}

export function buildLogicalSteps(lines: VisionStep[], groups: number[][], by: 'rule' | 'ai' = 'rule'): LogicalStep[] {
  const byIdx = new Map(lines.map((l) => [l.idx, l]))
  const out: LogicalStep[] = []
  for (const group of groups) {
    const items = group.map((i) => byIdx.get(i)).filter(Boolean) as VisionStep[]
    if (!items.length) continue
    const text = cleanTextParts(items)
    const latex = items.map((s) => s.latex).filter(Boolean).join('\\\\')
    out.push({
      idx: out.length + 1,
      lines: items.map((s) => s.idx),
      text,
      latex: latex || null,
      bbox: mergeBBox(items),
      conf: Math.min(...items.map((s) => s.conf)),
      marker: items.map((s) => markerOf(s.text)).find(Boolean) ?? null,
      by,
    })
  }
  return out
}

/** 规则分步：返回每组包含的切片序号（按书写顺序，连续） */
export function groupLinesByLogic(lines: VisionStep[], maxLines = env.steps.maxLinesPerStep): number[][] {
  const groups: number[][] = []
  let current: VisionStep[] = []

  for (const line of lines) {
    if (!current.length) {
      current = [line]
      continue
    }
    const prev = current[current.length - 1]
    const marker = markerOf(line.text)
    // 默认「一行一步」，只有在明确是接续时（上一行没写完 / 本行以运算符开头 / 上一行是「（2）」这类空标记）才合并
    const continues = isMarkerOnly(prev.text) || (!marker && (OPEN_TAIL.test(tailOf(prev)) || OPEN_HEAD.test(headOf(line))))
    if (!continues || current.length >= maxLines) {
      groups.push(current.map((s) => s.idx))
      current = [line]
    } else {
      current.push(line)
    }
  }
  if (current.length) groups.push(current.map((s) => s.idx))

  // 兜底：切片数为 0 时返回空；切片有内容却分不出组时，一行一组（宁可多步也不丢步骤）
  const covered = groups.flat()
  const missing = lines.map((l) => l.idx).filter((i) => !covered.includes(i))
  if (missing.length) groups.push(missing)
  return groups
}

export function segmentLogicalSteps(lines: VisionStep[], opts: { maxLines?: number } = {}): LogicalStep[] {
  return buildLogicalSteps(lines, groupLinesByLogic(lines, opts.maxLines ?? env.steps.maxLinesPerStep), 'rule')
}

const SEGMENT_PROMPT =
  '你是学生解题过程的分步器。输入按书写顺序排列的行（含识别文本与 LaTeX）。' +
  '请按学生自己的解题逻辑把这些行划分成若干步：一次变形/一次推导算一步，' +
  '一句结论连同它依赖的算式算同一步；不要把一道完整的推导拆碎，也不要把两个独立结论并成一步。' +
  '必须覆盖全部行、顺序不变、不重复、不遗漏。输出 JSON：{"groups":[[1,2],[3],[4,5]]}（元素是行的序号）。'

/**
 * 模型复核分步：只在开启 STEP_SEGMENT_AI 时调用。
 * 校验：并集必须正好等于全部切片、每个切片只出现一次、组内顺序递增；不满足则丢弃。
 */
export async function refineSegmentsWithAI(lines: VisionStep[], trace: CallTrace[] = []): Promise<LogicalStep[]> {
  const fallback = segmentLogicalSteps(lines)
  if (!env.steps.segmentAi || lines.length < 3) return fallback
  try {
    const payload = JSON.stringify({
      lines: lines.map((l) => ({ idx: l.idx, text: l.text.slice(0, 200), latex: l.latex ?? '' })),
    })
    const raw = await call<{ groups: number[][] }>('segment', { prompt: SEGMENT_PROMPT, payload }, trace)
    const groups = (raw?.groups ?? []).map((g) => g.map(Number).filter((n) => Number.isFinite(n)))
    const flat = groups.flat().sort((a, b) => a - b)
    const expected = lines.map((l) => l.idx).sort((a, b) => a - b)
    const valid =
      flat.length === expected.length &&
      flat.every((n, i) => n === expected[i]) &&
      groups.every((g) => g.every((n, i) => i === 0 || n > g[i - 1]))
    if (!valid) return fallback
    return buildLogicalSteps(lines, groups, 'ai')
  } catch {
    return fallback
  }
}

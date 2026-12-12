/**
 * 离线校验：题库里每一个会被 KaTeX 渲染的文本，在页面的切分逻辑下是否真能渲染。
 * 用法：npx tsx scripts/check-formulas.ts
 */
import fs from 'node:fs'
import path from 'node:path'
import katex from 'katex'
import { splitMixed } from '../apps/web/src/lib/mixed'

type Node = { title?: string; formula?: string; note?: string }
type Q = {
  question_id: string
  stem?: string
  stem_plain?: string
  options?: { label: string; text?: string }[]
  answer?: string
  analysis?: string
  solution_nodes?: Node[]
}

const FILE = path.resolve('assets/bank/questions.json')
const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'))
const items: Q[] = Array.isArray(raw) ? raw : raw.items

function ok(latex: string): boolean {
  try {
    katex.renderToString(latex, { displayMode: false, throwOnError: true, strict: 'ignore' as any, trust: false, output: 'html' })
    return true
  } catch {
    return false
  }
}

/** 与 MathText 完全一致的渲染切分 */
function badParts(text: string): string[] {
  if (!text || !text.trim()) return []
  const bad: string[] = []
  if (text.includes('$')) {
    for (const p of text.split(/(\$[^$]+\$)/g)) {
      if (p.length > 2 && p.startsWith('$') && p.endsWith('$') && !ok(p.slice(1, -1))) bad.push(p)
    }
    return bad
  }
  for (const p of splitMixed(text)) {
    if (p.kind === 'math' && /[\\^_{}]/.test(p.value) && !/^[\s_]+$/.test(p.value) && !ok(p.value)) {
      bad.push(p.value)
    }
  }
  return bad
}

const fails: { id: string; field: string; part: string }[] = []
let checked = 0
for (const q of items) {
  const fields: [string, string | undefined][] = [
    ['stem', q.stem],
    ['stem_plain', q.stem_plain],
    ['answer', q.answer],
    ['analysis', q.analysis],
  ]
  for (const o of q.options ?? []) fields.push([`option.${o.label}`, o.text])
  for (const n of q.solution_nodes ?? []) {
    fields.push([`node.${n.title ?? ''}.formula`, n.formula])
    fields.push([`node.${n.title ?? ''}.note`, n.note])
  }
  for (const [field, text] of fields) {
    if (!text) continue
    checked += 1
    for (const part of badParts(text)) fails.push({ id: q.question_id, field, part: part.slice(0, 80) })
  }
}

const byField: Record<string, number> = {}
for (const f of fails) {
  const k = f.field.split('.')[0]
  byField[k] = (byField[k] ?? 0) + 1
}

const report = {
  file: FILE,
  questions: items.length,
  fields_checked: checked,
  failing_parts: fails.length,
  by_field: byField,
  sample: fails.slice(0, 15),
  distinct_questions: new Set(fails.map((f) => f.id)).size,
}
fs.writeFileSync(path.resolve('data/bank/formula-check.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify({ ...report, sample: undefined }, null, 2))
console.log(JSON.stringify(report.sample.slice(0, 8), null, 2))

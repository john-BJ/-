import { canonMath } from './similarity'

/**
 * 比较方向判定（V0.9.4）。
 *
 * 背景：旧规则只要「学生的比较运算符序列」与标准解节点不同，就直接判 `wrong/符号错误`
 * 并跳过后面的等价与模型核验——链式比较、等式链、中间量推导都会被误判（连全对样本也会被判错）。
 *
 * 新口径：只有能确认「同一组对象、比较方向写反」时才判符号错误，例如：
 *   - 学生 `2^{0.3}>2^{0.5}` 对标准 `2^{0.3}<2^{0.5}`；
 *   - 学生 `b>a` 对标准 `a<b`；
 *   - 学生把 `0.3<0.5 ⇒ 2^{0.3}>2^{0.5}` 的结论写反（分句后同样能识别）。
 * 其余「序列不同」一律返回 false，交给 SymPy 等价或模型按判据核验，禁止直接给 verdict。
 */

const OP_ALIAS: [RegExp, string][] = [
  [/\\geqslant|\\geq|≥/g, '>='],
  [/\\leqslant|\\leq|≤/g, '<='],
  [/\\neq|≠/g, '!='],
  [/\\lt(?![a-zA-Z])/g, '<'],
  [/\\gt(?![a-zA-Z])/g, '>'],
]

function normalizeExpr(v: string): string {
  let t = String(v ?? '').trim()
  t = t.replace(/\\left|\\right/g, '')
  t = t.replace(/\\,|\\;|\\!|\\quad|\\qquad|\\ /g, ' ')
  for (const [re, to] of OP_ALIAS) t = t.replace(re, to)
  return t.replace(/\s+/g, '')
}

/** 比较符左右互换时的等价写法（`1<x` 与 `x>1` 同义） */
function sideFlip(op: string): string | null {
  switch (op) {
    case '<':
      return '>'
    case '>':
      return '<'
    case '<=':
      return '>='
    case '>=':
      return '<='
    case '=':
      return '='
    case '!=':
      return '!='
    default:
      return null
  }
}

function isLessOp(op: string): boolean {
  return op === '<' || op === '<='
}

function isGreaterOp(op: string): boolean {
  return op === '>' || op === '>='
}

/** 方向相反：小于族 ↔ 大于族（`≥` 与 `<` 也算方向反，如「不小于」写成「小于」） */
function isOppositeDirection(a: string, b: string): boolean {
  return (isLessOp(a) && isGreaterOp(b)) || (isGreaterOp(a) && isLessOp(b))
}

interface Relation {
  left: string
  op: string
  right: string
}

function operandOf(raw: string): string {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  const canon = canonMath(trimmed)
  return canon || normalizeExpr(trimmed)
}

function toRelations(expr: string): Relation[] | null {
  const t = normalizeExpr(expr)
  if (!t || !/(>=|<=|!=|[<>=])/.test(t)) return null
  const parts = t.split(/(>=|<=|!=|[<>=])/)
  if (parts.length < 3 || parts.length % 2 === 0) return null
  const out: Relation[] = []
  for (let i = 1; i < parts.length; i += 2) {
    const left = operandOf(parts[i - 1] ?? '')
    const right = operandOf(parts[i + 1] ?? '')
    const op = parts[i]
    if (!left || !right || !op) return null
    out.push({ left, op, right })
  }
  return out
}

/** 按蕴含箭头与「或」拆成独立分句：一个学生的推导可能包含多个结论 */
function splitClauses(expr: string): string[] {
  let t = String(expr ?? '')
  t = t.replace(/\\Leftrightarrow|\\Longleftrightarrow|\\iff|\\Rightarrow|\\Longrightarrow|\\rightarrow|\\longrightarrow|\\to(?![a-zA-Z])/g, '\u0001')
  t = t.replace(/\\text\{\s*(?:或|or)\s*\}|\\lor(?![a-zA-Z])/g, '\u0001')
  // 逗号/分号连接的多段结论（「2^{0.3}>2^{0.5}，即 a>b」「a>1, b<1」）也拆开逐段比对
  t = t.replace(/[，,；;]/g, '\u0001')
  return t
    .split('\u0001')
    .map((x) => x.trim())
    .filter(Boolean)
}

function pairKey(l: string, r: string): string {
  return l <= r ? `${l}\u0000${r}` : `${r}\u0000${l}`
}

/** 两组关系是否「对象完全相同、方向全部相反或相同且至少一处相反」 */
function relationsReversed(stud: Relation[], std: Relation[]): boolean {
  const stdMap = new Map<string, Relation>()
  for (const r of std) {
    const k = pairKey(r.left, r.right)
    if (stdMap.has(k)) return false // 同一对对象出现多次：不猜
    stdMap.set(k, r)
  }
  const used = new Set<string>()
  let flipped = false
  for (const u of stud) {
    const k = pairKey(u.left, u.right)
    const m = stdMap.get(k)
    if (!m || used.has(k)) return false
    used.add(k)
    // 把学生的关系整理到标准解的左右顺序，再比方向
    let uop = u.op
    if (!(u.left === m.left && u.right === m.right)) {
      const f = sideFlip(uop)
      if (!f) return false
      uop = f
    }
    if (uop === m.op) continue
    if (isOppositeDirection(uop, m.op)) {
      flipped = true
      continue
    }
    return false
  }
  return flipped
}

export function isReversedComparison(student: string, standard: string): boolean {
  const stuClauses = splitClauses(student)
    .map(toRelations)
    .filter(Boolean) as Relation[][]
  const stdClauses = splitClauses(standard)
    .map(toRelations)
    .filter(Boolean) as Relation[][]
  if (!stuClauses.length || !stdClauses.length) return false
  for (const sRels of stdClauses) {
    for (const uRels of stuClauses) {
      if (uRels.length === sRels.length && relationsReversed(uRels, sRels)) return true
    }
  }
  return false
}

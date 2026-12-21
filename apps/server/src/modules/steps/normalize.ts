import { SOLUTION_STAGES, type SolutionNode, type SolutionStage, type StandardSolution } from '../../types'
import { stripMathDelims } from '../../lib/math-delims'

/**
 * 三种答案来源（题库 / 官方抓取 / 模型自解）的统一节点适配器。
 *
 * 口径：
 * - node_id 重排为连续 n1…nN（展示序号与 node_id 数字号一致，错步标记按这个序号存）；
 * - depends_on 引用重写到新 node_id；无效引用移除，整条依赖断链时回退为依赖上一步；
 * - 按 depends_on 做稳定拓扑排序（同层按原顺序）；
 * - total_steps 恒等于 nodes.length，声明值不一致时修正并记 warnings；
 * - stage / summary 可选字段：缺省或非法一律视为空，不阻塞旧数据。
 */
export interface NormalizeNodesOptions {
  total_steps?: number | null
}

export interface NormalizeNodesResult {
  nodes: SolutionNode[]
  total_steps: number
  warnings: string[]
}

export function isSolutionStage(v: unknown): v is SolutionStage {
  return typeof v === 'string' && (SOLUTION_STAGES as string[]).includes(v)
}

export function normalizeStage(v: unknown): SolutionStage | '' {
  return isSolutionStage(v) ? v : ''
}

/** 一句白话概括：去空白、最多 30 字（按字符计），空串返回 undefined */
export function normalizeSummary(v: unknown, max = 30): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = Array.from(v.trim()).slice(0, max).join('').trim()
  return s || undefined
}

export function normalizeNodes(input: SolutionNode[] | null | undefined, opts: NormalizeNodesOptions = {}): NormalizeNodesResult {
  const warnings: string[] = []
  const raw = (Array.isArray(input) ? input : []).filter((n) => n && typeof n === 'object') as SolutionNode[]
  const total = raw.length

  if (!total) {
    const declared = opts.total_steps
    if (declared !== undefined && declared !== null && Number(declared) !== 0) {
      warnings.push(`total_steps=${declared} 与节点数 0 不一致，已修正为 0`)
    }
    return { nodes: [], total_steps: 0, warnings }
  }

  const rawIds = raw.map((n, i) => (typeof n.node_id === 'string' && n.node_id.trim() ? n.node_id.trim() : `__node_${i}`))
  const idToIndex = new Map<string, number>()
  rawIds.forEach((id, i) => {
    if (!idToIndex.has(id)) idToIndex.set(id, i)
  })

  // 有效依赖（指向存在的其它节点）
  const depSets = raw.map((n, i) => {
    const set = new Set<number>()
    for (const d of Array.isArray(n.depends_on) ? n.depends_on : []) {
      const j = idToIndex.get(String(d))
      if (j != null && j !== i) set.add(j)
    }
    return set
  })

  // 稳定拓扑排序：Kahn，同层按原顺序取最小下标
  const indeg = raw.map((_, i) => depSets[i].size)
  const children: number[][] = raw.map(() => [])
  depSets.forEach((deps, i) => {
    for (const d of deps) children[d].push(i)
  })
  const ready: number[] = []
  indeg.forEach((d, i) => {
    if (d === 0) ready.push(i)
  })
  ready.sort((a, b) => a - b)
  const ordered: number[] = []
  const used = new Set<number>()
  while (ready.length) {
    const i = ready.shift()!
    if (used.has(i)) continue
    used.add(i)
    ordered.push(i)
    for (const c of children[i]) {
      indeg[c]--
      if (indeg[c] === 0) {
        ready.push(c)
        ready.sort((a, b) => a - b)
      }
    }
  }
  if (ordered.length < total) {
    warnings.push('步骤依赖存在环，已按原顺序排列')
    for (let i = 0; i < total; i++) if (!used.has(i)) ordered.push(i)
  }

  const pos = new Map<number, number>()
  ordered.forEach((rawIdx, newPos) => pos.set(rawIdx, newPos))

  const nodes: SolutionNode[] = ordered.map((rawIdx, newPos) => {
    const n = raw[rawIdx]
    const origDeps = Array.isArray(n.depends_on) ? n.depends_on.map(String).filter(Boolean) : []
    const invalidIds: string[] = []
    const nextDeps = new Set<number>()
    for (const d of origDeps) {
      const j = idToIndex.get(d)
      if (j == null || j === rawIdx) {
        invalidIds.push(d)
        continue
      }
      const p = pos.get(j)
      if (p != null && p !== newPos) nextDeps.add(p + 1)
    }
    let depNums = Array.from(nextDeps).sort((a, b) => a - b)
    if (invalidIds.length) {
      if (!depNums.length && newPos > 0) {
        depNums = [newPos]
        warnings.push(`第 ${newPos + 1} 步依赖断链（${invalidIds.join('、')}），已修复为依赖第 ${newPos} 步`)
      } else {
        warnings.push(`第 ${newPos + 1} 步存在无效依赖（${invalidIds.join('、')}），已移除`)
      }
    }

    const out: SolutionNode = {
      ...n,
      node_id: `n${newPos + 1}`,
      goal: typeof n.goal === 'string' ? n.goal : String(n.goal ?? ''),
      formula: stripMathDelims(typeof n.formula === 'string' ? n.formula : String(n.formula ?? '')),
      depends_on: depNums.map((k) => `n${k}`),
      common_errors: Array.isArray(n.common_errors) ? n.common_errors : [],
      stage: normalizeStage(n.stage),
      summary: normalizeSummary(n.summary),
    }
    if (!out.summary) delete out.summary
    return out
  })

  const declared = opts.total_steps
  if (declared !== undefined && declared !== null) {
    const declaredNum = Number(declared)
    if (!Number.isInteger(declaredNum) || declaredNum !== total) {
      warnings.push(`total_steps=${String(declared)} 与节点数 ${total} 不一致，已修正为 ${total}`)
    }
  }

  return { nodes, total_steps: total, warnings }
}

/** 对 StandardSolution 套用 normalizeNodes；无标准解时原样返回 */
export function normalizeStandardSolution(
  std: StandardSolution | null | undefined,
): { solution: StandardSolution | null; warnings: string[] } {
  if (!std) return { solution: null, warnings: [] }
  const res = normalizeNodes(std.nodes, { total_steps: std.total_steps })
  return {
    solution: {
      method: std.method,
      answer: stripMathDelims(std.answer),
      nodes: res.nodes,
      total_steps: res.total_steps,
    },
    warnings: res.warnings,
  }
}
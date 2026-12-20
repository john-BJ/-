import type { SolutionStage } from './types'

export const SOLUTION_STAGES: SolutionStage[] = ['审题', '转化', '求解', '检验']
export const FALLBACK_STAGE_LABEL = '解答'

export function isSolutionStage(v: unknown): v is SolutionStage {
  return typeof v === 'string' && (SOLUTION_STAGES as string[]).includes(v)
}

interface StepLike {
  idx: number
  node_id?: string
  depends_on?: string[]
}

/**
 * 展示顺序固定为 depends_on 拓扑序；缺省（无依赖信息）按 node_id/idx 数字号。
 * 稳定排序：同层保持原序号顺序；依赖成环时不丢步骤，剩余步骤按序号排在最后。
 */
export function orderSteps<T extends StepLike>(input: T[] | null | undefined): T[] {
  if (!Array.isArray(input) || !input.length) return []
  const steps = input
    .map((s, i) => ({ s, i }))
    .sort((a, b) => (Number(a.s.idx) || 0) - (Number(b.s.idx) || 0) || a.i - b.i)
    .map((x) => x.s)

  const keyOf = (s: StepLike, i: number) => (s.node_id && String(s.node_id).trim() ? String(s.node_id).trim() : `n${s.idx ?? i + 1}`)
  const idToPos = new Map<string, number>()
  steps.forEach((s, i) => {
    const k = keyOf(s, i)
    if (!idToPos.has(k)) idToPos.set(k, i)
  })
  // 兼容：旧数据可能只有 idx，没有 node_id，同时依赖写的是 nK
  steps.forEach((s, i) => {
    const alias = `n${s.idx}`
    if (!idToPos.has(alias)) idToPos.set(alias, i)
  })

  const deps = steps.map((s, i) => {
    const set = new Set<number>()
    for (const d of Array.isArray(s.depends_on) ? s.depends_on : []) {
      const j = idToPos.get(String(d))
      if (j != null && j !== i) set.add(j)
    }
    return set
  })

  const indeg = deps.map((d) => d.size)
  const children: number[][] = steps.map(() => [])
  let hasAnyDep = false
  deps.forEach((set, i) => {
    for (const d of set) {
      hasAnyDep = true
      children[d].push(i)
    }
  })
  if (!hasAnyDep) return steps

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
  if (ordered.length < steps.length) {
    for (let i = 0; i < steps.length; i++) if (!used.has(i)) ordered.push(i)
  }
  return ordered.map((i) => steps[i])
}

export interface StageGroup<T> {
  key: string
  label: string
  items: { step: T; no: number }[]
}

/**
 * 按 stage 分组渲染：组头 + 组内连续编号 1…N。
 * 无 stage（或 stage 非法）的旧题回退为单一「解答」组；混合时未标 stage 的步骤归入「解答」组。
 * 分组顺序按各阶段在拓扑序中首次出现的顺序，保证组间相对顺序仍符合拓扑序。
 */
export function groupByStage<T extends { stage?: string }>(ordered: T[]): StageGroup<T>[] {
  if (!ordered.length) return []
  const anyStage = ordered.some((s) => isSolutionStage(s.stage))
  const groups: StageGroup<T>[] = []
  const byKey = new Map<string, StageGroup<T>>()
  let no = 0
  for (const step of ordered) {
    const key = anyStage && isSolutionStage(step.stage) ? step.stage : FALLBACK_STAGE_LABEL
    let g = byKey.get(key)
    if (!g) {
      g = { key, label: key, items: [] }
      byKey.set(key, g)
      groups.push(g)
    }
    no += 1
    g.items.push({ step, no })
  }
  return groups
}
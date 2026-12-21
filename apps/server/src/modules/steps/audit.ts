import { effectiveMode, env } from '../../env'
import { call, type CallTrace } from '../../gateway'
import { alignSteps } from '../../grade/align'
import { isReversedComparison } from '../../lib/math-direction'
import { canonMath, similarity } from '../../lib/similarity'
import { equivalent } from '../equiv'
import { ERROR_LABELS, type ConfirmedStep, type ErrorLabel, type SolutionNode, type StepAuditItem } from '../../types'

/**
 * 学生步骤级判分（需求②的第二步：分好步之后判定「哪一步出错」）。
 *
 * 与旧口径的区别：
 *  - 旧：先拿标准解的节点骨架，把学生步骤往节点上对齐，节点判不出来就说「这一步缺失」；
 *  - 新：**以学生的每一步为单位**判两件事——
 *      ① 本步是否数学上成立（公式等价 / 比较符方向 / 模型按判据核验）；
 *      ② 本步能否由上一步合法推出（学生自己的逻辑链断在哪一步）。
 *    首错步 = 学生步骤序列里第一个不成立的步，而不是「第一个没对上标准节点的步」。
 *
 * 三档：rule（符号方向、字符串/SymPy 等价）→ verify（模型按判据 + 前后步核验）→ compare（无判据只标不完整）。
 */

export interface StepAuditResult {
  items: StepAuditItem[]
  /** 首错步（学生逻辑步序号，1 起）；全对为 null */
  first_error_step: number | null
  first_error_label: ErrorLabel | null
  /** 逻辑链是否断裂：某一步不能由上一步推出 */
  logic_break_at: number | null
  confidence: number
}

function labelFromReason(reason: string): ErrorLabel | null {
  if (reason.includes('比较符号方向') || reason.includes('符号')) return '符号错误'
  if (reason.includes('不等价') || reason.includes('公式')) return '公式误用'
  if (reason.includes('不能由') || reason.includes('推出') || reason.includes('逻辑')) return '跳步'
  return null
}

const AUDIT_PROMPT =
  '你是学生解题过程的逐步判题器。给定题面、学生的分步解答（按学生自己的分步，已按顺序编号）与标准解节点。' +
  '请逐步判断两件事：①这一步本身在数学上是否成立；②这一步能否由前一步（或题设）合法推出。' +
  '只看学生写的这一步，不要因为后面步骤错了就回填前面的结论。' +
  '输出 JSON：{"items":[{"step":1,"verdict":"correct|partial|wrong",' +
  '"reason":"一句话说明依据（引用算式）","label":"概念误用|条件遗漏|公式误用|符号错误|跳步|计算失误|审题偏差|null",' +
  '"logic_ok":true}]}。' +
  'verdict 口径：数学上成立且可由前一步推出=correct；写法含糊但方向对=partial；算错/符号反/推不出来=wrong。' +
  'label 只能取上述七类之一或 null。evidence 不足时 verdict 用 partial 并写明缺什么，禁止编造判词。' +
  '注意：与标准解写法不同但数学上成立/等价（不同变形路径、链式比较）应判 correct；' +
  '仅当本步自身把同一组对象的比较方向真的写反时才用「符号错误」；' +
  '漏解、漏写条件、跳步导致本步不完整或推不出来应判 wrong，label 用「跳步」或「条件遗漏」；' +
  '因前一步已错导致后续结论不成立（推理链断裂）判 wrong，label 用「跳步」而不是「符号错误」；' +
  '概念/定义理解错误（如把「恒过定点」当成令 x=0、忽略底数范围）用「概念误用」；' +
  '看错题设或求错对象用「审题偏差」；纯代入/算术错误用「计算失误」；' +
  '只有写法含糊但方向正确且没有实质遗漏时才用 partial。'

export async function auditStudentSteps(input: {
  steps: ConfirmedStep[]
  nodes: SolutionNode[]
  stem?: string
  trace?: CallTrace[]
  /** 关掉模型档时只走规则（单测/离线用） */
  ai?: boolean
}): Promise<StepAuditResult> {
  const steps = input.steps.filter((s) => s.included)
  const nodes = input.nodes
  const trace = input.trace ?? []
  if (!steps.length) {
    return { items: [], first_error_step: null, first_error_label: null, logic_break_at: null, confidence: 0 }
  }

  const al = alignSteps(nodes, steps)
  const nodeOfStep = new Map<number, number>()
  al.nodeToStep.forEach((si, ni) => {
    if (si != null) nodeOfStep.set(steps[si].idx, ni)
  })

  const items: StepAuditItem[] = []
  const pending: { pos: number; step: ConfirmedStep; node: SolutionNode | null }[] = []

  for (let pos = 0; pos < steps.length; pos++) {
    const step = steps[pos]
    const ni = nodeOfStep.get(step.idx)
    const node = ni == null ? null : nodes[ni]
    const student = step.latex ?? step.text ?? ''

    if (node?.formula) {
      // 只有「同一组对象、比较方向写反」才能由规则直接判符号错误；
      // 比较符序列不同（等式链 / 链式不等式 / 中间量）绝不直接判错，交给等价或模型核验。
      if (student && isReversedComparison(student, node.formula)) {
        items.push({
          step: step.idx,
          verdict: 'wrong',
          reason: `本步比较符号方向与标准解相反（标准解：${node.formula}）`,
          label: '符号错误',
          node_id: node.node_id,
          mode: 'rule',
        })
        continue
      }
      if (student) {
        const eq = await equivalent(student, node.formula)
        if (eq.ok && eq.equivalent) {
          items.push({ step: step.idx, verdict: 'correct', reason: `本步与标准解节点「${node.goal}」等价（${eq.method === 'sympy' ? 'SymPy' : '字符串归一'}）`, label: null, node_id: node.node_id, mode: 'rule' })
          continue
        }
        if (eq.ok && eq.equivalent === false) {
          items.push({ step: step.idx, verdict: 'wrong', reason: `本步与标准解节点「${node.goal}」不等价：${student} ≠ ${node.formula}`, label: '公式误用', node_id: node.node_id, mode: 'rule' })
          continue
        }
      }
      pending.push({ pos, step, node })
      continue
    }

    // 没有对应节点：仍要判「本步自身是否成立」，交给模型按前后步核验
    pending.push({ pos, step, node: null })
  }

  const aiOn = input.ai ?? (env.steps.auditAi && effectiveMode === 'live')
  if (pending.length && aiOn) {
    try {
      const batch = pending.slice(0, env.steps.auditMaxSteps)
      const payload = JSON.stringify({
        stem: (input.stem ?? '').slice(0, 800),
        steps: steps.map((s) => ({ step: s.idx, text: s.text.slice(0, 300), latex: s.latex ?? '' })),
        nodes: nodes.map((n) => ({ node_id: n.node_id, goal: n.goal, formula: n.formula, pass_criteria: n.pass_criteria ?? '' })),
        align: batch.map((p) => ({ step: p.step.idx, node_id: p.node?.node_id ?? null })),
      })
      const raw = await call<{ items: { step: number; verdict: string; reason: string; label: string | null; logic_ok?: boolean }[] }>(
        'step_audit',
        { prompt: AUDIT_PROMPT, payload },
        trace,
      )
      const byStep = new Map((raw?.items ?? []).map((v) => [Number(v.step), v]))
      for (const p of batch) {
        const v = byStep.get(p.step.idx)
        const verdict = (['correct', 'partial', 'wrong'] as const).includes(v?.verdict as any) ? (v!.verdict as StepAuditItem['verdict']) : 'partial'
        const labelRaw = String(v?.label ?? '')
        const label = (ERROR_LABELS as string[]).includes(labelRaw) ? (labelRaw as ErrorLabel) : labelFromReason(String(v?.reason ?? ''))
        items.push({
          step: p.step.idx,
          verdict,
          reason: String(v?.reason ?? '模型未给出依据').slice(0, 240) + (v?.logic_ok === false ? '（不能由上一步推出）' : ''),
          label,
          node_id: p.node?.node_id ?? null,
          mode: 'verify',
        })
      }
      // 未被模型覆盖到的步（超过 auditMaxSteps）按文本相似度标注，不假装确定
      for (const p of pending.slice(batch.length)) {
        const score = p.node ? similarity(p.node.formula, p.step.latex ?? p.step.text) : 0.5
        items.push({
          step: p.step.idx,
          verdict: score >= 0.62 ? 'correct' : 'partial',
          reason: `超出单次核验上限，按文本相似度 ${(score * 100).toFixed(0)}% 标注（低置信）`,
          label: null,
          node_id: p.node?.node_id ?? null,
          mode: 'compare',
        })
      }
    } catch {
      for (const p of pending) {
        const score = p.node ? similarity(p.node.formula, p.step.latex ?? p.step.text) : 0
        items.push({
          step: p.step.idx,
          verdict: 'partial',
          reason: p.node
            ? `模型核验失败，回退文本比对（低置信），相似度 ${(score * 100).toFixed(0)}%`
            : '模型核验失败，本步无对应标准解节点，暂不判错',
          label: null,
          node_id: p.node?.node_id ?? null,
          mode: 'compare',
        })
      }
    }
  } else if (pending.length) {
    for (const p of pending) {
      const score = p.node ? similarity(p.node.formula, p.step.latex ?? p.step.text) : 0
      items.push({
        step: p.step.idx,
        verdict: p.node ? (score >= 0.62 ? 'correct' : 'partial') : 'partial',
        reason: p.node ? `仅规则档：与「${p.node.goal}」文本相似度 ${(score * 100).toFixed(0)}%` : '仅规则档：本步无对应标准解节点',
        label: null,
        node_id: p.node?.node_id ?? null,
        mode: 'compare',
      })
    }
  }

  items.sort((a, b) => a.step - b.step)
  const firstWrong = items.find((i) => i.verdict === 'wrong')
  const logicBreak = items.find((i) => i.reason.includes('不能由上一步推出'))
  const wrongCount = items.filter((i) => i.verdict === 'wrong').length
  const partialCount = items.filter((i) => i.verdict === 'partial').length
  const confidence = Math.max(0.25, Math.min(0.95, 0.92 - wrongCount * 0.02 - partialCount * 0.06 - (logicBreak ? 0.04 : 0)))

  return {
    items,
    first_error_step: firstWrong ? firstWrong.step : null,
    first_error_label: firstWrong ? firstWrong.label ?? labelFromReason(firstWrong.reason) : null,
    logic_break_at: logicBreak ? logicBreak.step : null,
    confidence: Number(confidence.toFixed(2)),
  }
}

/** 便于单测：纯规则判一步（不调模型、不落库） */
export async function ruleAuditStep(step: ConfirmedStep, node: SolutionNode | null): Promise<StepAuditItem> {
  const student = step.latex ?? step.text ?? ''
  if (!node) {
    return { step: step.idx, verdict: 'partial', reason: '无对应标准解节点', label: null, node_id: null, mode: 'compare' }
  }
  if (isReversedComparison(student, node.formula ?? '')) {
    return {
      step: step.idx,
      verdict: 'wrong',
      reason: `比较符号方向与标准解相反（标准解：${node.formula}）`,
      label: '符号错误',
      node_id: node.node_id,
      mode: 'rule',
    }
  }
  const eq = await equivalent(student, node.formula ?? '')
  if (eq.ok && eq.equivalent) {
    return { step: step.idx, verdict: 'correct', reason: '与标准解等价', label: null, node_id: node.node_id, mode: 'rule' }
  }
  if (eq.ok && eq.equivalent === false) {
    return { step: step.idx, verdict: 'wrong', reason: '与标准解不等价', label: '公式误用', node_id: node.node_id, mode: 'rule' }
  }
  return { step: step.idx, verdict: 'partial', reason: `规则无法判定（${canonMath(student).slice(0, 24)}）`, label: null, node_id: node.node_id, mode: 'compare' }
}

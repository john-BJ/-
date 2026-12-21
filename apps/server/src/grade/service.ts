import type {
  ConfirmedSolution,
  ConfirmedStep,
  ErrorLabel,
  GradeResult,
  NodeJudgement,
  SecondaryError,
  SolutionNode,
  StepAuditItem,
} from '../types'
import type { CallTrace } from '../gateway'
import { alignSteps } from './align'
import { stripMathDelims } from '../lib/math-delims'
import { isReversedComparison } from '../lib/math-direction'
import { judgeNodes, type NodeJudgementV4 } from '../modules/judge'
import { auditStudentSteps } from '../modules/steps/audit'

const PASS_SCORE = 0.62

/** 把表达式投影成“变量之间的关系”：b>a>1>c 对 {a,b,c} 得到 [b>a, a>c]（中间量按同向传递消去） */
function varRelations(expr: string, vars: string[]): string[] {
  const norm = (expr || '')
    .replace(/\\geq|≥/g, '>=')
    .replace(/\\leq|≤/g, '<=')
    .replace(/\\neq|≠/g, '!=')
    .replace(/\s+/g, '')
  const parts = norm.split(/(>=|<=|!=|[<>=])/)
  const terms: string[] = [parts[0] ?? '']
  const ops: string[] = []
  for (let i = 1; i < parts.length; i += 2) {
    ops.push(parts[i])
    terms.push(parts[i + 1] ?? '')
  }
  const varIdx = terms.map((t, i) => (vars.includes(t) ? i : -1)).filter((i) => i >= 0)
  const out: string[] = []
  for (let k = 0; k < varIdx.length - 1; k++) {
    const i = varIdx[k]
    const j = varIdx[k + 1]
    const seg = ops.slice(i, j)
    const same = seg.length > 0 && seg.every((o) => o === seg[0])
    // 中间隔着非变量项时，只有同向比较才能传递；否则保留不确定标记
    out.push(same ? `${terms[i]}${seg[0]}${terms[j]}` : `${terms[i]}?${terms[j]}`)
  }
  return out
}

export interface SecondaryJudge {
  stepIdx: number | null
  verdict: string
  common_errors?: ErrorLabel[]
}

/**
 * 次生错误归一化（V0.9.4）：
 * - 只保留首错步之后（step > atStep）的步；
 * - 兜底分支不猜测步号：stepIdx 为 null 的条目直接丢弃；
 * - 同一步（多个节点对齐到同一步、或不同标签）只保留一条，优先保留带标签的；
 * - 最终按步号升序返回。
 */
export function collectSecondaryErrors(
  atStep: number,
  auditItems: Pick<StepAuditItem, 'step' | 'verdict' | 'label'>[],
  judgements: SecondaryJudge[],
  firstBad: number,
): SecondaryError[] {
  type Draft = { step: number; label: ErrorLabel; labelled: boolean }
  const drafts: Draft[] = []
  const laterWrong = auditItems.filter((i) => i.step > atStep && i.verdict === 'wrong')
  if (laterWrong.length) {
    for (const i of laterWrong) {
      drafts.push({ step: i.step, label: (i.label ?? '跳步') as ErrorLabel, labelled: Boolean(i.label) })
    }
  } else {
    judgements.forEach((j, i) => {
      if (firstBad >= 0 && i > firstBad && j.stepIdx != null && j.stepIdx > atStep && j.verdict !== 'correct') {
        const label = (j.common_errors?.[0] ?? '跳步') as ErrorLabel
        drafts.push({ step: j.stepIdx, label, labelled: Boolean(j.common_errors?.[0]) })
      }
    })
  }
  const byStep = new Map<number, Draft>()
  for (const d of drafts) {
    const cur = byStep.get(d.step)
    if (!cur || (!cur.labelled && d.labelled)) byStep.set(d.step, d)
  }
  return [...byStep.values()].sort((a, b) => a.step - b.step).map((d) => ({ step: d.step, label: d.label }))
}

export interface OracleLike {
  node_id: string
  step: number | null
  verdict: 'correct' | 'partial' | 'wrong' | 'missing'
}

export interface GradeInput {
  confirmed: ConfirmedSolution
  /** 批改任务自身的 task_id（§9.4 task_id 指的是批改任务，不是识别任务） */
  grade_task_id?: string
  nodes: SolutionNode[]
  answer: string
  method: string
  question_id: string | null
  source_type: 'bank' | 'model_solution' | 'official_web'
  notice: string | null
  trace: CallTrace[]
  /** 演示样本的节点级判分标注；真实模式为 null */
  oracle?: OracleLike[] | null
  /** 识别阶段的原始步骤，用于判断学生是否改动过某一步 */
  origSteps?: { idx: number; text: string; latex: string | null }[]
  /** 题干：verify 档按判据核验时需要（可空，空则只走 rule/compare） */
  stem?: string
}

interface Judgement {
  node: SolutionNode
  verdict: NodeJudgement['verdict']
  stepIdx: number | null
  evidence: string
  score: number
  byOracle: boolean
  judgeMode?: string
}

const VERDICT_TEXT: Record<string, string> = {
  correct: '正确',
  partial: '不完整',
  wrong: '有误',
  missing: '缺失',
  unjudged: '未判',
  no_rubric: '无法判定（缺判据）',
}

/**
 * 首次批改（§8.3）：答案 / 方法名 / 3-7 步骨架 / 首错步 / 错因主标签。
 *
 * 判定分两层：
 *  1) 对齐层：确定"学生第 k 步"对应"标准解第 n 节点"；
 *  2) 判定层：若演示样本带该节点的判分标注且学生未改动该步 → 采用标注；
 *     否则回退到文本比对，并把置信度降到 0.6 以下（不假装确定）。
 *
 * 铁律：
 * - 主标签七选一，取自首错步所在节点的 common_errors；
 * - 首错步之后的错误进 secondary_errors，单独标记，不计入主错点统计；
 * - 证据不足时降低 confidence 并在 basis 里写明依据。
 */
export async function gradeConfirmed(input: GradeInput): Promise<GradeResult> {
  const { confirmed, method } = input
  // V0.9.4：模型可能把公式写成 `$c<a<b$`；统一剥掉定界符再入库与渲染（兼容旧调用方）
  const answer = stripMathDelims(input.answer)
  const nodes = input.nodes.map((n) => ({ ...n, formula: stripMathDelims(n.formula ?? '') }))
  const steps = confirmed.steps.filter((s) => s.included)
  // 骨架与 nodes 一一对应（序号 1…N，N === total_steps），展示层按 depends_on 拓扑序渲染
  const skeleton = nodes.map((n, i) => ({
    idx: i + 1,
    node_id: n.node_id,
    goal: n.goal,
    formula: n.formula,
    depends_on: n.depends_on ?? [],
    stage: n.stage ?? ('' as const),
    summary: n.summary ?? '',
    common_errors: n.common_errors ?? [],
  }))
  const orig_steps = confirmed.steps.map((s) => ({
    idx: s.idx,
    text: s.text,
    latex: s.latex,
    included: Boolean(s.included),
  }))

  if (steps.length === 0) {
    return {
      task_id: input.grade_task_id ?? confirmed.task_id,
      node_judgement: nodes.map((n) => ({
        node_id: n.node_id,
        verdict: 'unjudged',
        evidence: '学生未保留任何步骤',
      })),
      overall: 'unjudged',
      error_localization: {
        first_error_step: null,
        step_text: '',
        step_latex: null,
        expected_action: '',
        expected_formula: '',
        student_action: '',
        primary_label: null,
        confidence: 0,
        basis: '确认后的解答为空，无法定位错误，需学生补录步骤后重新批改',
        followup_seeds: [],
      },
      secondary_errors: [],
      answer_latex: answer,
      method,
      skeleton,
      total_steps: nodes.length,
      orig_steps,
      full_derivation_locked: true,
      provenance: { question_id: input.question_id, source_type: input.source_type, notice: input.notice },
      meta: { model_trace: input.trace, low_confidence: true },
    }
  }

  const origByIdx = new Map((input.origSteps ?? []).map((s) => [s.idx, s]))
  const oracleByNode = new Map((input.oracle ?? []).map((o) => [o.node_id, o]))
  const al = alignSteps(nodes, steps)

  /** 学生是否改过这一步（改过就不再用标注，避免"改了答案结论不变"） */
  const isUnchanged = (idx: number | null): boolean => {
    if (idx == null) return true
    const orig = origByIdx.get(idx)
    const cur = steps.find((s) => s.idx === idx)
    if (!orig || !cur) return false
    return orig.text === cur.text && (orig.latex ?? '') === (cur.latex ?? '')
  }

  /**
   * 三档判题（judgeNodes）：rule=比较符方向/字符串/SymPy 等价，verify=按 pass_criteria 核验，
   * compare=无判据只标 no_rubric。演示样本整题都有标注时不调用模型，保持样本回归快且免费。
   */
  const oracleCovered = (node: SolutionNode) => {
    const o = oracleByNode.get(node.node_id)
    return Boolean(o && isUnchanged(o.step))
  }
  let judged = new Map<string, NodeJudgementV4>()
  if (!nodes.every(oracleCovered)) {
    const res = await judgeNodes(nodes, steps, { stem: input.stem, trace: input.trace })
    judged = new Map(res.node_judgement.map((j) => [j.node_id, j]))
  }
  const scoreOfVerdict = (v: NodeJudgementV4['verdict']): number =>
    v === 'correct' ? 0.9 : v === 'partial' ? 0.55 : v === 'no_rubric' ? 0.45 : v === 'missing' ? 0 : 0.2

  const judgements: Judgement[] = nodes.map((node, i) => {
    const oracle = oracleByNode.get(node.node_id)
    if (oracle && isUnchanged(oracle.step)) {
      const exists = oracle.step == null ? null : steps.find((s) => s.idx === oracle.step) ?? null
      const verdict = oracle.step != null && !exists ? 'missing' : oracle.verdict
      return {
        node,
        verdict,
        stepIdx: exists ? exists.idx : null,
        evidence: `演示样本节点标注：${VERDICT_TEXT[verdict]}（该步骤未被改动）`,
        score: verdict === 'correct' ? 0.95 : 0.35,
        byOracle: true,
      }
    }

    const jr = judged.get(node.node_id)
    const si = al.nodeToStep[i]
    if (jr) {
      const stepIdx = jr.verdict === 'missing' || si == null ? null : steps[si].idx
      return {
        node,
        verdict: jr.verdict,
        stepIdx,
        evidence: `${jr.evidence}${jr.judge_mode ? `（${jr.judge_mode} 档）` : ''}`,
        score: scoreOfVerdict(jr.verdict),
        byOracle: false,
        judgeMode: jr.judge_mode,
      }
    }
    if (si == null) {
      return {
        node,
        verdict: 'missing',
        stepIdx: null,
        evidence: `未找到与「${node.goal}」对应的步骤；标准写法为 ${node.formula}`,
        score: 0,
        byOracle: false,
      }
    }
    const s = steps[si]
    const score = al.nodeScore[i]
    const sLatex = s.latex ?? s.text ?? ''
    if (isReversedComparison(sLatex, node.formula ?? '')) {
      return {
        node,
        verdict: 'wrong',
        stepIdx: s.idx,
        evidence: `比较符号方向与标准解相反（标准解 ${node.formula}，学生写法 ${sLatex}）`,
        score: 0.2,
        byOracle: false,
      }
    }
    return {
      node,
      verdict: score >= PASS_SCORE ? 'correct' : 'partial',
      stepIdx: s.idx,
      evidence: `与第 ${s.idx} 步相似度 ${(score * 100).toFixed(0)}%；标准写法 ${node.formula}，学生写法 ${
        s.latex ?? s.text
      }`,
      score,
      byOracle: false,
    }
  })

  const node_judgement: NodeJudgement[] = judgements.map((j) => ({
    node_id: j.node.node_id,
    verdict: j.verdict,
    evidence: j.evidence,
  }))

  // 结论一致性：把标准答案与学生最后一步都投影到“变量之间的关系”，
  // 这样 b>a>c 与 b>a>1>c 视为同一结论（中间量 1 不参与比较）
  const finalStep = steps[steps.length - 1]
  const varsOf = (expr: string) =>
    Array.from(new Set((expr || '').match(/[a-zA-Z](?![a-zA-Z])/g) ?? [])).sort()
  const stdVars = varsOf(input.answer)
  const stdRel = varRelations(input.answer, stdVars)
  const stuRel = varRelations(finalStep?.latex ?? finalStep?.text ?? '', stdVars)
  if (
    judgements.every((j) => j.verdict === 'correct') &&
    stdRel.length &&
    stuRel.length &&
    stdRel.join('|') !== stuRel.join('|')
  ) {
    const last = judgements[judgements.length - 1]
    last.verdict = 'wrong'
    last.score = 0.2
    last.evidence = '最终结论的比较方向与标准答案不一致'
  }

  const firstBad = judgements.findIndex((j) => j.verdict !== 'correct')

  // 需求②：先按「学生自己的每一步」判一遍（本步是否成立 / 能否由上一步推出），
  // 首错步以学生步骤序号为准；节点级判定只作为标准解视角的旁证。
  const audit = await auditStudentSteps({ steps, nodes, stem: input.stem, trace: input.trace })
  const auditFirst = audit.first_error_step
  const allCorrect = firstBad === -1 && auditFirst == null
  const allByOracle = judgements.every((j) => j.byOracle)

  let confidence = allByOracle
    ? 0.88
    : judgements.reduce((a, j) => a + (j.score > 0 ? j.score : 0.3), 0) / judgements.length
  if (!allCorrect && !allByOracle) confidence = Math.min(confidence, 0.72)
  if (!allByOracle && steps.length < nodes.length) confidence = Math.min(confidence, 0.6)
  if (audit.items.some((i) => i.mode === 'compare')) confidence = Math.min(confidence, 0.62)
  confidence = Math.max(0.25, Math.min(0.95, Number(confidence.toFixed(2))))

  let error_localization: GradeResult['error_localization']
  const secondary_errors: SecondaryError[] = []

  if (allCorrect) {
    error_localization = {
      first_error_step: null,
      step_text: '',
      step_latex: null,
      expected_action: '',
      expected_formula: '',
      student_action: '',
      primary_label: null,
      confidence,
      basis: `学生 ${steps.length} 步逐条判定均成立，且能由前一步依次推出（${allByOracle ? '演示样本节点标注' : '规则 + 按判据核验'}）`,
      followup_seeds: [
        `为什么这道题要用「${method}」？换一种方法会更快吗？`,
        `如果题目条件改一个数字，「${nodes[0]?.goal ?? '第一步'}」还成立吗？`,
      ],
    }
  } else {
    const badJudge = firstBad >= 0 ? judgements[firstBad] : judgements[judgements.length - 1]

    let atStep = auditFirst ?? badJudge.stepIdx
    if (atStep == null) {
      const prev = judgements
        .slice(0, firstBad >= 0 ? firstBad : judgements.length)
        .reverse()
        .find((j) => j.stepIdx != null)
      atStep = prev?.stepIdx != null ? prev.stepIdx + 1 : steps[0]?.idx ?? 1
    }

    const auditItem = audit.items.find((i) => i.step === atStep) ?? null
    // 步骤级判定已给出对应节点时，用该节点说明「应该怎么做」，不要错配到没对齐上的节点
    const auditedBad =
      auditFirst != null && auditItem?.node_id
        ? judgements.find((j) => j.node.node_id === auditItem.node_id)
        : undefined
    const bad = auditedBad ?? badJudge
    const badNode = bad.node
    const studentStep = steps.find((s) => s.idx === atStep) ?? null
    // 主标签由「判定来源」推导，而不是盲取节点的第一个可能错因：
    // 步骤级判定给了标签就用它；否则按比较符方向 / 公式不等价 / 节点标注依次回退。
    const evidenceText = auditItem?.reason || bad.evidence || ''
    const label = (audit.first_error_label ??
      (evidenceText.includes('比较符号方向')
        ? '符号错误'
        : evidenceText.includes('不等价')
          ? '公式误用'
          : badNode.common_errors[0] ?? '跳步')) as ErrorLabel

    error_localization = {
      first_error_step: atStep,
      step_text: studentStep ? studentStep.text : '（该步骤缺失）',
      step_latex: studentStep?.latex ?? null,
      expected_action: badNode.goal,
      expected_formula: badNode.formula,
      student_action: studentStep ? studentStep.text : '未书写该步骤',
      primary_label: label,
      confidence,
      basis: auditItem
        ? `按学生步骤判定：第 ${atStep} 步${auditItem.reason}（${auditItem.mode} 档）`
        : bad.byOracle
          ? `节点「${badNode.goal}」在演示样本中被标注为「${VERDICT_TEXT[bad.verdict]}」，依据为逐节点比对`
          : bad.stepIdx == null
            ? `节点「${badNode.goal}」在学生的 ${steps.length} 个步骤中没有对应写法（${bad.judgeMode ?? 'rule'} 档）`
            : `${bad.evidence}${bad.judgeMode ? `（${bad.judgeMode} 档判定）` : ''}`,
      followup_seeds: [
        `「${badNode.goal}」这一步为什么必须做？不做会怎样？`,
        `你这一步与标准写法的差别在哪？`,
      ],
    }

    // V0.9.4：次生错误统一去重、按步号升序、剔除首错步及其之前；兜底分支不再用 i+1 猜步号
    secondary_errors.push(
      ...collectSecondaryErrors(
        atStep,
        audit.items,
        judgements.map((j) => ({ stepIdx: j.stepIdx, verdict: j.verdict, common_errors: j.node.common_errors })),
        firstBad,
      ),
    )
  }

  const overall: GradeResult['overall'] = allCorrect
    ? 'correct'
    : auditFirst != null
      ? auditFirst === (steps[0]?.idx ?? 1)
        ? 'wrong'
        : 'partial'
      : judgements[0].verdict !== 'correct'
        ? 'wrong'
        : 'partial'

  return {
    task_id: input.grade_task_id ?? confirmed.task_id,
    node_judgement,
    overall,
    error_localization,
    secondary_errors,
    answer_latex: answer,
    method,
    skeleton,
    total_steps: nodes.length,
    orig_steps,
    full_derivation_locked: true,
    provenance: { question_id: input.question_id, source_type: input.source_type, notice: input.notice },
    meta: { model_trace: input.trace, low_confidence: confidence < 0.6, step_judgement: audit.items },
  }
}

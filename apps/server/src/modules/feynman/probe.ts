import { call, type CallTrace } from '../../gateway'
import { repo, type FeynmanProbeRec } from '../../store/db'
import { stemHashOf } from '../../bank/loader'
import { pickPoolTopUp } from './pool'
import { newId, nowIso } from '../../lib/util'
import type { ErrorLabel, GradeResult, SolutionNode } from '../../types'
import { LABEL_TO_PROBE, normalizeSlots, renderWithFallback } from './templates'
import { isValidProbeText, probeKey } from './relevance'

export { isRelevantProbe, isValidProbeText, probeKey } from './relevance'

/**
 * 费曼追问生成（下一迭代 C1）
 *
 * 口径：
 * - 触发时机：首次批改落库时（与批改同一写入批次），不是"点讲给同学听"时；
 * - 生成方式：优先 AI（role=feynman_probe）；模型不可用/输出不合格时退回模板，并标 source=template；
 * - 存储：写入 feynman_probes，归属 grade_task_id；原文只服务端可见，API 一律不下发；
 * - 内容要求：直击本次错误点、该步关键思路与本题难点（喂给生成器的上下文里已带首错步、错因、判据）；
 * - Q1（默认方案）：若该题存在 wrong_steps（学生在批改页标记的「这步我错了」），
 *   被标步骤作为追问靶点——追问直击被标步骤的错误点与关键思路；无标记时沿用现有生成逻辑。
 */
export interface ProbeContext {
  ownerId: string
  gradeTaskId: string
  /** T2：识别任务 id（用于精确关联识别期探针池；缺省时退回 stem_hash 匹配） */
  recognitionTaskId?: string | null
  questionId: string | null
  stem: string
  grading: GradeResult
  nodes: SolutionNode[]
  /** 显式传入的被标错步（不传时从批改记录 wrong_steps 读取） */
  wrongSteps?: number[]
}

function readWrongSteps(ctx: ProbeContext): number[] {
  const raw = ctx.wrongSteps ?? repo.getGrading(ctx.gradeTaskId)?.wrong_steps ?? []
  const max = ctx.nodes.length
  return Array.from(
    new Set(
      (Array.isArray(raw) ? raw : []).filter(
        (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= max,
      ),
    ),
  ).sort((a, b) => a - b)
}

/** 被标错步的靶点上下文（题面、节点、学生原写法），只喂给生成器，不直接下发 */
function wrongTargets(ctx: ProbeContext, wrongSteps: number[]) {
  const orig = ctx.grading.orig_steps ?? []
  return wrongSteps.map((step) => {
    const node = ctx.nodes[step - 1]
    const student = orig.find((s) => s.idx === step)
    return {
      step,
      goal: node?.goal ?? '',
      formula: node?.formula ?? '',
      summary: node?.summary ?? '',
      pass_criteria: node?.pass_criteria ?? null,
      common_errors: node?.common_errors ?? [],
      student_text: student?.text ?? '',
      student_latex: student?.latex ?? null,
    }
  })
}

function probeAnchors(ctx: ProbeContext, badNode: SolutionNode | undefined, wrongSteps: number[]): string {
  const el = ctx.grading.error_localization
  const parts: string[] = [
    ctx.stem,
    ctx.grading.answer_latex ?? '',
    el.student_action ?? '',
    el.expected_action ?? '',
    el.expected_formula ?? '',
    el.basis ?? '',
    el.primary_label ?? '',
  ]
  if (badNode) {
    parts.push(
      badNode.goal ?? '',
      badNode.formula ?? '',
      badNode.summary ?? '',
      badNode.pass_criteria ?? '',
      ...(badNode.common_errors ?? []),
      ...(badNode.misconceptions ?? []).map((m) => m.claim),
      ...(badNode.mutation_candidates ?? []).flatMap((m) => [m.from, m.to]),
    )
  }
  if (wrongSteps.length) {
    for (const w of wrongTargets(ctx, wrongSteps)) {
      parts.push(w.goal, w.formula, w.summary, w.pass_criteria ?? '', w.student_text, w.student_latex ?? '', ...(w.common_errors ?? []))
    }
  }
  return parts.filter(Boolean).join(' ')
}

export async function ensureProbes(ctx: ProbeContext, trace: CallTrace[]): Promise<FeynmanProbeRec[]> {
  const existing = repo.listProbes(ctx.ownerId, ctx.gradeTaskId)
  const wrongSteps = readWrongSteps(ctx)
  // 无标记：沿用既有逻辑（已有探针直接返回）；有标记：已有探针需逐一覆盖每个被标步骤，否则补生成定向探针
  const covered =
    wrongSteps.length === 0 || wrongSteps.every((ws) => existing.some((p) => p.target_step === ws))
  if (existing.length && covered) return existing

  // 去重：同文本且同靶点（target_step）才算重复；已有探针未指向被标步骤时，定向探针仍要保留
  const dedupeKey = (text: string, targetStep: number | null | undefined) => `${probeKey(text)}|${targetStep ?? ''}`
  const seenKeys = new Set(existing.map((p) => dedupeKey(p.probe_text, p.target_step)))
  const fresh: FeynmanProbeRec[] = []
  for (const p of await generate(ctx, trace, wrongSteps)) {
    const key = dedupeKey(p.probe_text, p.target_step)
    if (!probeKey(p.probe_text) || seenKeys.has(key)) continue
    seenKeys.add(key)
    fresh.push({ ...p, origin: 'grade' as const, pool_probe_id: null })
  }
  if (!fresh.length) return existing
  const created: FeynmanProbeRec[] = [...existing, ...fresh]
  const toInsert: FeynmanProbeRec[] = [...fresh]

  // T2：定向探针不足 3 条时从题目级探针池补足（probe_text 去重、优先不同类型）
  try {
    const stemHash = ctx.stem ? stemHashOf(ctx.stem) : ''
    if (created.length < 3) {
      const byTask = ctx.recognitionTaskId ? repo.listPoolProbesByTask(ctx.ownerId, ctx.recognitionTaskId) : []
      const rawPool = byTask.length ? byTask : stemHash ? repo.listPoolProbes(ctx.ownerId, stemHash) : []
      // 相关性闸门：与本题上下文无关的泛化池探针不补入（宁缺不泛）
      const topNode = wrongSteps.length ? ctx.nodes[wrongSteps[0] - 1] : ctx.nodes[0]
      const anchorText = probeAnchors(ctx, topNode, wrongSteps)
      const pool = rawPool.filter((p) => isValidProbeText(p.probe_text, anchorText))
      for (const p of pickPoolTopUp(created, pool, 3)) {
        const row: FeynmanProbeRec = {
          probe_id: newId('fp'),
          owner_id: ctx.ownerId,
          grade_task_id: ctx.gradeTaskId,
          question_id: ctx.questionId,
          probe_text: p.probe_text,
          target_error: p.target_error,
          key_idea: p.key_idea,
          difficulty: p.difficulty,
          probe_type: p.probe_type,
          source: p.source,
          template_id: null,
          created_at: new Date().toISOString(),
          origin: 'pool',
          pool_probe_id: p.pool_id,
          target_step: null,
        }
        created.push(row)
        toInsert.push(row)
      }
    }
  } catch {
    /* 池补足失败不影响定向探针 */
  }
  for (const p of toInsert) repo.insertProbe(p)
  return created
}

async function generate(ctx: ProbeContext, trace: CallTrace[], wrongSteps: number[] = []): Promise<FeynmanProbeRec[]> {
  const el = ctx.grading.error_localization
  const label = (el.primary_label ?? null) as ErrorLabel | null
  const targetNode = wrongSteps.length ? ctx.nodes[wrongSteps[0] - 1] : undefined
  const badNode =
    targetNode ??
    ctx.nodes.find((n) => el.first_error_step != null && n.goal === el.expected_action) ??
    ctx.nodes[Math.max(0, (el.first_error_step ?? 1) - 1)] ??
    ctx.nodes[0]

  const payload = JSON.stringify({
    stem: String(ctx.stem ?? '').slice(0, 600),
    first_error_step: el.first_error_step,
    student_action: String(el.student_action ?? '').slice(0, 200),
    expected_action: String(el.expected_action ?? '').slice(0, 200),
    expected_formula: String(el.expected_formula ?? '').slice(0, 200),
    primary_label: label,
    basis: String(el.basis ?? '').slice(0, 200),
    wrong_steps: wrongSteps.length ? wrongTargets(ctx, wrongSteps) : [],
    node: badNode
      ? {
          goal: badNode.goal,
          formula: badNode.formula,
          summary: badNode.summary ?? null,
          stage: badNode.stage ?? '',
          pass_criteria: badNode.pass_criteria ?? null,
          misconceptions: (badNode.misconceptions ?? []).map((m) => m.claim),
        }
      : null,
  })

  const pickTarget = (v: unknown): number | null => {
    if (!wrongSteps.length) return null
    const n = Number(v)
    return Number.isInteger(n) && wrongSteps.includes(n) ? n : wrongSteps[0]
  }

  try {
    const out = await call<{
      probes: {
        probe_text: string
        target_error: string
        key_idea: string
        difficulty: number
        probe_type: string
        target_step?: number
      }[]
    }>('feynman_probe', { probeContext: payload }, trace)
    const rows = Array.isArray(out?.probes) ? out.probes : []
    // 相关性闸门：模型生成的追问必须落在本题上下文（至少共享 2 个本题片段）且非考官句式、长度合规；
    // 全部不合格或空 → 落到 templateProbes，避免空泛/跑题追问进台账
    const anchors = probeAnchors(ctx, badNode, wrongSteps)
    const kept = rows.filter((p) => isValidProbeText(p?.probe_text, anchors))
    if (kept.length) {
      return kept.slice(0, 3).map((p, i) => ({
        probe_id: newId('fp'),
        owner_id: ctx.ownerId,
        grade_task_id: ctx.gradeTaskId,
        question_id: ctx.questionId,
        probe_text: String(p.probe_text ?? '').slice(0, 120),
        target_error: String(p.target_error ?? label ?? '跳步'),
        key_idea: String(p.key_idea ?? badNode?.pass_criteria ?? '').slice(0, 200),
        difficulty: Math.min(3, Math.max(1, Number(p.difficulty) || 2)) as 1 | 2 | 3,
        probe_type: String(p.probe_type ?? 'causality'),
        source: 'ai',
        template_id: null,
        created_at: nowIso(),
        // 多步被标时模型未给 target_step 则按序轮流指向被标步骤
        target_step: wrongSteps.length
          ? Number.isInteger(Number(p.target_step)) && wrongSteps.includes(Number(p.target_step))
            ? Number(p.target_step)
            : wrongSteps[i % wrongSteps.length]
          : null,
      }))
    }
  } catch {
    /* 生成失败不阻断批改：退回模板并标注 */
  }
  return templateProbes(ctx, label, badNode, wrongSteps.length ? wrongSteps[0] : null)
}

/** 模板兜底：用现有模板填槽生成，内容同样只进台账，不直接展示 */
function templateProbes(
  ctx: ProbeContext,
  label: ErrorLabel | null,
  node: SolutionNode | undefined,
  targetStep: number | null = null,
): FeynmanProbeRec[] {
  const el = ctx.grading.error_localization
  const mutation = node?.mutation_candidates?.[0]
  const stemGoal = String(ctx.stem ?? '').replace(/\s+/g, '').slice(0, 22)
  const slots = normalizeSlots({
    goal: node?.goal || el.expected_action || el.expected_formula || stemGoal,
    formula: node?.formula ?? el.expected_formula ?? '',
    student_action: el.student_action ?? '',
    expected_action: el.expected_action ?? '',
    // 不伪造「把条件换成另一个数」这类泛化槽位：缺失就留空，让模板链回退到带真实 goal 的兜底
    misconception: node?.misconceptions?.[0]?.claim ?? '',
    mutation_from: mutation?.from ?? '',
    mutation_to: mutation?.to ?? '',
    answer: ctx.grading.answer_latex,
  })
  const rendered = renderWithFallback(
    label ? ['A3_CAUSAL', 'A1_COUNTER', 'A2_BOUNDARY', 'A4_TRANSFER', 'T0_FALLBACK'] : ['T0_FALLBACK'],
    slots,
  )
  return [
    {
      probe_id: newId('fp'),
      owner_id: ctx.ownerId,
      grade_task_id: ctx.gradeTaskId,
      question_id: ctx.questionId,
      probe_text: rendered.text.slice(0, 120),
      target_error: label ?? '跳步',
      key_idea: (node?.pass_criteria ?? node?.goal ?? '').slice(0, 200),
      difficulty: 2,
      probe_type: probeOf(rendered.templateId),
      source: 'template',
      template_id: rendered.templateId,
      created_at: nowIso(),
      target_step: targetStep,
    },
  ]
}

function probeOf(templateId: string): string {
  const map: Record<string, string> = {
    A1_COUNTER: 'counterexample',
    A2_BOUNDARY: 'boundary',
    A3_CAUSAL: 'causality',
    A4_TRANSFER: 'transfer',
  }
  return map[templateId] ?? (templateId === 'T0_FALLBACK' ? 'causality' : 'causality')
}

export const __labelToProbe = LABEL_TO_PROBE
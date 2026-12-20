import { repo, type FeynmanProbeRec, type FeynmanRoundRec, type FeynmanSessionRec } from '../../store/db'
import { stemHashOf } from '../../bank/loader'
import { call, type CallTrace } from '../../gateway'
import { newId, nowIso } from '../../lib/util'
import { similarity } from '../../lib/similarity'
import { env } from '../../env'
import type { ErrorLabel, GradeResult, SolutionNode } from '../../types'
import { ensureProbes } from './probe'
import {
  askCandidates,
  confusionPhrase,
  normalizeSlots,
  reaskCandidates,
  renderWithFallback,
  type TemplateSlots,
} from './templates'

/* ------------------------------- 常量（可配） ------------------------------- */

export const FEYNMAN = {
  MAX_ROUNDS: 2,
  PASS: 0.75,
  PARTIAL: 0.5,
  CAUSALITY_FLOOR: 0.5,
  MIN_ANSWER_CHARS: 10,
  MEMORIZE_SIM: 0.85,
  WEIGHTS: { concept: 0.3, condition: 0.25, causality: 0.3, completeness: 0.15 },
}

const JARGON_WORDS = [
  '单调性', '奇偶性', '周期性', '对称性', '定义域', '值域', '判别式', '韦达定理',
  '通项公式', '递推关系', '极限', '导数', '极值', '法向量', '共线', '垂直',
  '全概率', '条件概率', '期望', '方差', '独立性', '互斥', '同余', '换元',
  '动能定理', '动量守恒', '机械能守恒', '向心力', '加速度', '电场强度', '电势差',
  '法拉第电磁感应定律', '楞次定律', '安培力', '洛伦兹力', '理想气体', '热力学第一定律',
]

/* --------------------------------- 上下文 --------------------------------- */

interface Ctx {
  grading: GradeResult
  nodes: SolutionNode[]
  label: ErrorLabel | null
  node: SolutionNode | null
  /** T2：题干（用于探针池按 stem_hash 兜底取题） */
  stem: string
  /** 原题图片 id（沿 批改→确认→识别 回查；复制错题/旧记录可为空） */
  image_id: string | null
}

/** 原题图片回查：grading → confirm → recognition.image_id；复制错题回溯到原批改 */
function resolveOriginImageId(ownerId: string, gradeTaskId: string, depth = 0): string | null {
  if (depth > 3) return null
  const g = repo.getGrading(gradeTaskId)
  if (!g || g.owner_id !== ownerId) return null
  const sol = repo.getConfirmation(g.confirm_id)
  const rec = sol ? repo.getRecognition(sol.task_id) : undefined
  if (rec?.image_id && rec.owner_id === ownerId) return rec.image_id
  if (g.copied_from && g.copied_from !== gradeTaskId) return resolveOriginImageId(ownerId, g.copied_from, depth + 1)
  return null
}

function loadCtx(ownerId: string, gradeTaskId: string): Ctx {
  const g = repo.getGrading(gradeTaskId)
  if (!g || g.owner_id !== ownerId) throw new Error('GRADING_NOT_FOUND')
  const sol = repo.getConfirmation(g.confirm_id)
  const loc = sol ? repo.getLocate(sol.confirm_id) : undefined
  const nodes = loc?.standard_solution?.nodes ?? []
  const label = g.result.error_localization.primary_label
  const badIdx = g.result.node_judgement.findIndex((j) => j.verdict !== 'correct')
  const node = nodes[badIdx >= 0 ? badIdx : 0] ?? null
  return {
    grading: g.result,
    nodes,
    label,
    node,
    stem: String(loc?.stem ?? ''),
    image_id: resolveOriginImageId(ownerId, gradeTaskId),
  }
}

/**
 * T2：会话取题顺序 = 首次批改定向探针（feynman_probes）→ 题目级探针池（feynman_probe_pool，按 stem_hash）。
 * 池内探针没有 batch 维度的 template_id，这里用 `pool:<pool_id>` 标记来源。
 */
function listSessionProbes(ownerId: string, gradeTaskId: string, stem: string): FeynmanProbeRec[] {
  const graded = repo.listProbes(ownerId, gradeTaskId)
  if (graded.length) {
    // Q1：被标错步（wrong_steps）优先作为追问靶点排在最前
    const wrongSteps = repo.getGrading(gradeTaskId)?.wrong_steps ?? []
    if (!wrongSteps.length) return graded
    const rank = (p: FeynmanProbeRec) => (p.target_step != null && wrongSteps.includes(p.target_step) ? 0 : 1)
    return [...graded].sort((a, b) => rank(a) - rank(b))
  }
  if (!stem) return []
  return repo.listPoolProbes(ownerId, stemHashOf(stem)).map((p) => ({
    probe_id: p.pool_id,
    owner_id: p.owner_id,
    grade_task_id: gradeTaskId,
    question_id: p.question_id,
    probe_text: p.probe_text,
    target_error: p.target_error,
    key_idea: p.key_idea,
    difficulty: p.difficulty,
    probe_type: p.probe_type,
    source: p.source,
    template_id: `pool:${p.pool_id}`,
    created_at: p.created_at,
    origin: 'pool',
    pool_probe_id: p.pool_id,
  }))
}

function buildSlots(ctx: Ctx, extra: Partial<TemplateSlots> = {}): TemplateSlots {
  const el = ctx.grading.error_localization
  const node = ctx.node
  const mutation = node?.mutation_candidates?.[0]
  const stemGoal = String(ctx.stem ?? '').replace(/\s+/g, '').slice(0, 22)
  return normalizeSlots({
    goal: node?.goal || ctx.grading.skeleton[0]?.goal || el.expected_action || el.expected_formula || stemGoal,
    formula: node?.formula ?? ctx.grading.skeleton[0]?.formula ?? '',
    student_action: el.student_action || el.step_text || '',
    expected_action: el.expected_action || '',
    // 缺失时留空：不生成「把题里的条件换成换一个数」这类与本题无关的泛化追问
    misconception: node?.misconceptions?.[0]?.claim ?? '',
    mutation_from: mutation?.from ?? '',
    mutation_to: mutation?.to ?? '',
    answer: ctx.grading.answer_latex,
    ...extra,
  })
}

/* --------------------------------- 会话 --------------------------------- */

export interface FeynmanContext {
  stem: string
  image_id: string | null
}

export interface SessionView {
  session: FeynmanSessionRec
  rounds: FeynmanRoundRec[]
  current: FeynmanRoundRec | null
  finished: boolean
  plan_note: string
  /** 费曼讲解页展示原题用：题干 + 原图 id（缺失时为空串/null） */
  context: FeynmanContext
}

export function getSessionView(ownerId: string, sessionId: string): SessionView {
  const s = repo.getSession(sessionId)
  if (!s || s.owner_id !== ownerId) throw new Error('SESSION_NOT_FOUND')
  const rounds = repo.listRounds(sessionId)
  const current = rounds.find((r) => !r.a_text) ?? null
  let context: FeynmanContext = { stem: '', image_id: null }
  try {
    const ctx = loadCtx(ownerId, s.grade_task_id)
    context = { stem: ctx.stem, image_id: ctx.image_id }
  } catch {
    /* 旧会话对应批改缺失时仍可查看，原题区显示占位 */
  }
  return {
    session: s,
    // C1：追问原文只留在台账（feynman_probes / feynman_rounds），不对用户展示
    rounds: rounds.map((r) => ({ ...r, q_text: '', image_id: r.image_id ?? null })),
    current: current ? { ...current, q_text: '', image_id: current.image_id ?? null } : null,
    finished: Boolean(s.finished_at),
    context,
    plan_note:
      s.rounds_planned === 1
        ? '本题无错因（或全对），只进行 1 轮讲解。'
        : '固定 2 轮：第 1 轮你自己讲这一步，第 2 轮针对同一个点补漏重讲。',
  }
}

export async function startSession(ownerId: string, gradeTaskId: string): Promise<SessionView> {
  const ctx = loadCtx(ownerId, gradeTaskId)
  const existing = repo.listSessions(ownerId, gradeTaskId).find((s) => !s.finished_at)
  if (existing) return getSessionView(ownerId, existing.session_id)

  // Q1：若学生在批改页标记了错误步骤（wrong_steps），开始讲解前确保有针对被标步骤的追问靶点
  try {
    const gRec = repo.getGrading(gradeTaskId)
    if (gRec?.wrong_steps?.length) {
      await ensureProbes(
        {
          ownerId,
          gradeTaskId,
          questionId: ctx.grading.provenance.question_id,
          stem: ctx.stem,
          grading: ctx.grading,
          nodes: ctx.nodes,
          wrongSteps: gRec.wrong_steps,
        },
        [],
      )
    }
  } catch {
    /* 追问靶点补充失败不阻断费曼会话 */
  }

  const roundsPlanned = ctx.label ? FEYNMAN.MAX_ROUNDS : 1
  const session: FeynmanSessionRec = {
    session_id: newId('fey'),
    owner_id: ownerId,
    grade_task_id: gradeTaskId,
    question_id: ctx.grading.provenance.question_id,
    template_version: env.feynmanTemplateVersion,
    state: 'pending',
    rounds_planned: roundsPlanned,
    rounds_done: 0,
    mastery_confidence: null,
    mastery_probability: null,
    memorized_recitation: false,
    patched: false,
    created_at: nowIso(),
    finished_at: null,
  }
  repo.insertSession(session)

  const slots = buildSlots(ctx)
  const plan =
    roundsPlanned === 1
      ? renderWithFallback(['T0_FALLBACK'], slots)
      : (() => {
          const r = renderWithFallback(askCandidates(ctx.label), slots)
          return r
        })()

  // C1 + T2：优先用首次批改时生成的定向追问；缺失时回退识别期题目级探针池；只作评分依据，前端不下发原文
  const probes = listSessionProbes(ownerId, gradeTaskId, ctx.stem)
  const firstProbe = probes[0]

  repo.insertRound({
    round_id: newId('fr'),
    session_id: session.session_id,
    idx: 1,
    q_text: (firstProbe?.probe_text ?? plan.text).slice(0, 200),
    q_template_id: firstProbe?.template_id ?? plan.templateId,
    a_text: null,
    input_mode: null,
    image_id: null,
    round_kind: 'ask',
    reask_of: null,
    probe_type: ctx.label ? (firstProbe?.probe_type ?? probeOf(plan.templateId)) : null,
    jargon_flag: false,
    score: null,
    verdict: null,
    effective_verdict: null,
    gap: null,
    created_at: nowIso(),
  })

  return getSessionView(ownerId, session.session_id)
}

function probeOf(templateId: string): string | null {
  const map: Record<string, string> = {
    A1_COUNTER: 'counterexample',
    A2_BOUNDARY: 'boundary',
    A3_CAUSAL: 'causality',
    A4_TRANSFER: 'transfer',
  }
  return map[templateId] ?? null
}

/* --------------------------------- 评分 --------------------------------- */

interface ScoreOut {
  concept: number
  condition: number
  causality: number
  completeness: number
  gap: string
  jargon_explained: boolean | null
}

function clipScore(v: unknown): number {
  const n = Number(v)
  if (!Number.isFinite(n)) return -1
  if (n >= 0.75) return 1
  if (n >= 0.25) return 0.5
  return 0
}

async function scoreAnswer(
  ctx: Ctx,
  question: string,
  answer: string,
  jargonWord: string | null,
  trace: CallTrace[],
  probes: { probe_text: string; target_error: string; key_idea: string }[] = [],
): Promise<ScoreOut> {
  const payload = {
    question,
    answer,
    goal: ctx.node?.goal ?? '',
    pass_criteria: ctx.node?.pass_criteria ?? '',
    // 内部评分依据：追问直指的错误点与关键思路（不对用户展示原文）
    probes: probes.slice(0, 3).map((p) => ({
      target_error: p.target_error,
      key_idea: p.key_idea,
      probe: p.probe_text,
    })),
    jargon_candidates: jargonWord ? [jargonWord] : [],
  }
  const res = await call<any>(
    'feynman',
    {
      prompt:
        '你在给"学生讲给同学听"的费曼讲解打分。只依据四个维度各给 0 / 0.5 / 1（不许其它分值）：\n' +
        'concept 概念准确：0=概念说错或定理用反；0.5=名字对但内容说不清；1=说清内容与适用范围。\n' +
        'condition 条件齐备：0=完全没提条件；0.5=提了部分缺关键前提；1=说全并说明为什么必须。\n' +
        'causality 因果连贯：0=因果倒置或只有结论；0.5=链上有断点；1=因为A→所以B→因此C可追。\n' +
        'completeness 步骤完整：0=只给结论；0.5=缺关键动作；1=覆盖该节点全部动作。\n' +
        '若给出 jargon_candidates，逐词判断学生是"复述了这个词"还是"解释了这个词在本题的所指"，' +
        'exPlained=true 仅当解释清楚。输出 JSON：' +
        '{"concept":0,"condition":0,"causality":0,"completeness":0,"gap":"一句话说明最弱处","jargon":[{"word":"","explained":false}]}',
      payload: JSON.stringify(payload),
    },
    trace,
  )

  const scores = [res?.concept, res?.condition, res?.causality, res?.completeness].map(clipScore)
  if (scores.some((s) => s < 0)) {
    return {
      concept: -1,
      condition: -1,
      causality: -1,
      completeness: -1,
      gap: '评分器返回格式异常，无法判定',
      jargon_explained: null,
    }
  }
  const j = Array.isArray(res?.jargon) ? res.jargon[0] : null
  return {
    concept: scores[0],
    condition: scores[1],
    causality: scores[2],
    completeness: scores[3],
    gap: String(res?.gap ?? '').slice(0, 120),
    jargon_explained: j ? Boolean(j.explained) : null,
  }
}

function weighted(s: { concept: number; condition: number; causality: number; completeness: number }): number {
  const w = FEYNMAN.WEIGHTS
  return Number(
    (s.concept * w.concept + s.condition * w.condition + s.causality * w.causality + s.completeness * w.completeness).toFixed(3),
  )
}

function decideVerdict(
  s: ScoreOut,
  answer: string,
): 'mastered' | 'partial' | 'not_mastered' | 'uncertain' {
  if (answer.replace(/\s/g, '').length < FEYNMAN.MIN_ANSWER_CHARS) return 'uncertain'
  if (s.concept < 0) return 'uncertain'
  const total = weighted(s)
  if (total >= FEYNMAN.PASS && s.causality >= FEYNMAN.CAUSALITY_FLOOR) return 'mastered'
  if (total >= FEYNMAN.PARTIAL) return 'partial'
  return 'not_mastered'
}

/* -------------------------------- 提交一轮 -------------------------------- */

export interface SubmitResult extends SessionView {
  round: FeynmanRoundRec
  jargon_flag: boolean
  patched: boolean
  state_after: string
}

export async function submitRound(
  ownerId: string,
  sessionId: string,
  answerText: string,
  inputMode: 'text' | 'voice',
  trace: CallTrace[] = [],
  imageId: string | null = null,
): Promise<SubmitResult> {
  const s = repo.getSession(sessionId)
  if (!s || s.owner_id !== ownerId) throw new Error('SESSION_NOT_FOUND')
  if (s.finished_at) throw new Error('SESSION_FINISHED')

  const rounds = repo.listRounds(sessionId)
  const round = rounds.find((r) => !r.a_text)
  if (!round) throw new Error('NO_PENDING_ROUND')

  // 复做过程照片归属校验：只能挂自己上传的图片（仅存档对照，不参与评分）
  let photoId: string | null = null
  if (imageId) {
    const img = repo.getImageOwned(String(imageId), ownerId)
    if (!img) throw new Error('IMAGE_NOT_FOUND')
    photoId = img.image_id
  }

  const ctx = loadCtx(ownerId, s.grade_task_id)
  const answer = String(answerText ?? '').slice(0, 2000)

  // 术语闸门：先词表命中，命中才让评分器顺带判断"有没有解释"
  const hitWord = JARGON_WORDS.find((w) => answer.includes(w)) ?? null
  const probes = listSessionProbes(ownerId, s.grade_task_id, ctx.stem)
  const score = await scoreAnswer(ctx, round.q_text, answer, hitWord, trace, probes)

  const rawVerdict = decideVerdict(score, answer)
  const jargonFlag = Boolean(hitWord && score.jargon_explained !== true)
  const effective =
    rawVerdict === 'mastered' && jargonFlag ? 'partial' : rawVerdict

  repo.updateRound(round.round_id, {
    a_text: answer,
    input_mode: inputMode,
    image_id: photoId,
    jargon_flag: jargonFlag,
    score:
      score.concept < 0
        ? null
        : {
            concept: score.concept,
            condition: score.condition,
            causality: score.causality,
            completeness: score.completeness,
          },
    verdict: rawVerdict,
    effective_verdict: effective,
    gap: hitWord && jargonFlag ? `用「${hitWord}」代替了解释：${score.gap}` : score.gap,
  })

  const updated = repo.listRounds(sessionId)
  const isFirst = round.idx === 1
  const shouldContinue =
    isFirst &&
    s.rounds_planned === 2 &&
    (effective !== 'mastered' || jargonFlag)

  if (shouldContinue) {
    const weak = weakest(score)
    const slots = buildSlots(ctx, {
      prior_answer: answer,
      confusion_phrase: confusionPhrase(weak),
      jargon_word: jargonFlag && hitWord ? hitWord : '',
      goal: ctx.node?.goal ?? '',
    })
    const plan =
      effective === 'uncertain'
        ? renderWithFallback(['T0_FALLBACK'], slots)
        : renderWithFallback(reaskCandidates(), slots)
    const secondProbe = probes[1] ?? probes[0]

    repo.insertRound({
      round_id: newId('fr'),
      session_id: sessionId,
      idx: 2,
      q_text: (secondProbe?.probe_text ?? plan.text).slice(0, 200),
      q_template_id: secondProbe?.template_id ?? plan.templateId,
      a_text: null,
      input_mode: null,
      image_id: null,
      round_kind: 'reask',
      reask_of: round.round_id,
      probe_type: null,
      jargon_flag: false,
      score: null,
      verdict: null,
      effective_verdict: null,
      gap: null,
      created_at: nowIso(),
    })
    repo.updateSession(sessionId, { rounds_done: 1, state: 'reviewing' })
    const fresh1 = repo.listRounds(sessionId).find((r) => r.round_id === round.round_id)!
    return { ...getSessionView(ownerId, sessionId), round: maskRound(fresh1), jargon_flag: jargonFlag, patched: false, state_after: 'reviewing' }
  }

  return finishSession(ownerId, sessionId, answer, jargonFlag)
}

function weakest(s: ScoreOut): string {
  const dims = [
    ['concept', s.concept],
    ['condition', s.condition],
    ['causality', s.causality],
    ['completeness', s.completeness],
  ] as const
  return dims.reduce((a, b) => (b[1] < a[1] ? b : a))[0]
}

/* -------------------------------- 收尾判定 -------------------------------- */

function finishSession(
  ownerId: string,
  sessionId: string,
  lastAnswer: string,
  lastJargon: boolean,
): SubmitResult {
  const s = repo.getSession(sessionId)!
  const rounds = repo.listRounds(sessionId)
  const last = rounds[rounds.length - 1]
  const first = rounds[0]
  const finalRound = last
  const finalEffective = finalRound.effective_verdict ?? 'uncertain'
  const finalScore = finalRound.score
  const probability = finalScore ? weighted(finalScore) : null

  const firstPassed = first?.effective_verdict === 'mastered'
  const patched = !firstPassed && finalEffective === 'mastered'
  const memorized =
    rounds.length === 2 &&
    !firstPassed &&
    (first?.a_text ?? '').length > 0 &&
    similarity(first.a_text!, lastAnswer) >= FEYNMAN.MEMORIZE_SIM

  const state =
    finalEffective === 'mastered' && !lastJargon && !memorized ? 'mastered' : 'reviewing'

  repo.updateSession(sessionId, {
    state: state as any,
    rounds_done: rounds.length,
    mastery_confidence: probability,
    mastery_probability: probability,
    memorized_recitation: memorized,
    patched,
    finished_at: nowIso(),
  })

  // 状态回写：只认 effective_verdict；uncertain 不改状态
  if (finalEffective !== 'uncertain') {
    const now = nowIso()
    const nodeId = loadCtx(ownerId, s.grade_task_id).node?.node_id
    if (nodeId) {
      const prev = repo.getState(ownerId, 'node', nodeId)
      repo.upsertState({
        owner_id: ownerId,
        scope: 'node',
        target_id: nodeId,
        state: state as any,
        mastery_confidence: probability,
        consecutive_fail: state === 'mastered' ? 0 : (prev?.consecutive_fail ?? 0) + 1,
        memorized_flag: memorized,
        updated_at: now,
      })
    }
    const prevQ = repo.getState(ownerId, 'question', s.grade_task_id)
    repo.upsertState({
      owner_id: ownerId,
      scope: 'question',
      target_id: s.grade_task_id,
      state: state as any,
      mastery_confidence: probability,
      consecutive_fail: state === 'mastered' ? 0 : (prevQ?.consecutive_fail ?? 0) + 1,
      memorized_flag: memorized,
      updated_at: now,
    })
  }

  const view = getSessionView(ownerId, sessionId)
  const fresh = repo.listRounds(sessionId).find((r) => r.round_id === last.round_id)!
  return { ...view, round: maskRound(fresh), jargon_flag: lastJargon, patched, state_after: state }
}

/** C1：追问原文只存台账，任何下发给前端的轮次都必须抹掉 q_text */
function maskRound(r: FeynmanRoundRec): FeynmanRoundRec {
  return { ...r, q_text: '' }
}

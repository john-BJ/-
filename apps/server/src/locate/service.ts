import { allQuestions } from '../bank/questions'
import { findExactQuestion, stemHashOf } from '../bank/loader'
import { SAMPLE_MAP } from '../bank/samples'
import { env } from '../env'
import type { CallTrace } from '../gateway'
import { excerptOf, decideDual, type DualCandidate, type DualDecisionResult, type FPick, type VPick } from './dual'
import { dualIndexSearch, stemTextOfQuestion, stemTextOfUserQuestion } from './dual-index'
import { similarity } from '../lib/similarity'
import { logger } from '../lib/logger'
import { repo, type UserQuestionRec } from '../store/db'
import { ApiError, err } from '../lib/errors'
import { nowIso } from '../lib/util'
import { searchEvidence, type SearchOutcome } from '../modules/websearch'
import { solveWithAgent } from '../modules/agent'
import { lookupOfficialSolution } from '../modules/official'
import { awaitOfficial, hasPrefetch, prefetchedModel, prefetchedOfficial } from '../modules/answer-prefetch'
import type { LocateResult, Question, RecognizeResult } from '../types'

type DualMeta = LocateResult['meta']['dual_retrieval']

/**
 * 题目定位（双路检索互校版）：
 *   1. 用户题池：题干指纹完全相同 → 直接复用（不调用嵌入）；
 *   2. 公共题库：题干指纹完全相同 → 直接复用（不调用嵌入）；
 *   3. 非精确：F 路（题库 + 公共题池文本相似度）与 V 路（题干向量余弦）并行判定：
 *      - 两路一致且各自过阈值 → dual_confirmed，复用题库标准解；
 *      - 不一致 / 仅一路过阈值 → needs_review，候选 Top3 供学生裁定，先走官方/模型解；
 *      - 两路均不过阈值 → miss，走官方/模型解；
 *      - 向量不可用 → degraded_single，保持 F 路原自动命中逻辑并显式降级说明。
 *   4. 未命中 → 权威题源（按优先级）→ 联网取证 + 独立解题。
 *
 * 目标文本优先用「确认后的题干」（B2），为空才回退识别通道原文。
 */
export async function locateQuestion(
  recognize: RecognizeResult,
  sampleId: string | null,
  trace: CallTrace[],
  stemOverride?: string | null,
  opts: { taskId?: string; fallbackKnowledgePoints?: string[] } = {},
): Promise<LocateResult> {
  const ocrStem = recognize.channel_ocr.stem.map((b) => b.text).join('')
  const stemText = String(stemOverride ?? '').trim() || ocrStem
  const forcedMiss = sampleId ? SAMPLE_MAP.get(sampleId)?.locate_miss : undefined

  const bank = allQuestions()
  const userPool = repo.listUserQuestions()

  /* ----------------------- 1) 用户题池：完全相同即复用 ----------------------- */
  if (!forcedMiss && stemText) {
    const uq = repo.findUserQuestionByStemHash(stemHashOf(stemText))
    if (uq) {
      repo.bumpUserQuestionHit(uq.uq_id)
      return userPoolHit(uq, 1, exactDual())
    }
  }

  /* ------------------------- 2) 公共题库：完全相同 ------------------------- */
  if (!forcedMiss && stemText) {
    const exact = findExactQuestion(stemText)
    if (exact) return bankHit(exact, 1, 'exact', exactDual())
  }

  /* ------------------- 3) 非精确：双路检索互校（F 路 + V 路） ------------------- */
  let dual: DualMeta
  if (forcedMiss) {
    dual = {
      enabled: false,
      reason: `样本标记为未命中${forcedMiss.notice ? `（${forcedMiss.notice}）` : ''}，不自动复用题库解答`,
      candidates: [],
      decision: 'skipped',
    }
  } else {
    const topK = Math.max(5, env.dual.embedding.vectorTopK)
    const fPicks: FPick[] = []
    for (const q of bank) {
      const text = stemTextOfQuestion(q)
      fPicks.push({
        source: 'self_built_bank',
        question_id: q.question_id,
        score: Number(similarity(stemText, text).toFixed(4)),
        stem_excerpt: excerptOf(text),
      })
    }
    for (const uq of userPool) {
      const text = stemTextOfUserQuestion(uq)
      fPicks.push({
        source: 'user_pool',
        question_id: uq.question_id ?? uq.uq_id,
        score: Number(similarity(stemText, text).toFixed(4)),
        stem_excerpt: excerptOf(text),
      })
    }
    fPicks.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.source !== b.source) return a.source < b.source ? -1 : 1
      return a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0
    })
    const fTop = fPicks.slice(0, topK)

    const vRes = stemText
      ? await dualIndexSearch({ queryText: stemText, topK: env.dual.embedding.vectorTopK })
      : { ok: false, reason: '题干为空，未调用向量检索' }
    const vPicks: VPick[] = vRes.ok && vRes.hits
      ? vRes.hits.map((h) => ({
          source: h.source,
          question_id: h.question_id,
          score: h.vector_score,
          stem_excerpt: h.stem_excerpt,
        }))
      : []

    const decided: DualDecisionResult = vRes.ok
      ? decideDual({
          fingerprint: fTop,
          vector: vPicks,
          vectorAvailable: true,
          highScore: env.locateHighScore,
          locateMargin: env.locateMargin,
          vectorThreshold: env.dual.embedding.hitThreshold,
          vectorMargin: env.dual.embedding.margin,
          vectorModel: vRes.model ?? env.dual.embedding.model,
          displayLimit: 3,
        })
      : decideDual({
          fingerprint: fTop,
          vector: [],
          vectorAvailable: false,
          vectorUnavailableReason: vRes.reason ?? '向量通道不可用',
          highScore: env.locateHighScore,
          locateMargin: env.locateMargin,
          displayLimit: 3,
        })

    dual = {
      enabled: true,
      reason: decided.reason,
      candidates: decided.candidates,
      decision: decided.decision,
      channels: {
        fingerprint: decided.channels.fingerprint,
        vector: decided.channels.vector,
        agree: decided.channels.agree,
      },
    }

    if (decided.decision === 'dual_confirmed' || (decided.decision === 'degraded_single' && decided.hit)) {
      const best = decided.candidates[0]
      if (best) {
        const matchedBy = decided.decision === 'dual_confirmed' ? 'dual' : 'fingerprint'
        const hit =
          best.source === 'user_pool'
            ? userPoolHitFromList(userPool, best, decided.scores.fingerprint_top1 ?? best.score, matchedBy, dual)
            : bankHitFromList(bank, best, decided.scores.fingerprint_top1 ?? best.score, matchedBy, dual)
        if (hit) return hit
      }
      dual = {
        ...dual,
        decision: 'needs_review',
        reason: '双路候选无法解析，未自动复用题库原解',
        candidates: decided.candidates,
      }
    }
  }

  const dualNotice =
    dual.decision === 'needs_review'
      ? '双路检索未达成一致，未自动复用题库原解'
      : dual.decision === 'miss'
        ? '双路检索均未命中'
        : dual.decision === 'degraded_single'
          ? dual.reason
          : null

  /* ---------------- 4) 权威题库（按优先级）：学科网/菁优网/组卷网等的官方解答 ---------------- */
  const prefetched = opts.taskId ? prefetchedOfficial(opts.taskId) : null
  let official = prefetched
  if (!official && !forcedMiss && stemText) {
    try {
      official =
        opts.taskId && hasPrefetch(opts.taskId)
          ? await awaitOfficial(opts.taskId, env.official.prefetchWaitMs * 3)
          : await lookupOfficialSolution(stemText, trace)
    } catch (e) {
      logger.warn({ err: (e as Error).message }, '官方题源检索失败，继续走模型兜底')
      official = null
    }
  }
  const preModel = opts.taskId ? prefetchedModel(opts.taskId, stemText) : null
  if (official?.found && official.solution) {
    const notice = [dualNotice, official.notice, preModel ? '另有模型独立解答作互校参考（未参与判分）' : '']
      .filter(Boolean)
      .join('；')
    return {
      hit: false,
      question_id: null,
      stem: stemText || null,
      knowledge_points: preModel?.knowledge_points?.length
        ? preModel.knowledge_points
        : opts.fallbackKnowledgePoints ?? [],
      standard_solution: official.solution,
      source: {
        type: 'official_web',
        url: official.url,
        license_note: `抓取自${official.site_name ?? '权威题源'}，仅作学习参考；判分按官方解答口径`,
      },
      meta: {
        notice,
        matched_by: 'none',
        score: official.confidence,
        derivation: official.derivation,
        dual_retrieval: dual,
      },
    }
  }

  /* --------------------- 5) 未命中：联网取证 + 独立解题 --------------------- */
  const web: SearchOutcome = preModel
    ? { enabled: false, provider: 'prefetch', results: [], evidence: '' }
    : await searchEvidence(stemText, trace)
  const solved = preModel ?? (await solveWithAgent({ stemText, evidence: web.evidence, trace, sampleId }))

  const notices: string[] = []
  if (dualNotice) notices.push(dualNotice)
  if (forcedMiss) notices.push(`未检索到原题，以下为模型独立解答（${forcedMiss.notice}）`)
  else if (official && !official.found && official.notice) notices.push(official.notice)
  if (web.results.length) notices.push(`已参考 ${web.results.length} 条联网检索结果`)
  else if (!web.enabled && !preModel) notices.push('联网检索未启用，本次没有外部来源')
  if (!notices.some((n) => n.includes('模型独立解答') || n.includes('官方'))) {
    notices.unshift('未检索到原题，以下为模型独立解答')
  }

  return {
    hit: false,
    question_id: null,
    stem: stemText || null,
    knowledge_points: solved.knowledge_points?.length
      ? solved.knowledge_points
      : opts.fallbackKnowledgePoints ?? [],
    standard_solution: {
      method: solved.solution.method,
      nodes: solved.solution.nodes,
      answer: solved.solution.answer,
    },
    source: {
      type: web.results.length ? 'web' : 'model_solution',
      url: web.results[0]?.url ?? null,
      license_note: web.results.length
        ? '模型在联网检索材料基础上组织，仅供参考，未与题库原题互校'
        : '模型生成内容，仅作参考，未与题库原题互校',
    },
    meta: {
      notice: notices.join('；'),
      matched_by: 'none',
      score: dual.candidates[0]?.score ?? dual.candidates[0]?.fingerprint_score ?? 0,
      derivation: solved.derivation,
      dual_retrieval: dual,
    },
  }
}

function exactDual(): DualMeta {
  return {
    enabled: false,
    reason: '题干指纹精确命中，无需双路判定',
    candidates: [],
    decision: 'exact',
  }
}

function archiveQuestionSolution(q: Question): void {
  if (!q.question_id || !q.standard_solution) return
  try {
    repo.upsertQuestionSolution({
      question_id: q.question_id,
      stem: q.stem,
      method: q.standard_solution.method,
      answer: q.standard_solution.answer,
      nodes: q.standard_solution.nodes,
      derivation: q.full_derivation ?? [],
      updated_at: new Date().toISOString(),
    })
  } catch {
    /* 归档失败不影响本次定位 */
  }
}

function bankHit(
  q: Question,
  score: number,
  matchedBy: 'exact' | 'fingerprint' | 'dual' | 'manual',
  dual: DualMeta,
): LocateResult {
  archiveQuestionSolution(q)
  return {
    hit: true,
    question_id: q.question_id,
    stem: q.stem,
    knowledge_points: q.knowledge_points,
    standard_solution: q.standard_solution,
    source: { type: 'bank', url: null, license_note: q.source.license_note },
    meta: {
      notice:
        matchedBy === 'exact'
          ? '题干完全相同，直接复用题库解答（未重新生成、未联网）'
          : matchedBy === 'dual'
            ? '双路一致命中题库原题，直接复用标准解（未调用模型解题）'
            : matchedBy === 'manual'
              ? '已由你从双路候选中确认原题，按题库标准解批改'
              : null,
      matched_by: matchedBy,
      score,
      derivation: q.full_derivation,
      dual_retrieval: dual,
    },
  }
}

function bankHitFromList(
  bank: Question[],
  cand: DualCandidate,
  score: number,
  matchedBy: 'fingerprint' | 'dual',
  dual: DualMeta,
): LocateResult | null {
  if (cand.source !== 'self_built_bank') return null
  const q = bank.find((x) => x.question_id === cand.question_id)
  return q ? bankHit(q, score, matchedBy, dual) : null
}

function userPoolHit(
  uq: UserQuestionRec,
  score: number,
  dual: DualMeta,
  matchedBy: 'exact' | 'dual' | 'fingerprint' = 'exact',
): LocateResult {
  const notice =
    matchedBy === 'exact'
      ? '命中题库中完全相同的原题，直接复用已有解答（未重新生成、未联网）'
      : matchedBy === 'dual'
        ? '双路一致命中公共题池原题，直接复用已有解答（未调用模型解题）'
        : '公共题池文本相似命中（向量通道不可用，降级单路）'
  return {
    hit: true,
    question_id: uq.question_id ?? uq.uq_id,
    stem: uq.stem,
    knowledge_points: uq.knowledge_points ?? [],
    standard_solution: {
      method: uq.standard_solution.method,
      nodes: uq.standard_solution.nodes,
      answer: uq.standard_solution.answer,
    },
    source: { type: 'user_upload', url: null, license_note: uq.source.license_note },
    meta: {
      notice,
      matched_by: matchedBy === 'exact' ? 'exact' : matchedBy === 'dual' ? 'dual' : 'fingerprint',
      score,
      derivation: uq.full_derivation ?? [],
      dual_retrieval: dual,
    },
  }
}

function userPoolHitFromList(
  pool: UserQuestionRec[],
  cand: DualCandidate,
  score: number,
  matchedBy: 'fingerprint' | 'dual',
  dual: DualMeta,
): LocateResult | null {
  if (cand.source !== 'user_pool') return null
  const uq = pool.find((u) => (u.question_id ?? u.uq_id) === cand.question_id || u.uq_id === cand.question_id)
  if (!uq) return null
  try {
    repo.bumpUserQuestionHit(uq.uq_id)
  } catch {
    /* 命中计数失败不影响定位 */
  }
  return userPoolHit(uq, score, dual, matchedBy)
}

/**
 * 人工裁定：学生从「双路检索未达成一致」的候选里确认原题。
 * 404 NOT_FOUND / 400 CANDIDATE_NOT_FOUND / 409 ALREADY_GRADED
 */
export async function applyLocateChoice(input: {
  confirmId: string
  ownerId: string
  source: string
  questionId: string
}): Promise<LocateResult> {
  const sol = repo.getConfirmation(input.confirmId)
  if (!sol || sol.confirmed_by !== input.ownerId) throw err.notFound('确认结果')
  const current = repo.getLocate(input.confirmId)
  if (!current) throw new ApiError(404, 'NOT_FOUND', '定位结果不存在')
  if (repo.findGradingByConfirm(input.confirmId, input.ownerId)) {
    throw new ApiError(409, 'ALREADY_GRADED', '该确认已完成批改，不能再更改原题', '如需更正请重新提交确认')
  }
  const dr = current.meta.dual_retrieval
  if (!dr || dr.decision !== 'needs_review') {
    throw new ApiError(400, 'CANDIDATE_NOT_FOUND', '当前定位结果不在待确认状态')
  }
  const candidate = (dr.candidates ?? []).find(
    (c) => c.source === input.source && c.question_id === input.questionId,
  )
  if (!candidate) throw new ApiError(400, 'CANDIDATE_NOT_FOUND', '所选题目不在候选列表中')

  const newDual: DualMeta = {
    ...dr,
    enabled: true,
    decision: 'manual_confirmed',
    reason: '已由学生从双路候选中确认原题',
    manual_choice: {
      at: nowIso(),
      source: input.source === 'user_pool' ? 'user_pool' : 'self_built_bank',
      question_id: input.questionId,
    },
  }
  const score = candidate.score
  let result: LocateResult | null = null
  if (input.source === 'user_pool') {
    const uq = repo
      .listUserQuestions()
      .find((u) => (u.question_id ?? u.uq_id) === input.questionId || u.uq_id === input.questionId)
    if (uq) {
      try {
        repo.bumpUserQuestionHit(uq.uq_id)
      } catch {
        /* ignore */
      }
      result = userPoolHit(uq, score, newDual, 'dual')
      result.meta.matched_by = 'manual'
      result.meta.notice = '已由你从双路候选中确认原题，按题库标准解批改'
    }
  } else {
    const q = allQuestions().find((x) => x.question_id === input.questionId)
    if (q) result = bankHit(q, score, 'manual', newDual)
  }
  if (!result) throw new ApiError(400, 'CANDIDATE_NOT_FOUND', '候选题目已不存在')
  repo.insertLocate({
    confirm_id: input.confirmId,
    owner_id: input.ownerId,
    result,
    created_at: nowIso(),
  })
  return result
}

import { allQuestions } from '../bank/questions'
import { findExactQuestion, stemHashOf } from '../bank/loader'
import { SAMPLE_MAP } from '../bank/samples'
import { env } from '../env'
import type { CallTrace } from '../gateway'
import { similarity } from '../lib/similarity'
import { logger } from '../lib/logger'
import { repo } from '../store/db'
import { searchEvidence, type SearchOutcome } from '../modules/websearch'
import { solveWithAgent } from '../modules/agent'
import { lookupOfficialSolution } from '../modules/official'
import { awaitOfficial, hasPrefetch, prefetchedModel, prefetchedOfficial } from '../modules/answer-prefetch'
import type { LocateResult, Question, RecognizeResult } from '../types'

const HIT_THRESHOLD = 0.62

/**
 * 题目定位（§5 / §9.3，下一迭代 B1 / B2 / D1 / D2 / E1）
 *
 * 判定顺序（严格短路，命中后不再联网、不再调用模型）：
 *   1. 用户题池：题干指纹完全相同 → 直接复用（E1，全站共享、去标识化）；
 *   2. 公共题库：题干指纹完全相同 → 直接复用（B1 exact）；
 *   3. 公共题库：高相似（≥ LOCATE_HIGH_SCORE）命中；
 *   4. 公共题库：中段相似（≥0.62）且与第二名拉开 ≥ LOCATE_MARGIN 才命中，否则按"疑似命中"处理，不自动复用；
 *   5. 未命中 → 联网检索取证（未配置搜索时显式降级）→ 独立解题（含结论自检）→ 标注来源。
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
  const ranked = bank
    .map((q) => ({ q, score: Number(similarity(stemText, q.stem_plain).toFixed(3)) }))
    .sort((a, b) => b.score - a.score)
  const top = ranked[0]
  const second = ranked[1]

  const dual = {
    enabled: false,
    // 面向用户只说明现状，不暴露「接口桩/下一迭代/联调」等开发语言（前端未启用时也不展示该行）
    reason: '双路互校暂未开放，当前以题库指纹与文本相似度检索为准',
    candidates: ranked.slice(0, 3).map((r) => ({
      source: 'self_built_bank',
      question_id: r.q.question_id,
      score: r.score,
    })),
  }

  /* ----------------------- 1) 用户题池：完全相同即复用 ----------------------- */
  if (!forcedMiss && stemText) {
    const uq = repo.findUserQuestionByStemHash(stemHashOf(stemText))
    if (uq) {
      repo.bumpUserQuestionHit(uq.uq_id)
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
          notice: '命中题库中完全相同的原题，直接复用已有解答（未重新生成、未联网）',
          matched_by: 'exact',
          score: 1,
          derivation: uq.full_derivation ?? [],
          dual_retrieval: dual,
        },
      }
    }
  }

  /* ------------------------- 2) 公共题库：完全相同 ------------------------- */
  if (!forcedMiss && stemText) {
    const exact = findExactQuestion(stemText)
    if (exact) return bankHit(exact, 1, 'exact', dual)
  }

  /* ------------------------- 3/4) 公共题库：相似度 ------------------------- */
  const gap = top && second ? Number((top.score - second.score).toFixed(3)) : 1
  const strong = Boolean(top && top.score >= env.locateHighScore)
  const separated = Boolean(top && top.score >= HIT_THRESHOLD && gap >= env.locateMargin)
  if (!forcedMiss && top && (strong || separated)) {
    return bankHit(top.q, top.score, 'fingerprint', dual)
  }

  /* ---------------- 4) 权威题库（按优先级）：学科网/菁优网/组卷网等的官方解答 ---------------- */
  // 识别期已经预取过（官方 + 模型并行）；这里先读预取结论，缺失才现查一次（有缓存，不重复抓页）。
  const prefetched = opts.taskId ? prefetchedOfficial(opts.taskId) : null
  let official = prefetched
  if (!official && !forcedMiss && stemText) {
    try {
      // 识别期已经查过就等那一路（最多再等一会儿），不再发第二次外网请求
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
    const notice = [official.notice, preModel ? '另有模型独立解答作互校参考（未参与判分）' : '']
      .filter(Boolean)
      .join('；')
    return {
      hit: false,
      question_id: null,
      stem: stemText || null,
      // T1：官方题源路径的标签以预取模型为准，为空时回退确认时定稿的标签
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
  // 模型解答若已在识别期并行算好就直接复用（同一题面不重复花钱），
  // 也就不再额外联网——预取那一路的 prompt 已经包含题面全部信息。
  const web: SearchOutcome = preModel
    ? { enabled: false, provider: 'prefetch', results: [], evidence: '' }
    : await searchEvidence(stemText, trace)
  const solved = preModel ?? (await solveWithAgent({ stemText, evidence: web.evidence, trace, sampleId }))

  const notices: string[] = []
  if (forcedMiss) notices.push(`未检索到原题，以下为模型独立解答（${forcedMiss.notice}）`)
  else if (official && !official.found) notices.push(official.notice)
  else if (top && top.score >= HIT_THRESHOLD && !strong && !separated)
    notices.push('题库中疑似存在相近题，但候选之间差异不足，未自动复用；以下为模型独立解答')
  else notices.push('未检索到原题，以下为模型独立解答')
  if (web.results.length) notices.push(`已参考 ${web.results.length} 条联网检索结果`)
  else if (!web.enabled && !preModel) notices.push('联网检索未启用，本次没有外部来源')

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
      score: top?.score ?? 0,
      derivation: solved.derivation,
      dual_retrieval: dual,
    },
  }
}

function bankHit(
  q: Question,
  score: number,
  matchedBy: 'exact' | 'fingerprint',
  dual: LocateResult['meta']['dual_retrieval'],
): LocateResult {
  // 题级标准解归档：同一道题（question_id）只保留一套节点，供复做/再次上传复用
  if (q.question_id && q.standard_solution) {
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

  return {
    hit: true,
    question_id: q.question_id,
    stem: q.stem,
    knowledge_points: q.knowledge_points,
    standard_solution: q.standard_solution,
    source: { type: 'bank', url: null, license_note: q.source.license_note },
    meta: {
      notice:
        matchedBy === 'exact' ? '题干完全相同，直接复用题库解答（未重新生成、未联网）' : null,
      matched_by: matchedBy,
      score,
      derivation: q.full_derivation,
      dual_retrieval: dual,
    },
  }
}

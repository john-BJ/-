import { env } from '../env'
import { ApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import { similarity } from '../lib/similarity'
import { newId, nowIso } from '../lib/util'
import { allQuestions } from '../bank/questions'
import { findExactQuestion, stemHashOf } from '../bank/loader'
import { call, type CallTrace } from '../gateway'
import { lookupOfficialSolution } from './official'
import { repo } from '../store/db'
import type {
  DirectAnswerRec,
  DirectAnswerResult,
  DirectAnswerSourceType,
  QuestionType,
  SubQuestion,
} from '../types'

/**
 * 选择题 / 填空题 / 判断题：直接输出答案 + 解析（不输出 nodes/steps）。
 *
 * 解析顺序（复用现有能力）：
 *   1) 用户题池 / 公共题库精确命中 → 题库答案 + analysis（缺失时模型补解析）
 *   2) 公共题库相似命中（高相似 / margin 规则同 locate）→ 同上
 *   3) 官方权威题源（按优先级）→ 官方答案 + 官方解析（缺失时模型补解析）
 *   4) 模型 direct 角色 → answer + analysis
 *
 * 响应字段严格白名单：sub_id / question_type / stem / options / answer / analysis /
 * knowledge_points / source / notice / confidence / created_at。
 */

const DIRECT_TYPES: QuestionType[] = ['single_choice', 'multi_choice', 'fill_blank', 'true_false']

export function isDirectQuestionType(t: string | null | undefined): boolean {
  return DIRECT_TYPES.includes(t as QuestionType)
}

/**
 * 是否走「直接出答案与解析」：题面是选择/填空/判断，**且没有手写步骤**。
 * 带手写步骤的填空题/选择题仍要进入确认 → 逐步判分 → 错因诊断链路（V0.9.4）。
 */
export function shouldDirectAnswer(q: Pick<SubQuestion, 'question_type' | 'steps'>): boolean {
  return isDirectQuestionType(q.question_type) && !(Array.isArray(q.steps) && q.steps.length > 0)
}

/** 对外响应白名单：只挑允许字段，绝不透传 nodes/skeleton/derivation/steps */
export function toPublicDirectAnswer(rec: DirectAnswerRec): DirectAnswerResult {
  return {
    sub_id: rec.sub_id,
    question_type: rec.question_type,
    stem: rec.stem,
    options: rec.options,
    answer: rec.answer,
    analysis: rec.analysis,
    knowledge_points: rec.knowledge_points,
    source: rec.source,
    notice: rec.notice,
    confidence: rec.confidence,
    created_at: rec.created_at,
  }
}

interface Resolved {
  answer: string
  analysis: string
  knowledge_points: string[]
  source: { type: DirectAnswerSourceType; url: string | null; license_note: string; site_name?: string | null }
  confidence: number
  notice: string | null
}

async function askModelForAnalysis(
  stem: string,
  sub: SubQuestion,
  referenceAnswer: string,
  trace: CallTrace[],
): Promise<{ analysis: string; knowledge_points: string[] }> {
  const out = await call<{ answer?: string; analysis?: string; knowledge_points?: string[] }>(
    'direct',
    {
      stemText: stem,
      questionType: sub.question_type,
      options: sub.options ?? [],
      referenceAnswer,
    },
    trace,
  )
  return {
    analysis: String(out?.analysis ?? '').trim(),
    knowledge_points: Array.isArray(out?.knowledge_points)
      ? out.knowledge_points.map((x) => String(x ?? '')).filter(Boolean).slice(0, 6)
      : [],
  }
}

async function resolveFromModel(
  stem: string,
  sub: SubQuestion,
  trace: CallTrace[],
): Promise<Resolved> {
  const out = await call<{
    answer?: string
    analysis?: string
    knowledge_points?: string[]
    confidence?: number
    basis?: string
  }>(
    'direct',
    {
      stemText: stem,
      questionType: sub.question_type,
      options: sub.options ?? [],
    },
    trace,
  )
  const answer = String(out?.answer ?? '').trim()
  const analysis = String(out?.analysis ?? '').trim()
  if (!answer && !analysis) {
    throw new ApiError(502, 'DIRECT_ANSWER_FAILED', '模型未给出答案与解析', '请稍后重试')
  }
  const conf = Number(out?.confidence)
  return {
    answer,
    analysis,
    knowledge_points: Array.isArray(out?.knowledge_points)
      ? out.knowledge_points.map((x) => String(x ?? '')).filter(Boolean).slice(0, 6)
      : [],
    source: { type: 'model_solution', url: null, license_note: '模型生成内容，仅作参考，未与题库原题互校' },
    confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0.6,
    notice: '未命中题库与权威题源，以下为模型直接给出的答案与解析',
  }
}

export async function resolveDirectAnswer(input: {
  taskId: string
  subId: string
  ownerId: string
  trace?: CallTrace[]
  force?: boolean
}): Promise<DirectAnswerResult> {
  const trace = input.trace ?? []
  const rec = repo.getRecognition(input.taskId)
  if (!rec || rec.owner_id !== input.ownerId) throw new ApiError(404, 'NOT_FOUND', '识别结果不存在')

  const questions = rec.questions ?? []
  const sub = questions.find((q) => q.sub_id === input.subId)
  if (!sub) throw new ApiError(404, 'NOT_FOUND', '子题不存在')
  if (!isDirectQuestionType(sub.question_type)) {
    throw new ApiError(400, 'NOT_DIRECT_TYPE', '该题不是选择题/填空题，请走步骤确认与批改', '无需直接答案解析')
  }
  if (Array.isArray(sub.steps) && sub.steps.length > 0) {
    throw new ApiError(400, 'NOT_DIRECT_TYPE', '该题包含手写步骤，请走步骤确认与逐步批改', '不再直接出答案')
  }

  const cached = repo.getDirectAnswer(input.taskId, input.subId)
  if (cached && !input.force) return toPublicDirectAnswer(cached)

  const stem = (sub.stem_text || rec.channel_ocr.stem.map((b) => b.text).join('')).trim()
  if (!stem) throw new ApiError(400, 'MISSING_STEM', '该题缺少题干文本，无法给出答案与解析')
  const options = sub.options ?? []
  const created_at = nowIso()

  let resolved: Resolved | null = null

  /* -------------------- 1) 用户题池 / 公共题库精确命中 -------------------- */
  try {
    const uq = repo.findUserQuestionByStemHash(stemHashOf(stem))
    if (uq && uq.standard_solution?.answer) {
      let analysis = ''
      let kps = uq.knowledge_points ?? []
      try {
        const extra = await askModelForAnalysis(stem, sub, uq.standard_solution.answer, trace)
        analysis = extra.analysis
        if (!kps.length) kps = extra.knowledge_points
      } catch (e) {
        logger.warn({ err: (e as Error).message }, '直接答案解析：题库解析补写失败')
      }
      resolved = {
        answer: uq.standard_solution.answer,
        analysis,
        knowledge_points: kps,
        source: { type: 'user_upload', url: null, license_note: uq.source.license_note },
        confidence: 1,
        notice: '命中题库中完全相同的原题，直接复用已有答案',
      }
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, '直接答案解析：用户题池查询失败')
  }

  if (!resolved) {
    try {
      const exact = findExactQuestion(stem)
      if (exact && exact.standard_solution?.answer) {
        let analysis = String(exact.analysis ?? '').trim()
        let kps = exact.knowledge_points ?? []
        if (!analysis) {
          try {
            const extra = await askModelForAnalysis(stem, sub, exact.standard_solution.answer, trace)
            analysis = extra.analysis
            if (!kps.length) kps = extra.knowledge_points
          } catch (e) {
            logger.warn({ err: (e as Error).message }, '直接答案解析：题库解析补写失败')
          }
        }
        resolved = {
          answer: exact.standard_solution.answer,
          analysis,
          knowledge_points: kps,
          source: { type: 'bank', url: null, license_note: exact.source.license_note },
          confidence: 1,
          notice: '题干完全相同，直接复用题库答案与解析（未重新生成、未联网）',
        }
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message }, '直接答案解析：公共题库精确查询失败')
    }
  }

  /* ------------------------- 2) 公共题库相似命中 ------------------------- */
  if (!resolved) {
    try {
      const bank = allQuestions()
      const ranked = bank
        .map((q) => ({ q, score: Number(similarity(stem, q.stem_plain).toFixed(3)) }))
        .sort((a, b) => b.score - a.score)
      const top = ranked[0]
      const second = ranked[1]
      const gap = top && second ? Number((top.score - second.score).toFixed(3)) : 1
      const strong = Boolean(top && top.score >= env.locateHighScore)
      const separated = Boolean(top && top.score >= 0.62 && gap >= env.locateMargin)
      if (top && (strong || separated) && top.q.standard_solution?.answer) {
        let analysis = String(top.q.analysis ?? '').trim()
        let kps = top.q.knowledge_points ?? []
        if (!analysis) {
          try {
            const extra = await askModelForAnalysis(stem, sub, top.q.standard_solution.answer, trace)
            analysis = extra.analysis
            if (!kps.length) kps = extra.knowledge_points
          } catch (e) {
            logger.warn({ err: (e as Error).message }, '直接答案解析：题库解析补写失败')
          }
        }
        resolved = {
          answer: top.q.standard_solution.answer,
          analysis,
          knowledge_points: kps,
          source: { type: 'bank', url: null, license_note: top.q.source.license_note },
          confidence: top.score,
          notice: '命中题库相近原题，复用其答案与解析',
        }
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message }, '直接答案解析：公共题库相似查询失败')
    }
  }

  /* ------------------------- 3) 官方权威题源 ------------------------- */
  if (!resolved) {
    try {
      const official = await lookupOfficialSolution(stem, trace)
      if (official.found && official.answer) {
        let analysis = String(official.analysis ?? '').trim()
        let kps: string[] = []
        if (!analysis) {
          const deriv = (official.derivation ?? [])
            .map((d) => `${d.text ?? ''}${d.latex ? ` ${d.latex}` : ''}`.trim())
            .filter(Boolean)
            .join('\n')
          analysis = deriv.trim()
        }
        if (!analysis) {
          try {
            const extra = await askModelForAnalysis(stem, sub, official.answer, trace)
            analysis = extra.analysis
            kps = extra.knowledge_points
          } catch (e) {
            logger.warn({ err: (e as Error).message }, '直接答案解析：官方解析补写失败')
          }
        }
        resolved = {
          answer: official.answer,
          analysis,
          knowledge_points: kps,
          source: {
            type: 'official_web',
            url: official.url,
            license_note: `抓取自${official.site_name ?? '权威题源'}，仅作学习参考`,
            site_name: official.site_name,
          },
          confidence: official.confidence,
          notice: official.notice,
        }
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message }, '直接答案解析：官方题源检索失败，继续走模型')
    }
  }

  /* ------------------------- 4) 模型 direct ------------------------- */
  if (!resolved) {
    resolved = await resolveFromModel(stem, sub, trace)
  }

  const row: DirectAnswerRec = {
    answer_id: newId('da'),
    task_id: input.taskId,
    sub_id: input.subId,
    owner_id: input.ownerId,
    question_type: sub.question_type,
    stem,
    options,
    answer: resolved.answer,
    analysis: resolved.analysis,
    knowledge_points: resolved.knowledge_points,
    source: resolved.source,
    notice: resolved.notice,
    confidence: resolved.confidence,
    created_at,
  }
  repo.insertDirectAnswer(row)
  await repo.settle()
  return toPublicDirectAnswer(row)
}

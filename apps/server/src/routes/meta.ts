import type { FastifyInstance } from 'fastify'
import { ApiError } from '../lib/errors'
import { SAMPLES } from '../bank/samples'
import { allQuestions, bankInfo } from '../bank/questions'
import { bankQuestionsFresh, bankTopicCounts } from '../bank/loader'
import { GRAPHS } from '../bank/graph'
import { gatewayMode } from '../gateway'
import { ERROR_LABELS } from '../types'
import { effectiveMode } from '../env'
import { getDualStatus } from '../locate/dual-index'

export default async function metaRoutes(app: FastifyInstance) {
  app.get('/api/meta', async () => {
    const topicCounts = bankTopicCounts()
    const allBank = bankQuestionsFresh()
    const mathQuestions = allBank.filter((q) => q.subject === 'math').length
    const physicsQuestions = allBank.filter((q) => q.subject === 'physics').length
    return {
      mode: gatewayMode(),
      is_mock: effectiveMode === 'mock',
      error_labels: ERROR_LABELS,
      samples: SAMPLES.map((s) => ({
        sample_id: s.sample_id,
        title: s.title,
        tag: s.tag,
        image_url: `/samples/${s.image_file}`,
        question_id: s.question_id,
      })),
      bank: {
        math_questions: mathQuestions,
        physics_questions: physicsQuestions,
        demo_questions: allQuestions().length - bankInfo().count,
        exponential: topicCounts.exponential ?? 0,
        logarithm: topicCounts.logarithm ?? 0,
        /** 题库数据文件状态（导入后从这里看是否生效） */
        source: {
          file: bankInfo().file,
          ok: bankInfo().ok,
          count: bankInfo().count,
          loaded_at: bankInfo().loaded_at,
        },
      },
      /** 范围外功能显式声明关闭，前端据此置灰入口；双路检索互校已开放 */
      features: {
        review_scheduling: true,
        feynman_followup: true,
        pdf_archive: true,
        similar_questions: true,
        dual_retrieval: true,
      },
      /** 双路检索状态（非敏感：不含题干/密钥/向量） */
      dual_status: getDualStatus(),
    }
  })

  app.get('/api/bank/graph', async (req) => {
    const subject = ((req.query as any)?.subject ?? 'math') as 'math' | 'physics'
    const graph = GRAPHS[subject]
    if (!graph) throw new ApiError(400, 'UNKNOWN_SUBJECT', '不支持的学科', '可选值：math / physics')
    return graph
  })

  /**
   * 题库列表（只含导入题库，不含站内演示题）。topic 过滤 + 可选分页（limit/offset）。
   * 不传 limit 时保持旧行为：返回全量。
   */
  app.get('/api/bank/questions', async (req) => {
    const q = (req.query as any) ?? {}
    const topic = typeof q.topic === 'string' && q.topic ? q.topic : undefined
    const subject = q.subject === 'math' || q.subject === 'physics' ? (q.subject as 'math' | 'physics') : undefined
    const all = bankQuestionsFresh()
    const scoped = subject ? all.filter((x) => x.subject === subject) : all
    const filtered = topic ? scoped.filter((x) => x.topic === topic) : scoped
    const total = filtered.length
    const rawLimit = Number(q.limit)
    const rawOffset = Number(q.offset)
    const hasPaging = Number.isFinite(rawLimit) && rawLimit > 0
    const limit = hasPaging ? Math.min(Math.floor(rawLimit), 200) : total
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const items = hasPaging ? filtered.slice(offset, offset + limit) : filtered
    return {
      total,
      offset,
      limit: hasPaging ? limit : total,
      items,
      /** 专题分布（未指定 subject 时为全库，指定后仅该学科），前端筛选器直接用 */
      topics: bankTopicCounts(subject),
      bank: { ok: bankInfo().ok, count: bankInfo().count, loaded_at: bankInfo().loaded_at },
    }
  })

  app.get('/api/bank/status', async () => bankInfo())
}

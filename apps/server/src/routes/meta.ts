import type { FastifyInstance } from 'fastify'
import { ApiError } from '../lib/errors'
import { SAMPLES } from '../bank/samples'
import { QUESTIONS } from '../bank/questions'
import { GRAPHS } from '../bank/graph'
import { gatewayMode } from '../gateway'
import { ERROR_LABELS } from '../types'

export default async function metaRoutes(app: FastifyInstance) {
  app.get('/api/meta', async () => ({
    mode: gatewayMode(),
    is_mock: false,
    error_labels: ERROR_LABELS,
    samples: SAMPLES.map(s => ({ sample_id: s.sample_id, title: s.title, tag: s.tag, image_url: `/samples/${s.image_file}`, question_id: s.question_id })),
    bank: { math_questions: QUESTIONS.length, exponential: QUESTIONS.filter(q => q.topic === 'exponential').length, logarithm: QUESTIONS.filter(q => q.topic === 'logarithm').length },
    features: { review_scheduling: true, feynman_followup: true, pdf_archive: false, similar_questions: false, asr: false },
  }))
  app.get('/api/bank/graph', async req => {
    const subject = ((req.query as any)?.subject ?? 'math') as 'math' | 'physics'
    const graph = GRAPHS[subject]
    if (!graph) throw new ApiError(400, 'UNKNOWN_SUBJECT', '不支持的学科', '可选值：math / physics')
    return graph
  })
  app.get('/api/bank/questions', async req => {
    const topic = (req.query as any)?.topic as string | undefined
    const items = topic ? QUESTIONS.filter(q => q.topic === topic) : QUESTIONS
    return { total: items.length, items }
  })
}

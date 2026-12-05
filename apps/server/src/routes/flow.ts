import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { imageSize } from 'image-size'
import { requireUser } from '../auth'
import { UPLOAD_DIR } from '../env'
import { uploadDirectory, platformMode } from '../platform/request'
import { ApiError, err } from '../lib/errors'
import { newId, nowIso } from '../lib/util'
import { repo } from '../store/db'
import type { ImageRec, RecognitionRec } from '../store/db'
import { call, type CallTrace, type OcrOutput, type VisionOutput } from '../gateway'
import { logger } from '../lib/logger'
import { applyDiffToSteps, avgConf, buildDiff } from '../merge/diff'
import { publicTask, startTask } from '../tasks'
import { locateQuestion } from '../locate/service'
import { gradeConfirmed } from '../grade/service'
import { SAMPLE_ORACLE } from '../bank/samples'
import type { ConfirmedSolution, ConfirmedStep, ErrorLabel, GradeResult, LocateResult, RecognizeResult } from '../types'
import { ERROR_LABELS } from '../types'

function extOf(mime: string): string {
  if (mime.includes('png')) return 'png'
  if (mime.includes('webp')) return 'webp'
  if (mime.includes('heic')) return 'heic'
  return 'jpg'
}

export default async function flowRoutes(app: FastifyInstance) {
  app.post('/api/uploads/presign', async (req) => {
    requireUser(req)
    return { mode: 'local_proxy', upload_url: '/api/uploads', fields: { sample_id: '', phash: '', is_exam_question: 'false' }, expires_in: 600, note: '文件通过已鉴权的上传接口保存' }
  })

  app.post('/api/uploads', async (req) => {
    const user = requireUser(req)
    const directory = uploadDirectory(UPLOAD_DIR)
    const file = await req.file({ limits: { fileSize: 12 * 1024 * 1024 } })
    if (!file) throw err.badRequest('缺少图片文件', 'NO_FILE')
    const buf = await file.toBuffer()
    if (!buf.length) throw err.badRequest('图片为空', 'EMPTY_FILE')
    if (!file.mimetype.startsWith('image/')) throw err.badRequest('只接受图片文件', 'BAD_MIME')
    const fields = file.fields as Record<string, { value?: unknown } | undefined>
    const sampleIdRaw = fields.sample_id?.value
    let sampleId = typeof sampleIdRaw === 'string' && sampleIdRaw ? sampleIdRaw : null
    if (!sampleId) {
      const query = (req.query as Record<string, unknown> | undefined)?.sample_id
      if (typeof query === 'string' && query) sampleId = query
    }
    const phashRaw = fields.phash?.value
    const phash = typeof phashRaw === 'string' && /^[0-9a-f]{8,32}$/i.test(phashRaw) ? phashRaw : null
    const isExam = String(fields.is_exam_question?.value ?? 'false') === 'true'
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
    const dup = sampleId ? repo.findDuplicate(user.user_id, sha256, phash, sampleId) : undefined
    if (dup) return {
      image_id: dup.image_id, image_uri: dup.uri, width: dup.width, height: dup.height,
      bytes: dup.bytes, sha256: dup.sha256, phash: dup.phash, mime: dup.mime,
      dedup_hit: true, duplicate_of: dup.image_id, sample_id: dup.sample_id,
    }
    let width = 0
    let height = 0
    try {
      const dimension = imageSize(buf)
      width = dimension.width ?? 0
      height = dimension.height ?? 0
    } catch {}
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'].includes(file.mimetype) && (!width || !height)) {
      throw err.badRequest('文件内容不是有效图片', 'BAD_IMAGE')
    }
    const image_id = newId('img')
    const filename = `${image_id}.${extOf(file.mimetype)}`
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, filename), buf)
    const rec: ImageRec = {
      image_id, owner_id: user.user_id, file: filename, uri: `/api/images/${image_id}`,
      width, height, bytes: buf.length, sha256, phash, mime: file.mimetype,
      sample_id: sampleId, is_exam_question: isExam, created_at: nowIso(),
    }
    repo.insertImage(rec)
    return {
      image_id, image_uri: rec.uri, width, height, bytes: rec.bytes, sha256, phash,
      mime: rec.mime, dedup_hit: false, duplicate_of: null, sample_id: sampleId,
    }
  })

  app.get('/api/images/:image_id', async (req, reply) => {
    const user = requireUser(req)
    const directory = uploadDirectory(UPLOAD_DIR)
    const { image_id } = req.params as { image_id: string }
    const img = repo.getImageOwned(image_id, user.user_id)
    if (!img) throw err.notFound('图片')
    const full = path.resolve(directory, img.file)
    if (path.dirname(full) !== path.resolve(directory) || !fs.existsSync(full)) throw err.notFound('图片文件')
    reply.type(img.mime).header('cache-control', 'private, no-store')
    return reply.send(fs.createReadStream(full))
  })

  app.post('/api/recognize', async (req) => {
    const user = requireUser(req)
    const directory = uploadDirectory(UPLOAD_DIR)
    const { image_id, is_exam_question } = (req.body ?? {}) as { image_id?: string; is_exam_question?: boolean }
    const img = repo.getImageOwned(String(image_id ?? ''), user.user_id)
    if (!img) throw err.notFound('图片')
    if (typeof is_exam_question === 'boolean' && img.is_exam_question !== is_exam_question) {
      repo.setImageExamFlag(img.image_id, user.user_id, is_exam_question)
      img.is_exam_question = is_exam_question
    }
    const trace: CallTrace[] = []
    const task = await startTask('recognize', user.user_id, async (ctx) => {
      const full = path.resolve(directory, img.file)
      if (path.dirname(full) !== path.resolve(directory)) throw err.notFound('图片文件')
      const imageBase64 = fs.readFileSync(full).toString('base64')
      ctx.setStage('版面切分', 12)
      let ocr: OcrOutput
      try {
        ocr = await call<OcrOutput>('ocr', { imageBase64, mime: img.mime, sampleId: img.sample_id, isExamQuestion: img.is_exam_question }, trace)
      } catch (error) {
        const code = error instanceof ApiError ? error.code : undefined
        logger.warn({ task: ctx.task_id, code }, 'ocr channel unavailable')
        ocr = { stem: [], formulas: [], layout: { regions: [] }, fallback: code === 'OCR_BLANK_IMAGE' ? 'blank' : 'unavailable' }
      }
      ctx.setStage('手写识别与切片', 52)
      const vision = await call<VisionOutput>('vision', { imageBase64, mime: img.mime, sampleId: img.sample_id, isExamQuestion: img.is_exam_question }, trace)
      ctx.setStage('双通道互校', 82)
      const diff = buildDiff(ocr.formulas, vision.steps)
      const steps = applyDiffToSteps(vision.steps, diff)
      const visionAvg = avgConf(steps.map((step) => step.conf))
      const warnings: string[] = []
      if (ocr.fallback === 'glm') warnings.push('印刷体通道不可用，已用视觉识别兜底，题干与公式请重点核对')
      if (ocr.fallback === 'unavailable') warnings.push('印刷体通道不可用，本次没有识别题干：请对照原图人工补录，或稍后重试')
      if (ocr.fallback === 'blank') warnings.push('图片近乎空白，未做印刷体识别：请重新拍摄，让题目占满画面')
      if (ocr.layout_source === 'none') warnings.push('印刷体通道未返回版面坐标，框选与双通道互校已降级为仅手写通道')
      if (ocr.conf_source === 'none') warnings.push('印刷体通道未返回逐块置信度，ocr_conf_avg 仅为占位值，不代表真实置信度')
      const isMock = !platformMode && Boolean(trace[0]?.model.startsWith('mock'))
      if (!img.sample_id && isMock) warnings.push('该图片未绑定演示样本，当前演示模式下无法产生识别结果')
      if (steps.some((step) => step.conf < 0.6)) warnings.push('存在置信度低于 0.6 的步骤，已标记为待确认')
      if (diff.some((item) => item.status === 'conflict')) warnings.push('双通道存在读数冲突，需在确认页裁定')
      const result: RecognizeResult = {
        task_id: ctx.task_id, image_uri: `/api/images/${img.image_id}`,
        channel_ocr: { stem: ocr.stem, formulas: ocr.formulas, layout: ocr.layout },
        channel_vision: { steps, removed_marks: vision.removed_marks }, diff,
        meta: {
          provider_mode: isMock ? 'mock' : 'live',
          ocr_conf_avg: avgConf(ocr.formulas.map((formula) => formula.conf)), vision_conf_avg: visionAvg,
          low_confidence: visionAvg < 0.7 || steps.some((step) => step.conf < 0.6), warnings,
          model_trace: trace, ocr_fallback: ocr.fallback ?? null,
          ocr_layout: ocr.layout_source ?? 'model', ocr_conf_source: ocr.conf_source ?? 'model',
          oracle: img.sample_id && isMock ? SAMPLE_ORACLE[img.sample_id] ?? null : null,
        },
      }
      const rec: RecognitionRec = { ...result, image_id: img.image_id, owner_id: user.user_id, sample_id: img.sample_id, created_at: nowIso() }
      repo.insertRecognition(rec)
      ctx.setStage('整理结果', 95)
    })
    return { task_id: task.task_id, task: publicTask(task) }
  })

  app.get('/api/tasks/:task_id', async (req) => {
    const user = requireUser(req)
    const { task_id } = req.params as { task_id: string }
    const task = repo.getTask(task_id)
    if (!task || task.owner_id !== user.user_id) throw err.notFound('任务')
    return { ...publicTask(task), result_ready: task.status === 'succeeded' && Boolean(repo.getRecognition(task_id) || repo.getGrading(task_id)) }
  })

  app.get('/api/recognitions/:task_id', async (req) => {
    const user = requireUser(req)
    const { task_id } = req.params as { task_id: string }
    const rec = repo.getRecognition(task_id)
    if (!rec || rec.owner_id !== user.user_id) throw err.notFound('识别结果')
    const { owner_id, ...rest } = rec
    return rest
  })

  app.post('/api/solutions/confirm', async (req) => {
    const user = requireUser(req)
    const body = (req.body ?? {}) as { task_id?: string; steps?: ConfirmedStep[]; student_note?: string; edits?: ConfirmedSolution['edits']; resolved_conflicts?: number[] }
    const rec = repo.getRecognition(String(body.task_id ?? ''))
    if (!rec || rec.owner_id !== user.user_id) throw err.notFound('识别结果')
    const steps = Array.isArray(body.steps) ? body.steps : []
    if (!steps.length) throw err.badRequest('至少保留 1 个步骤', 'EMPTY_SOLUTION')
    if (!steps.some((step) => step.included)) throw err.badRequest('所有步骤都被划掉，无法进入批改', 'EMPTY_SOLUTION')
    const cleanSteps: ConfirmedStep[] = steps.map((step, index) => {
      const text = String(step.text ?? '').slice(0, 2000)
      const latex = step.latex ? String(step.latex).slice(0, 2000) : null
      if (!text && !latex) throw err.badRequest(`第 ${index + 1} 步内容为空`, 'EMPTY_STEP')
      return { idx: index + 1, text, latex, included: Boolean(step.included) }
    })
    const resolved = new Set((body.resolved_conflicts ?? []).map(Number))
    const unresolved = rec.diff.filter((item) => item.status === 'conflict').map((item) => item.step).filter((step) => !resolved.has(step))
    if (unresolved.length) throw new ApiError(409, 'CONFLICT_UNRESOLVED', `第 ${unresolved.join('、')} 步的双通道冲突尚未裁定`, '每个冲突项必须选择其中一个候选或自行改写后才能确认')
    const previous = repo.listConfirmationsByTask(rec.task_id)
    const solution: ConfirmedSolution = {
      confirm_id: newId('cfm'), task_id: rec.task_id, confirmed_at: nowIso(), version: previous.length + 1,
      steps: cleanSteps, student_note: String(body.student_note ?? '').slice(0, 1000),
      edits: Array.isArray(body.edits) ? body.edits.slice(0, 200) : [], excluded_marks: rec.channel_vision.removed_marks,
      confirmed_by: user.user_id,
    }
    repo.insertConfirmation(solution)
    return solution
  })

  app.get('/api/solutions/:confirm_id', async (req) => {
    const user = requireUser(req)
    const { confirm_id } = req.params as { confirm_id: string }
    const solution = repo.getConfirmation(confirm_id)
    if (!solution || solution.confirmed_by !== user.user_id) throw err.notFound('确认结果')
    return solution
  })

  async function ensureLocate(solution: ConfirmedSolution, userId: string): Promise<LocateResult> {
    const cached = repo.getLocate(solution.confirm_id)
    if (cached) return cached
    const rec = repo.getRecognition(solution.task_id)
    if (!rec || rec.owner_id !== userId) throw err.notFound('识别结果')
    const img = repo.getImageOwned(rec.image_id, userId)
    const trace: CallTrace[] = []
    const result = await locateQuestion(rec, img?.sample_id ?? null, trace)
    repo.insertLocate({ confirm_id: solution.confirm_id, owner_id: userId, result, created_at: nowIso() })
    return result
  }

  app.post('/api/locate', async (req) => {
    const user = requireUser(req)
    const { confirm_id } = (req.body ?? {}) as { confirm_id?: string }
    const solution = repo.getConfirmation(String(confirm_id ?? ''))
    if (!solution || solution.confirmed_by !== user.user_id) throw err.notFound('确认结果')
    const result = await ensureLocate(solution, user.user_id)
    return { ...result, meta: { ...result.meta, derivation: [] } }
  })

  app.post('/api/grade', async (req) => {
    const user = requireUser(req)
    const { confirm_id } = (req.body ?? {}) as { confirm_id?: string }
    const solution = repo.getConfirmation(String(confirm_id ?? ''))
    if (!solution || solution.confirmed_by !== user.user_id) throw err.confirmRequired()
    const versions = repo.listConfirmationsByTask(solution.task_id)
    if (solution.version !== Math.max(...versions.map((version) => version.version))) {
      throw new ApiError(409, 'STALE_CONFIRM', '该确认版本已被新的确认覆盖，请使用最新版本批改')
    }
    const located = await ensureLocate(solution, user.user_id)
    const standard = located.standard_solution
    if (!standard) throw new ApiError(502, 'NO_STANDARD_SOLUTION', '题库与模型均未给出可用解答')
    const trace: CallTrace[] = []
    const task = await startTask('grade', user.user_id, async (ctx) => {
      const rec = repo.getRecognition(solution.task_id)
      ctx.setStage('读取确认结果', 25)
      const result: GradeResult = gradeConfirmed({
        confirmed: solution, grade_task_id: ctx.task_id, nodes: standard.nodes, answer: standard.answer,
        method: standard.method, question_id: located.question_id,
        source_type: located.source.type === 'bank' ? 'bank' : 'model_solution', notice: located.meta.notice,
        trace, oracle: rec?.meta.oracle ?? null,
        origSteps: rec?.channel_vision.steps.map((step) => ({ idx: step.idx, text: step.text, latex: step.latex })),
      })
      ctx.setStage('生成批改报告', 80)
      repo.insertGrading({ task_id: ctx.task_id, confirm_id: solution.confirm_id, owner_id: user.user_id, result, derivation: located.meta.derivation ?? [], created_at: nowIso() }, (located.stem ?? '').slice(0, 90))
      repo.ensureSchedule(ctx.task_id, user.user_id, located.question_id)
    })
    return { task_id: task.task_id, task: publicTask(task) }
  })

  app.get('/api/gradings/:task_id', async (req) => {
    const user = requireUser(req)
    const { task_id } = req.params as { task_id: string }
    const grading = repo.getGrading(task_id)
    if (!grading || grading.owner_id !== user.user_id) throw err.notFound('批改结果')
    return { ...grading.result, student_free_note: repo.getNote(task_id)?.note ?? '' }
  })

  app.get('/api/gradings/:task_id/derivation', async (req) => {
    const user = requireUser(req)
    const { task_id } = req.params as { task_id: string }
    const grading = repo.getGrading(task_id)
    if (!grading || grading.owner_id !== user.user_id) throw err.notFound('批改结果')
    return { task_id, unlocked_at: nowIso(), derivation: grading.derivation, note: '完整推导仅本次展示，不改变首错步与主错因标签' }
  })

  app.patch('/api/gradings/:task_id/note', async (req) => {
    const user = requireUser(req)
    const { task_id } = req.params as { task_id: string }
    const grading = repo.getGrading(task_id)
    if (!grading || grading.owner_id !== user.user_id) throw err.notFound('批改结果')
    const { note } = (req.body ?? {}) as { note?: string }
    const text = String(note ?? '').slice(0, 500)
    repo.upsertNote(task_id, user.user_id, text)
    return { ok: true, note: text, visibility: 'self_only', counted_in_stats: false }
  })

  app.get('/api/labels', async () => ({ labels: ERROR_LABELS as ErrorLabel[] }))
}

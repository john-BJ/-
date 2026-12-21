import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { requireOwner } from '../owner'
import { SAMPLES } from '../bank/samples'
import { PUBLIC_SAMPLE_DIR, UPLOAD_DIR, env } from '../env'
import sharp from 'sharp'
import { ApiError, err } from '../lib/errors'
import { IMAGE_SIG_TTL_SEC, signImagePath, verifyImageSig } from '../lib/image-sign'
import { newId, nowIso } from '../lib/util'
import { phashDistance, repo } from '../store/db'
import type { ImageRec, RecognitionRec } from '../store/db'
import { call, type CallTrace, type OcrOutput, type VisionOutput } from '../gateway'
import { logger } from '../lib/logger'
import { modelQuota } from '../lib/rate-limit'
import { applyDiffToSteps, avgConf, buildDiff } from '../merge/diff'
import { publicTask, startTask } from '../tasks'
import { locateQuestion } from '../locate/service'
import { stemHashOf } from '../bank/loader'
import { gradeConfirmed } from '../grade/service'
import { ensureProbes } from '../modules/feynman/probe'
import { prepareProbePool } from '../modules/feynman/pool'
import { getTagging, startTagging } from '../modules/knowledge/prefetch'
import { normalizeKnowledgeTags } from '../modules/knowledge/tagging'
import { isDirectQuestionType, resolveDirectAnswer, shouldDirectAnswer } from '../modules/direct-answer'
import { SAMPLE_ORACLE } from '../bank/samples'
import { awaitPrefetch, getPrefetch, startPrefetch } from '../modules/answer-prefetch'
import { refineSegmentsWithAI } from '../modules/steps/segment'
import type {
  ConfirmedSolution,
  ConfirmedStep,
  ErrorLabel,
  GradeResult,
  LocateResult,
  RecognizeResult,
  SubQuestion,
} from '../types'
import { overlapRatio } from '../lib/similarity'
import { ERROR_LABELS } from '../types'
import { normalizeStandardSolution } from '../modules/steps/normalize'
import { notifyUserPoolChanged } from '../locate/dual-index'
import { normalizeWrongSteps } from '../modules/wrong-steps'

/** 是否允许走「确认 → 逐步批改」：解答题/未知题型，或带手写步骤的选择/填空题 */
function canStepConfirm(q: SubQuestion): boolean {
  if (!isDirectQuestionType(q.question_type)) return true
  return Array.isArray(q.steps) && q.steps.length > 0
}

/** 三种答案来源统一走 normalizeNodes 适配器；修正告警记入 meta.warnings */
function withNormalizedSolution(res: LocateResult): LocateResult {
  if (!res.standard_solution) return res
  const { solution, warnings } = normalizeStandardSolution(res.standard_solution)
  if (!solution) return res
  const prevWarnings = res.meta.warnings ?? []
  const merged = Array.from(new Set([...prevWarnings, ...warnings]))
  return {
    ...res,
    standard_solution: solution,
    meta: merged.length ? { ...res.meta, warnings: merged } : res.meta,
  }
}

export default async function flowRoutes(app: FastifyInstance) {
  /* ------------------------------- 上传 ------------------------------- */

  // 预留预签名直传形态：真实对象存储接入时把 upload_url 换成 OSS/S3 的预签名地址即可
  app.post('/api/uploads/presign', async () => ({
    mode: 'local_proxy',
    upload_url: '/api/uploads',
    fields: { sample_id: '', phash: '', is_exam_question: 'false' },
    expires_in: 600,
    note: 'MVP 以本地文件目录模拟对象存储，接口形态与预签名一致',
  }))

  app.post('/api/uploads', async (req) => {
    const user = requireOwner(req)

    // 先按 content-length 粗判，避免把超大文件读进内存（BUG-07）
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared && declared > 12 * 1024 * 1024 + 64 * 1024) {
      throw new ApiError(413, 'FILE_TOO_LARGE', '图片超过 12MB 限制', '请压缩或重拍后再上传')
    }

    const file = await req.file({ limits: { fileSize: 12 * 1024 * 1024 } })
    if (!file) throw err.badRequest('缺少图片文件', 'NO_FILE')

    const buf = await file.toBuffer()
    if (file.file.truncated) {
      throw new ApiError(413, 'FILE_TOO_LARGE', '图片超过 12MB 限制', '请压缩或重拍后再上传')
    }
    if (!buf.length) throw err.badRequest('图片为空', 'EMPTY_FILE')

    // 只接受可安全重编码的位图；SVG / HEIC 一律拒绝（BUG-08）
    const ALLOWED = ['image/jpeg', 'image/png', 'image/webp']
    if (!ALLOWED.includes(file.mimetype)) {
      throw new ApiError(415, 'UNSUPPORTED_IMAGE', '不支持该图片格式', '请转成 JPG 或 PNG 后上传')
    }

    const fields = file.fields as Record<string, { value?: unknown } | undefined>
    const sampleIdRaw = fields.sample_id?.value
    let sampleId = typeof sampleIdRaw === 'string' && sampleIdRaw ? sampleIdRaw : null
    // 兜底：multipart 流中字段可能晚于文件到达，允许用查询参数补传
    if (!sampleId) {
      const q = (req.query as Record<string, unknown> | undefined)?.sample_id
      if (typeof q === 'string' && q) sampleId = q
    }
    // 样本绑定白名单 + 文件哈希校验，客户端不能任意指定
    if (sampleId) {
      const sample = SAMPLES.find((x) => x.sample_id === sampleId)
      if (!sample) throw err.badRequest('样本不存在', 'BAD_SAMPLE')
      const samplePath = path.join(PUBLIC_SAMPLE_DIR, sample.image_file)
      const sampleHash = fs.existsSync(samplePath) ? crypto.createHash('sha256').update(fs.readFileSync(samplePath)).digest('hex') : ''
      const actual = crypto.createHash('sha256').update(buf).digest('hex')
      if (!sampleHash || sampleHash !== actual) sampleId = null
    }

    const phashRaw = fields.phash?.value
    const phash = typeof phashRaw === 'string' && /^[0-9a-f]{8,32}$/i.test(phashRaw) ? phashRaw : null
    const isExam = String(fields.is_exam_question?.value ?? 'false') === 'true'

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex')

    // 去重：同 owner、同样本归属（未绑定样本即「无样本」这一组）下，
    // 精确哈希命中，或感知哈希汉明距离 ≤5 视为同一张图。
    // 这里不再以「是否绑定样本」为前提：否则同一张非样本图连传两次会生成两条记录。
    const dup = repo.findDuplicate(user.user_id, sha256, phash, sampleId)
    if (dup) {
      return {
        image_id: dup.image_id,
        image_uri: dup.uri,
        width: dup.width,
        height: dup.height,
        bytes: dup.bytes,
        sha256: dup.sha256,
        phash: dup.phash,
        mime: dup.mime,
        dedup_hit: true,
        duplicate_of: dup.image_id,
        sample_id: dup.sample_id,
        sample_bound: Boolean(dup.sample_id),
      }
    }

    // 原图落库：不裁剪背景、不缩放、不重编码，保留用户上传的完整图片（V0.9.2）
    // 仍用 sharp 校验内容确实是可解码图片（拒绝伪装文件），并读取原始宽高
    let meta: { width?: number; height?: number; orientation?: number }
    try {
      meta = await sharp(buf, { failOn: 'error' }).metadata()
      if (!meta.width || !meta.height) throw new Error('no dimensions')
    } catch {
      throw err.badRequest('文件内容不是有效图片', 'BAD_IMAGE')
    }
    // 按 EXIF 方向给出展示宽高（文件字节保持原样，浏览器会自动按 EXIF 摆正）
    const orientation = meta.orientation ?? 1
    const swapped = orientation >= 5 && orientation <= 8
    const outW = swapped ? meta.height! : meta.width!
    const outH = swapped ? meta.width! : meta.height!
    const mime = file.mimetype
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'

    const image_id = newId('img')
    const filename = `${image_id}.${ext}`
    fs.mkdirSync(UPLOAD_DIR, { recursive: true })
    fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf)

    const rec: ImageRec = {
      image_id,
      owner_id: user.user_id,
      file: filename,
      uri: `/api/images/${image_id}`,
      width: outW,
      height: outH,
      bytes: buf.length,
      sha256,
      phash,
      mime,
      sample_id: sampleId,
      is_exam_question: isExam,
      created_at: nowIso(),
    }
    repo.insertImage(rec)

    return {
      image_id,
      image_uri: rec.uri,
      width: outW,
      height: outH,
      bytes: rec.bytes,
      sha256,
      phash,
      mime,
      dedup_hit: false,
      duplicate_of: null,
      sample_id: sampleId,
      sample_bound: Boolean(sampleId),
    }
  })

  /** 短时签名地址：<img> 不能带 Authorization，用 5 分钟 HMAC 凭证代替 access token（BUG-09） */
  app.get('/api/images/:image_id/sign', async (req) => {
    const user = requireOwner(req)
    const { image_id } = req.params as { image_id: string }
    const img = repo.getImageOwned(image_id, user.user_id)
    if (!img) throw err.notFound('图片')
    return { url: signImagePath(image_id, user.user_id), expires_in: IMAGE_SIG_TTL_SEC }
  })

  app.get('/api/images/:image_id', async (req, reply) => {
    const { image_id } = req.params as { image_id: string }
    const q = (req.query as Record<string, unknown> | undefined) ?? {}
    let userId: string | null = null
    if (typeof q.sig === 'string' && typeof q.exp === 'string') {
      userId = verifyImageSig(image_id, q.sig, q.exp, String(q.u ?? ''))
      if (!userId) throw new ApiError(403, 'SIGNATURE_EXPIRED', '图片链接已过期', '刷新页面重新获取')
    } else {
      userId = requireOwner(req).user_id
    }
    const img = repo.getImageOwned(image_id, userId)
    if (!img) throw err.notFound('图片')
    const full = path.join(UPLOAD_DIR, img.file)
    if (!fs.existsSync(full)) throw err.notFound('图片文件')
    reply
      .type(img.mime || 'image/jpeg')
      .header('cache-control', 'private, max-age=300')
      .header('X-Content-Type-Options', 'nosniff')
    return reply.send(fs.createReadStream(full))
  })

  /* ------------------------------- 识别 ------------------------------- */

  app.post('/api/recognize', async (req) => {
    const user = requireOwner(req)
    modelQuota.hit(user.account_id)
    const { image_id, is_exam_question } = (req.body ?? {}) as {
      image_id?: string
      is_exam_question?: boolean
    }
    const img = repo.getImageOwned(String(image_id ?? ''), user.user_id)
    if (!img) throw err.notFound('图片')

    // 真题标记可在识别前调整，服务端以最新标记做内容合规闸门（§4）
    if (typeof is_exam_question === 'boolean' && img.is_exam_question !== is_exam_question) {
      repo.setImageExamFlag(img.image_id, user.user_id, is_exam_question)
      img.is_exam_question = is_exam_question
    }

    const trace: CallTrace[] = []
    const task = startTask('recognize', user.user_id, async (ctx) => {
      const buf = fs.readFileSync(path.join(UPLOAD_DIR, img.file))
      const imageBase64 = buf.toString('base64')

      // 需求①：OCR 与 AI 同时起跑，不再「等 OCR 完成再启动 AI」。
      // 用 allSettled：任一通道失败都不拖死另一条；印刷体失败按原口径降级为空通道。
      ctx.setStage('双通道并行识别', 18)
      const [ocrSettled, visionSettled] = await Promise.allSettled([
        call<OcrOutput>(
          'ocr',
          { imageBase64, mime: img.mime, sampleId: img.sample_id, isExamQuestion: img.is_exam_question },
          trace,
        ),
        call<VisionOutput>(
          'vision',
          { imageBase64, mime: img.mime, sampleId: img.sample_id, isExamQuestion: img.is_exam_question },
          trace,
        ),
      ])

      let ocr: OcrOutput
      if (ocrSettled.status === 'fulfilled') {
        ocr = ocrSettled.value
      } else {
        const code = (ocrSettled.reason as any)?.code
        logger.warn({ task: ctx.task_id, code }, 'ocr channel unavailable')
        ocr = { stem: [], formulas: [], layout: { regions: [] }, fallback: code === 'OCR_BLANK_IMAGE' ? 'blank' : 'unavailable' }
      }
      // 手写通道是主通道：它失败就是识别失败（与原实现一致），不拿半份结果糊弄下游
      if (visionSettled.status === 'rejected') throw visionSettled.reason
      const vision = visionSettled.value

      // 多题切分：以视觉通道的 questions[] 为准；旧结构/旧 mock 无 questions 时包装为单题
      const rawQuestions: SubQuestion[] = vision.questions?.length
        ? vision.questions
        : [
            {
              sub_id: 'q1',
              idx: 1,
              bbox: null,
              stem_text: (vision.stem_text || ocr.stem.map((b) => b.text).join('')).trim(),
              question_type: 'unknown' as const,
              steps: vision.steps,
              removed_marks: vision.removed_marks,
            },
          ]
      const questions: SubQuestion[] = []
      ctx.setStage('按题分步与双通道互校', 78)
      for (const q of rawQuestions) {
        const qSteps = q.steps ?? []
        // 只有「选择题/填空题 且 无手写步骤」才直接出答案；带手写步骤仍走确认 → 逐步判分
        const direct = shouldDirectAnswer(q)
        if (direct) {
          // 选择题/填空题：直接输出答案 + 解析，不做逻辑分步与双通道互校
          questions.push({ ...q, steps: qSteps, removed_marks: q.removed_marks ?? [], logical_steps: [], diff: [] })
          continue
        }
        const logical = qSteps.length ? await refineSegmentsWithAI(qSteps, trace) : []
        const relatedFormulas = q.bbox
          ? ocr.formulas.filter((f) => overlapRatio(f.bbox, q.bbox!) >= 0.2)
          : rawQuestions.length === 1
            ? ocr.formulas
            : []
        const diff = buildDiff(relatedFormulas, qSteps)
        const steps = applyDiffToSteps(qSteps, diff)
        questions.push({ ...q, steps, logical_steps: logical, diff })
      }

      const multi = questions.length > 1
      const primary = questions[0]
      const allSteps = multi ? questions.flatMap((q) => q.steps) : primary.steps
      const allDiff = multi ? questions.flatMap((q) => q.diff ?? []) : primary.diff ?? []
      const primaryLogical = primary.logical_steps ?? []
      const removedMarks = multi ? vision.removed_marks : primary.removed_marks

      // 需求①：单题在 AI 给出题面时就并行预取官方解答 + 模型解答；多题由各子题按需检索（避免错用整图题面）
      const stemForQuery = (primary.stem_text || vision.stem_text || ocr.stem.map((b) => b.text).join('')).trim()
      if (!multi) {
        ctx.setStage('检索官方解答（后台并行）', 62)
        startPrefetch(ctx.task_id, stemForQuery, trace)
      }

      // T1/T2：识别期后台打知识标签 + 预生成题目级费曼探针（fire-and-forget，不阻塞识别返回）
      if (stemForQuery) {
        startTagging(ctx.task_id, stemForQuery)
        void prepareProbePool(
          { ownerId: user.user_id, recognitionTaskId: ctx.task_id, stem: stemForQuery, questionId: null, knowledgePoints: [] },
          trace,
        ).catch(() => undefined)
      }

      const visionAvg = avgConf(allSteps.map((s) => s.conf))
      const warnings: string[] = []
      if (multi) {
        const directCount = questions.filter((q) => shouldDirectAnswer(q)).length
        warnings.push(
          directCount > 0
            ? `识别到 ${questions.length} 道题，已自动切分；其中 ${directCount} 道无手写步骤的选择题/填空题将直接给出答案与解析`
            : `识别到 ${questions.length} 道题，已自动切分；各题均有手写步骤，将逐题确认后批改`,
        )
      }
      if (ocr.fallback && ocr.fallback !== 'unavailable' && ocr.fallback !== 'blank') {
        warnings.push('印刷体通道未成功，已用视觉模型兜底（单通道降级），题干与公式请重点核对')
      }
      if (ocr.fallback === 'unavailable') warnings.push('印刷体通道不可用，本次没有识别题干：请对照原图人工补录，或稍后重试')
      if (ocr.fallback === 'blank') warnings.push('图片近乎空白，未做印刷体识别：请重新拍摄，让题目占满画面')
      // OCR 上游（纯文本模型）不返回 bbox 与逐块置信度：只记服务端开发日志，不向学生展示技术告警
      if (ocr.layout_source === 'none') {
        logger.debug({ task: ctx.task_id }, 'ocr layout unavailable: dual-channel cross-check runs on handwriting/text only')
      }
      if (ocr.conf_source === 'none') {
        logger.debug({ task: ctx.task_id }, 'ocr confidence unavailable: placeholder confidence is not used for grading')
      }
      if (!img.sample_id && trace[0]?.model.startsWith('mock')) {
        warnings.push('该图片未绑定演示样本，当前演示模式下无法产生识别结果')
      }
      if (allSteps.some((s) => s.conf < 0.6)) warnings.push('存在置信度偏低的步骤，已标记为待核对')
      if (allDiff.some((d) => d.status === 'conflict')) warnings.push('双通道存在读数冲突，需在确认页裁定')
      if (primaryLogical.length && primaryLogical.length < primary.steps.length) {
        warnings.push(`已按学生书写逻辑把 ${primary.steps.length} 行识别结果合并为 ${primaryLogical.length} 步，请核对分步是否与你的思路一致`)
      }

      const result: RecognizeResult = {
        task_id: ctx.task_id,
        image_uri: `/api/images/${img.image_id}`,
        channel_ocr: { stem: ocr.stem, formulas: ocr.formulas, layout: ocr.layout },
        channel_vision: { steps: multi ? vision.steps : primary.steps, removed_marks: removedMarks, logical_steps: multi ? [] : primaryLogical },
        diff: multi ? [] : primary.diff ?? [],
        questions,
        meta: {
          provider_mode: trace[0]?.model.startsWith('mock') ? 'mock' : 'live',
          ocr_conf_avg: avgConf(ocr.formulas.map((f) => f.conf)),
          vision_conf_avg: visionAvg,
          low_confidence: visionAvg < 0.7 || allSteps.some((s) => s.conf < 0.6),
          warnings,
          model_trace: trace,
          ocr_fallback: ocr.fallback ?? null,
          ocr_layout: ocr.layout_source ?? 'model',
          ocr_conf_source: ocr.conf_source ?? 'model',
          prefetch: getPrefetch(ctx.task_id) ?? undefined,
          knowledge_tags: getTagging(ctx.task_id) ?? undefined,
          oracle: img.sample_id && trace[0]?.model.startsWith('mock') ? SAMPLE_ORACLE[img.sample_id] ?? null : null,
        },
      }

      const rec: RecognitionRec = {
        ...result,
        image_id: img.image_id,
        owner_id: user.user_id,
        sample_id: img.sample_id,
        created_at: nowIso(),
      }
      repo.insertRecognition(rec)
      ctx.setStage('整理结果', 95)
    })

    return { task_id: task.task_id }
  })

  app.get('/api/tasks/:task_id', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const task = repo.getTask(task_id)
    if (!task || task.owner_id !== user.user_id) throw err.notFound('任务')
    return {
      ...publicTask(task),
      result_ready:
        task.status === 'succeeded' &&
        Boolean(repo.getRecognition(task_id) || repo.getGrading(task_id)),
    }
  })

  app.get('/api/recognitions/:task_id', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const rec = repo.getRecognition(task_id)
    if (!rec || rec.owner_id !== user.user_id) throw err.notFound('识别结果')
    const { owner_id, ...rest } = rec
    return rest
  })

  /* ------------------------------ 回显确认 ------------------------------ */

  /** T1：识别期知识标签状态（后台打标，不阻塞识别返回） */
  app.get('/api/recognitions/:task_id/knowledge-tags', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const rec = repo.getRecognition(task_id)
    if (!rec || rec.owner_id !== user.user_id) throw err.notFound('识别结果')
    const snap = getTagging(task_id)
    if (snap) return { task_id, ...snap }
    return {
      task_id,
      state: 'skipped',
      knowledge_points: [],
      tag_ids: [],
      source: 'none',
      confidence: 0,
      notice: '该识别任务没有打标记录（可能已过期）',
    }
  })

  app.post('/api/solutions/confirm', async (req) => {
    const user = requireOwner(req)
    const body = (req.body ?? {}) as {
      task_id?: string
      steps?: ConfirmedStep[]
      student_note?: string
      edits?: ConfirmedSolution['edits']
      resolved_conflicts?: number[]
      /** B2：人工修正后的题干（参与题库匹配；为空回退识别原文） */
      stem?: string
      /** A1：复做确认指向的原批改 task_id */
      redo_of?: string
      /** A2：复制错题补做的确认来源 */
      source?: 'ocr' | 'copy'
      /** 多题子题 id（q1/q2…）；不传时旧单题默认取第一题 */
      sub_id?: string
      /** T1：确认时定稿的知识标签（受控词表规范名，1–5 个）；未传则取识别期后台结果 */
      knowledge_points?: string[]
    }

    const rec = repo.getRecognition(String(body.task_id ?? ''))
    if (!rec || rec.owner_id !== user.user_id) throw err.notFound('识别结果')

    const subIdRaw = typeof body.sub_id === 'string' && body.sub_id.trim() ? body.sub_id.trim() : null
    const recQuestions = rec.questions ?? []
    let sub: SubQuestion | null = null
    if (subIdRaw) {
      sub = recQuestions.find((q) => q.sub_id === subIdRaw) ?? null
      if (!sub) throw err.notFound('子题')
      if (!canStepConfirm(sub)) {
        throw new ApiError(400, 'NOT_SOLUTION_TYPE', '该题为选择题/填空题，直接查看答案解析即可', '无需步骤确认')
      }
    } else if (recQuestions.length > 1) {
      throw err.badRequest('多题识别结果必须指定 sub_id', 'SUB_ID_REQUIRED')
    } else if (recQuestions.length === 1) {
      sub = recQuestions[0]
      if (!canStepConfirm(sub)) {
        throw new ApiError(400, 'NOT_SOLUTION_TYPE', '该题为选择题/填空题，直接查看答案解析即可', '无需步骤确认')
      }
    }

    const steps = Array.isArray(body.steps) ? body.steps : []
    if (!steps.length) throw err.badRequest('至少保留 1 个步骤', 'EMPTY_SOLUTION')
    if (!steps.some((s) => s.included)) {
      throw err.badRequest('所有步骤都被划掉，无法进入批改', 'EMPTY_SOLUTION')
    }

    const cleanSteps: ConfirmedStep[] = steps.map((s, i) => {
      const text = String(s.text ?? '').slice(0, 2000)
      const latex = s.latex ? String(s.latex).slice(0, 2000) : null
      if (!text && !latex) throw err.badRequest(`第 ${i + 1} 步内容为空`, 'EMPTY_STEP')
      return {
        idx: i + 1,
        text,
        latex,
        included: Boolean(s.included),
        // 追溯：这一步由哪几行识别切片组成、学生原稿里的分步标记是什么
        lines: Array.isArray(s.lines) ? s.lines.map(Number).filter((n) => Number.isFinite(n)).slice(0, 32) : undefined,
        marker: typeof s.marker === 'string' && s.marker ? s.marker.slice(0, 8) : null,
      }
    })

    // 服务端二次校验：冲突项必须已裁定，不存在「忽略冲突直接确认」的路径
    const activeDiff = sub?.diff ?? rec.diff
    const conflictSteps = activeDiff.filter((d) => d.status === 'conflict').map((d) => d.step)
    const resolved = new Set((body.resolved_conflicts ?? []).map(Number))
    const unresolved = conflictSteps.filter((s) => !resolved.has(s))
    if (unresolved.length) {
      throw new ApiError(
        409,
        'CONFLICT_UNRESOLVED',
        `第 ${unresolved.join('、')} 步的双通道冲突尚未裁定`,
        '每个冲突项必须选择其中一个候选或自行改写后才能确认',
      )
    }

    // T1：确认时定稿知识标签（未传则取识别期后台结果；统一过受控词表，最多 5 个）
    const taggingSnap = getTagging(rec.task_id)
    const rawKp =
      Array.isArray(body.knowledge_points) && body.knowledge_points.length
        ? body.knowledge_points
        : taggingSnap && taggingSnap.state === 'ready'
          ? taggingSnap.knowledge_points
          : []
    const confirmedKp = normalizeKnowledgeTags(rawKp).canonical.slice(0, 5)

    // 版本按 (task_id, sub_id) 分组：多题各子题互不覆盖，不能按整个 task_id 算 version
    const prev = repo
      .listConfirmationsByTask(rec.task_id)
      .filter((c) => (c.sub_id ?? null) === subIdRaw)
    // 复做：只接受属于本人、且确实存在的原批改
    let redoOf: string | null = null
    if (body.redo_of) {
      const target = repo.getGrading(String(body.redo_of))
      if (target && target.owner_id === user.user_id) redoOf = target.task_id
    }
    const solution: ConfirmedSolution = {
      confirm_id: newId('cfm'),
      task_id: rec.task_id,
      confirmed_at: nowIso(),
      version: prev.length + 1,
      steps: cleanSteps,
      student_note: String(body.student_note ?? '').slice(0, 1000),
      edits: Array.isArray(body.edits) ? body.edits.slice(0, 200) : [],
      excluded_marks: sub?.removed_marks ?? rec.channel_vision.removed_marks,
      confirmed_by: user.user_id,
      stem: typeof body.stem === 'string' && body.stem.trim() ? body.stem.trim().slice(0, 2000) : null,
      redo_of: redoOf,
      source: body.source === 'copy' ? 'copy' : 'ocr',
      sub_id: subIdRaw,
      knowledge_points: confirmedKp,
    }
    repo.insertConfirmation(solution)
    return solution
  })

  app.get('/api/solutions/:confirm_id', async (req) => {
    const user = requireOwner(req)
    const { confirm_id } = req.params as { confirm_id: string }
    const sol = repo.getConfirmation(confirm_id)
    if (!sol || sol.confirmed_by !== user.user_id) throw err.notFound('确认结果')
    return sol
  })

  /* ------------------------------ 题目定位 ------------------------------ */

  async function ensureLocate(sol: ConfirmedSolution, userId: string): Promise<LocateResult> {
    const cached = repo.getLocate(sol.confirm_id)
    // 旧缓存同样过一遍适配器（数据兼容：旧库无 total_steps/stage 也能正常展示）
    if (cached) return withNormalizedSolution(cached)
    const rec = repo.getRecognition(sol.task_id)
    if (!rec || rec.owner_id !== userId) throw err.notFound('识别结果')
    const img = repo.getImage(rec.image_id)
    const trace: CallTrace[] = []
    // 需求①：识别期已把官方解答与模型解答并行取过，这里最多等一小会儿就复用，
    // 超时则按「官方未命中」继续走题库/模型兜底，不让学生为一个慢站点卡住。
    await awaitPrefetch(sol.task_id, env.official.prefetchWaitMs)
    // B2：题干优先级：确认页人工修正 > 子题题干 > 识别原文
    const sub = sol.sub_id ? (rec.questions ?? []).find((q) => q.sub_id === sol.sub_id) : null
    const stemOverride = sol.stem ?? (sub?.stem_text ? sub.stem_text : null)
    const result = await locateQuestion(rec, img?.sample_id ?? null, trace, stemOverride, {
      taskId: sol.task_id,
      fallbackKnowledgePoints: sol.knowledge_points ?? [],
    })
    // T1：标签兜底与规范化：官方题源/模型路径可能为空 → 用确认时定稿的标签；统一映射到受控词表
    const rawTags = result.knowledge_points?.length ? result.knowledge_points : sol.knowledge_points ?? []
    const canonicalTags = normalizeKnowledgeTags(rawTags).canonical
    const resultWithTags: LocateResult = canonicalTags.length ? { ...result, knowledge_points: canonicalTags } : result
    // 题库 / 官方 / 模型三种来源的节点统一编号、修复依赖、对齐 total_steps
    const normalized = withNormalizedSolution(resultWithTags)
    repo.insertLocate({ confirm_id: sol.confirm_id, owner_id: userId, result: normalized, created_at: nowIso() })
    return normalized
  }

  /** 识别期预取状态：官方解答查到没、模型解答好没好，前端据此显示但不阻塞 */
  app.get('/api/answers/:task_id/prefetch', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const task = repo.getTask(task_id)
    if (!task || task.owner_id !== user.user_id) throw err.notFound('任务')
    return { task_id, prefetch: getPrefetch(task_id) }
  })

  app.post('/api/locate', async (req) => {
    const user = requireOwner(req)
    const { confirm_id } = (req.body ?? {}) as { confirm_id?: string }
    const sol = repo.getConfirmation(String(confirm_id ?? ''))
    if (!sol || sol.confirmed_by !== user.user_id) throw err.notFound('确认结果')
    const result = await ensureLocate(sol, user.user_id)
    // 不在定位阶段返回完整推导正文，避免前端提前拿到「收起」的内容
    return { ...result, meta: { ...result.meta, derivation: [] } }
  })

  /* ------------------------------ 首次批改 ------------------------------ */

  app.post('/api/grade', async (req) => {
    const user = requireOwner(req)
    modelQuota.hit(user.account_id)
    const { confirm_id } = (req.body ?? {}) as { confirm_id?: string }
    const sol = repo.getConfirmation(String(confirm_id ?? ''))
    if (!sol || sol.confirmed_by !== user.user_id) throw err.confirmRequired()

    // 版本校验：批改只认「同一子题」最新一次确认，旧版本失效（多题按 sub_id 分组）
    const versions = repo
      .listConfirmationsByTask(sol.task_id)
      .filter((c) => (c.sub_id ?? null) === (sol.sub_id ?? null))
    const latest = Math.max(...versions.map((v) => v.version))
    if (sol.version !== latest) {
      throw new ApiError(409, 'STALE_CONFIRM', '该确认版本已被新的确认覆盖，请使用最新版本批改')
    }

    // 同一确认幂等：已批改过直接复用 task_id，不重复建单/建复习计划
    const prev = repo.findGradingByConfirm(sol.confirm_id, user.user_id)
    if (prev) return { task_id: prev.task_id }

    const located = await ensureLocate(sol, user.user_id)
    const standard = located.standard_solution
    if (!standard) throw new ApiError(502, 'NO_STANDARD_SOLUTION', '题库与模型均未给出可用解答')

    const trace: CallTrace[] = []
    const task = startTask('grade', user.user_id, async (ctx) => {
      const rec = repo.getRecognition(sol.task_id)
      const sub = sol.sub_id ? (rec?.questions ?? []).find((q) => q.sub_id === sol.sub_id) : null
      ctx.setStage('读取确认结果', 25)
      const result: GradeResult = await gradeConfirmed({
        confirmed: sol,
        grade_task_id: ctx.task_id,
        nodes: standard.nodes,
        answer: standard.answer,
        method: standard.method,
        question_id: located.question_id,
        source_type:
          located.source.type === 'bank'
            ? 'bank'
            : located.source.type === 'official_web'
              ? 'official_web'
              : 'model_solution',
        notice: located.meta.notice,
        trace,
        oracle: rec?.meta.oracle ?? null,
        origSteps: (sub ? sub.steps : rec?.channel_vision.steps ?? []).map((s) => ({ idx: s.idx, text: s.text, latex: s.latex })),
      })
      ctx.setStage('生成批改报告', 80)
      // T1：知识标签随批改记录落库——以「确认时定稿的标签」为准（学生可改），为空才回退 locate 结果
      const gradeKp = Array.from(
        new Set((sol.knowledge_points?.length ? sol.knowledge_points : located.knowledge_points ?? []).filter(Boolean)),
      )
      if (gradeKp.length) result.knowledge_points = gradeKp
      if (located.meta.warnings?.length) {
        result.meta.warnings = Array.from(new Set([...(result.meta.warnings ?? []), ...located.meta.warnings]))
      }
      repo.insertGrading(
        {
          task_id: ctx.task_id,
          confirm_id: sol.confirm_id,
          owner_id: user.user_id,
          result,
          derivation: located.meta.derivation ?? [],
          created_at: nowIso(),
          source: 'ocr',
          copied_from: null,
          sub_id: sol.sub_id ?? null,
          question_type: sub?.question_type ?? null,
          knowledge_points: gradeKp,
        },
        (located.stem ?? '').slice(0, 90),
      )
      // V4：批改落库即进入艾宾浩斯队列（次日首次复习）
      repo.ensureSchedule(ctx.task_id, user.user_id, located.question_id)

      // C1：追问在"首次录入"这一步生成并写入台账；失败降级模板，不阻断批改
      ctx.setStage('生成费曼追问', 88)
      try {
        await ensureProbes(
          {
            ownerId: user.user_id,
            gradeTaskId: ctx.task_id,
            recognitionTaskId: sol.task_id,
            questionId: located.question_id,
            stem: located.stem ?? '',
            grading: result,
            nodes: standard.nodes,
          },
          trace,
        )
      } catch (e) {
        logger.warn({ err: e, task: ctx.task_id }, '费曼追问生成失败，已跳过（不影响批改）')
      }

      // E1：未命中原题的题目在批改完成后写入公共题池（去标识化，全站可复用）
      if (!located.hit && located.stem && located.standard_solution) {
        try {
          const stemText = located.stem
          const hash = stemHashOf(stemText)
          if (!repo.findUserQuestionByStemHash(hash)) {
            repo.insertUserQuestion({
              uq_id: newId('uq'),
              // 公共题池全站共享、不按档案隔离：owner_id 记录账号（非档案 owner）
              owner_id: user.account_id,
              question_id: null,
              stem: stemText,
              stem_plain: stemText.replace(/\$/g, ''),
              stem_hash: hash,
              knowledge_points: located.knowledge_points ?? [],
              standard_solution: {
                method: located.standard_solution.method,
                nodes: located.standard_solution.nodes,
                answer: located.standard_solution.answer,
              },
              full_derivation: located.meta.derivation ?? [],
              source: {
                type: 'user_submitted',
                url: located.source.url,
                license_note: '用户提交并经模型解答，已去标识化入库，仅供参考',
              },
              hit_count: 0,
              created_at: nowIso(),
            })
            // 后台补嵌入新题到向量索引（不阻塞批改；失败不影响主流程）
            notifyUserPoolChanged()
          }
        } catch (e) {
          logger.warn({ err: e, task: ctx.task_id }, '题目写入题库失败，已跳过')
        }
      }

      // 判题快照 + 复习计划 + 追问 + 题库写入必须同批落盘：任务显示成功时，数据一定已在磁盘上
      await repo.settle()
    })

    return { task_id: task.task_id }
  })

  app.get('/api/gradings/:task_id', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const g = repo.getGrading(task_id)
    if (!g || g.owner_id !== user.user_id) throw err.notFound('批改结果')
    const note = repo.getNote(task_id)
    return { ...g.result, wrong_steps: g.wrong_steps ?? [], student_free_note: note?.note ?? '' }
  })

  /**
   * 错误步骤标记（仅改展示状态，不参与判分）：
   * body { wrong_steps: number[] }，序号为 AI 步骤 1…N（node_id 数字号）；
   * 校验 owner 一致、序号 ∈ [1, total_steps]，去重排序后写入 GradingRec.wrong_steps 并落盘。
   */
  app.patch('/api/gradings/:task_id/wrong-steps', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const g = repo.getGrading(task_id)
    if (!g || g.owner_id !== user.user_id) throw err.notFound('批改结果')
    const body = (req.body ?? {}) as { wrong_steps?: unknown }
    const totalSteps = g.result.total_steps ?? g.result.skeleton?.length ?? 0
    const checked = normalizeWrongSteps(body.wrong_steps, totalSteps)
    if (!checked.ok) throw new ApiError(400, checked.code, checked.message)
    repo.setWrongSteps(task_id, user.user_id, checked.wrong_steps)
    await repo.settle()
    return { ok: true, task_id, wrong_steps: checked.wrong_steps, total_steps: totalSteps }
  })

  /** 完整推导默认收起：只有显式调用本接口才下发正文 */
  app.get('/api/gradings/:task_id/derivation', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const g = repo.getGrading(task_id)
    if (!g || g.owner_id !== user.user_id) throw err.notFound('批改结果')
    return {
      task_id,
      unlocked_at: nowIso(),
      derivation: g.derivation,
      note: '完整推导仅本次展示，不改变首错步与主错因标签',
    }
  })

  /** 自由补充：仅本人可见、不入统计 */
  app.patch('/api/gradings/:task_id/note', async (req) => {
    const user = requireOwner(req)
    const { task_id } = req.params as { task_id: string }
    const g = repo.getGrading(task_id)
    if (!g || g.owner_id !== user.user_id) throw err.notFound('批改结果')
    const { note } = (req.body ?? {}) as { note?: string }
    const text = String(note ?? '').slice(0, 500)
    // 先追加小日志再返回：接口返回即耐久，整库快照后台合并（BUG-06）
    repo.upsertNote(task_id, user.user_id, text)
    return { ok: true, note: text, persisted: true, visibility: 'self_only', counted_in_stats: false }
  })

  /* --------------------- 选择题/填空题：直接答案 + 解析 --------------------- */

  app.post('/api/direct-answers', async (req) => {
    const user = requireOwner(req)
    const body = (req.body ?? {}) as { task_id?: string; sub_id?: string; force?: boolean }
    const taskId = String(body.task_id ?? '').trim()
    const subId = String(body.sub_id ?? '').trim()
    if (!taskId || !subId) throw err.badRequest('缺少 task_id 或 sub_id', 'MISSING_PARAM')
    const rec = repo.getRecognition(taskId)
    if (!rec || rec.owner_id !== user.user_id) throw err.notFound('识别结果')
    const trace: CallTrace[] = []
    return resolveDirectAnswer({
      taskId,
      subId,
      ownerId: user.user_id,
      trace,
      force: body.force === true,
    })
  })

  app.get('/api/labels', async () => ({ labels: ERROR_LABELS as ErrorLabel[] }))
}

import { useCallback, useRef, useState } from 'react'
import { api, ApiError, pollTask } from '../lib/api'
import { MAX_UPLOAD_BYTES, prepareRawImage, type PreparedImage } from '../lib/image'
import type {
  BBox,
  ConfirmedSolution,
  DiffItem,
  DirectAnswerResult,
  EditLog,
  ErrorLabel,
  GradeResult,
  LocateResult,
  Meta,
  RecognizeResult,
  RemovedMark,
  PrefetchSnapshot,
  KnowledgeTagResult,
  SubQuestion,
  TaskState,
} from '../lib/types'

export interface EditableStep {
  key: string
  idx: number
  text: string
  latex: string | null
  included: boolean
  bbox: BBox | null
  conf: number
  status: 'verified' | 'conflict' | 'unreadable'
  conflict: DiffItem | null
  resolvedChoice: 'ocr' | 'vision' | 'manual' | null
  /** 这一步由哪几行识别切片合并而来（逻辑分步留痕） */
  lines?: number[]
  /** 学生原稿里的分步标记（①②、综上…） */
  marker?: string | null
  /** UI 态：详情层是否展开（仅前端内存，不落库、提交前不重置） */
  expanded: boolean
}

export type Phase = 'boot' | 'upload' | 'recognizing' | 'multi' | 'confirming' | 'locating' | 'grading' | 'graded' | 'reviewed'

export interface DirectAnswerEntry {
  loading?: boolean
  data?: DirectAnswerResult
  error?: string
}

export function isDirectType(t: string | null | undefined): boolean {
  return t === 'single_choice' || t === 'multi_choice' || t === 'fill_blank' || t === 'true_false'
}

/**
 * 是否「直接出答案与解析」（V0.9.4）：题面是选择/填空/判断，且没有手写步骤。
 * 带手写步骤的填空题/选择题要走确认 → 逐步判分 → 错因诊断。
 */
export function isDirectQuestion(q: { question_type?: string | null; steps?: unknown[] | null }): boolean {
  return isDirectType(q.question_type) && !(Array.isArray(q.steps) && q.steps.length > 0)
}

/** 把某个子题（或旧单题）的识别结果映射为确认页可编辑步骤 */
function buildEditableSteps(rec: RecognizeResult, q: SubQuestion): EditableStep[] {
  const stepsSrc = q.steps ?? []
  const diffSrc = q.diff ?? rec.diff ?? []
  const logical = q.logical_steps ?? []
  return logical.length
    ? logical.map((l) => {
        const parts = l.lines.map((i) => stepsSrc.find((s) => s.idx === i)).filter(Boolean)
        const conflicts = l.lines
          .map((i) => diffSrc.find((d) => d.step === i && d.status === 'conflict'))
          .filter(Boolean) as DiffItem[]
        const status: EditableStep['status'] = conflicts.length
          ? 'conflict'
          : parts.some((p) => p!.status === 'unreadable')
            ? 'unreadable'
            : 'verified'
        return {
          key: nextKey(),
          idx: l.idx,
          text: l.text,
          latex: l.latex,
          included: true,
          bbox: l.bbox,
          conf: l.conf,
          status,
          conflict: conflicts[0] ?? null,
          resolvedChoice: null,
          lines: l.lines,
          marker: l.marker,
          expanded: false,
        }
      })
    : stepsSrc.map((st) => ({
        key: nextKey(),
        idx: st.idx,
        text: st.text,
        latex: st.latex,
        included: true,
        bbox: st.bbox,
        conf: st.conf,
        status: st.status,
        conflict: diffSrc.find((d) => d.step === st.idx && d.status === 'conflict') ?? null,
        resolvedChoice: null,
        lines: [st.idx],
        marker: null,
        expanded: false,
      }))
}

export interface FlowError {
  title: string
  detail?: string
  hint?: string
}

interface UploadMeta {
  image_id: string
  image_uri: string
  width: number
  height: number
  bytes: number
  sha256: string
  phash: string | null
  mime: string
  dedup_hit: boolean
  duplicate_of: string | null
  sample_id: string | null
  sample_bound?: boolean
  /** 短时签名地址，<img> 用它拉原图（不用 access token） */
  image_src?: string
}

const EMPTY: FlowState = {
  phase: 'boot',
  meta: null,
  sessionError: null,
  prepared: null,
  sampleId: null,
  isExam: false,
  uploadPct: 0,
  uploading: false,
  uploadMeta: null,
  recognition: null,
  steps: [],
  removedMarks: [],
  task: null,
  confirm: null,
  locate: null,
  grade: null,
  error: null,
  edits: [],
  stageText: '',
  redoOf: null,
  reviewResult: null,
  stemDraft: '',
  prefetch: null,
  knowledgeTags: null,
  subQuestions: [],
  activeSubId: null,
  directAnswers: {},
  doneSubIds: [],
    wrongSteps: [],
    redoBaseline: null,
  toast: null,
}

export interface FlowState {
  phase: Phase
  meta: Meta | null
  sessionError: string | null
  prepared: PreparedImage | null
  sampleId: string | null
  isExam: boolean
  uploadPct: number
  uploading: boolean
  uploadMeta: UploadMeta | null
  recognition: RecognizeResult | null
  steps: EditableStep[]
  removedMarks: RemovedMark[]
  task: TaskState | null
  confirm: ConfirmedSolution | null
  locate: LocateResult | null
  grade: GradeResult | null
  error: FlowError | null
  edits: EditLog[]
  stageText: string
  /** 复做模式：不为空时，确认后提交到 ⑤ 的分步判题，而不是再次首次批改 */
  redoOf: string | null
  reviewResult: any | null
  /** 确认页可编辑的题干：参与题库匹配（为空时服务端回退识别原文） */
  stemDraft: string
  /** 识别期预取（官方解答 / 模型解答）的实时状态 */
  prefetch: PrefetchSnapshot | null
  /** T1：识别期知识标签（后台打标，确认页可编辑） */
  knowledgeTags: KnowledgeTagResult | null
  /** 多题切分结果（单题也有一项） */
  subQuestions: SubQuestion[]
  /** 当前进入确认页的子题 id；null 表示非多题流程 */
  activeSubId: string | null
  /** 直接答案（选择题/填空题）按 sub_id 缓存 */
  directAnswers: Record<string, DirectAnswerEntry>
  /** 已批改完成的解答子题 id */
  doneSubIds: string[]
  /** 错误步骤标记（AI 步骤序号 1…N，node_id 数字号）；乐观更新，失败回滚 */
  wrongSteps: number[]
  /** 复做/复习进入时保留上一轮的 AI 步骤与错步标记，作为对照提示（只读红底） */
  redoBaseline: { skeleton: import('../lib/types').SkeletonStep[]; method: string; wrongSteps: number[] } | null
  /** 轻量提示（标记保存失败等），由 App 顶部/底部 toast 呈现 */
  toast: string | null
}

let seq = 0
const nextKey = () => `s${++seq}`

export function useFlow() {
  const [state, setState] = useState<FlowState>(EMPTY)
  const preparedRef = useRef<PreparedImage | null>(null)
  /** 流水线代次守卫：重置/复做/切题时递增，让在途上传与轮询回调静默失效 */
  const runSeqRef = useRef(0)
  const stepsRef = useRef<EditableStep[]>([])
  stepsRef.current = state.steps

  /** 审计日志里记录的是「识别时的步骤序号」，与界面位置解耦，重排后仍可追溯 */
  const idxOf = (key: string) => stepsRef.current.find((s) => s.key === key)?.idx ?? 0

  const patch = useCallback((p: Partial<FlowState>) => {
    setState((s) => ({ ...s, ...p }))
  }, [])

  const pushEdit = useCallback((e: Omit<EditLog, 'at'>) => {
    setState((s) => ({ ...s, edits: [...s.edits, { ...e, at: new Date().toISOString() }] }))
  }, [])

  const bootstrap = useCallback(async () => {
    try {
      const meta = await api.meta()
      setState((s) => ({ ...s, meta, phase: s.phase === 'boot' ? 'upload' : s.phase }))
    } catch (e) {
      const msg = e instanceof Error ? e.message : '无法连接服务端'
      setState((s) => ({ ...s, sessionError: msg, phase: 'upload' }))
    }
  }, [])

  const clearError = useCallback(() => patch({ error: null }), [patch])

  /* ------------------------------ 选图 / 上传 ------------------------------ */

  const rejectTooLarge = useCallback(
    (file: File): boolean => {
      if (file.size <= MAX_UPLOAD_BYTES) return false
      patch({
        error: {
          title: '原图超过 12MB',
          detail: '请换一张不超过 12MB 的原图后再上传',
          hint: '可重新拍摄或从相册选择其它原图；上传过程不裁剪、不压缩',
        },
      })
      return true
    },
    [patch],
  )

  /** 失败回到首页恢复卡：prepared 保留可重试，uploadMeta 有值则不重复上传 */
  const failToRecovery = useCallback(
    (title: string, e: unknown, fallbackHint?: string) => {
      const err = e as ApiError
      const message = err?.message || (e instanceof Error ? e.message : '未知错误')
      patch({
        phase: 'upload',
        uploading: false,
        error: { title, detail: message, hint: err?.hint ?? fallbackHint },
      })
    },
    [patch],
  )

  /** T1：识别完成后轮询后台知识标签（2s 间隔，最多 6 次，直到非 running） */
  const pollKnowledgeTags = useCallback(
    async (taskId: string, seq?: number) => {
      const alive = () => seq === undefined || runSeqRef.current === seq
      for (let i = 0; i < 6; i++) {
        try {
          const r = await api.knowledgeTags(taskId)
          if (!alive()) return
          patch({
            knowledgeTags: {
              state: r.state,
              knowledge_points: r.knowledge_points ?? [],
              tag_ids: r.tag_ids ?? [],
              source: r.source ?? 'none',
              confidence: r.confidence ?? 0,
              notice: r.notice ?? null,
            },
          })
          if (r.state !== 'running') return
        } catch {
          return
        }
        await new Promise((res) => setTimeout(res, 2000))
        if (!alive()) return
      }
    },
    [patch],
  )

  /** 识别任务：识别等待页统一展示上传/识别阶段；失败保留 prepared/uploadMeta 供恢复卡重试 */
  const runRecognize = useCallback(
    async (meta: UploadMeta, isExam: boolean, seq: number) => {
      const alive = () => runSeqRef.current === seq
      patch({ phase: 'recognizing', uploading: false, task: null, error: null, stageText: '正在识别题干与公式' })
      try {
        const { task_id } = await api.recognize(meta.image_id, isExam)
        if (!alive()) return
        const done = await pollTask(task_id, (t) => {
          if (alive()) setState((s) => ({ ...s, task: t, stageText: t.stage }))
        })
        if (!alive()) return
        if (done.status === 'failed') {
          patch({
            phase: 'upload',
            task: done,
            error: {
              title: '识别失败',
              detail: done.error?.message ?? '未知错误',
              hint: done.error?.hint ?? '照片已保留，可点「重新识别」再试一次',
            },
          })
          return
        }
        const rec = await api.recognition(task_id)
        if (!alive()) return
        // 多题切分：以服务端 questions[] 为准；旧记录/旧 mock 无 questions 时包装为单题
        const ocrStem = rec.channel_ocr.stem.map((b) => b.text).join('')
        const qs: SubQuestion[] = rec.questions?.length
          ? rec.questions
          : [
              {
                sub_id: 'q1',
                idx: 1,
                bbox: null,
                stem_text: ocrStem,
                question_type: 'unknown',
                steps: rec.channel_vision.steps,
                removed_marks: rec.channel_vision.removed_marks,
                logical_steps: rec.channel_vision.logical_steps ?? [],
                diff: rec.diff,
              },
            ]
        const first = qs[0]
        const firstStem = ocrStem || first.stem_text || ''
        if (qs.length > 1 || isDirectQuestion(first)) {
          // 多题，或单题「无手写步骤的选择题/填空题」：进入多题结果页（直接出答案+解析 / 逐题确认）
          patch({
            phase: 'multi',
            recognition: rec,
            subQuestions: qs,
            activeSubId: null,
            directAnswers: {},
            doneSubIds: [],
            steps: [],
            removedMarks: [],
            task: done,
            stemDraft: firstStem,
            prefetch: rec.meta.prefetch ?? null,
            knowledgeTags: rec.meta.knowledge_tags ?? null,
            error: null,
          })
          void pollKnowledgeTags(rec.task_id, seq)
          return
        }
        // 单题解答题：原确认页流程不变
        patch({
          phase: 'confirming',
          recognition: rec,
          subQuestions: qs,
          activeSubId: null,
          steps: buildEditableSteps(rec, first),
          removedMarks: first.removed_marks ?? rec.channel_vision.removed_marks,
          task: done,
          stemDraft: firstStem,
          prefetch: rec.meta.prefetch ?? null,
          knowledgeTags: rec.meta.knowledge_tags ?? null,
        })
        void pollKnowledgeTags(rec.task_id, seq)
      } catch (e) {
        if (!alive()) return
        const err = e as ApiError
        patch({
          phase: 'upload',
          error: {
            title: '识别任务失败',
            detail: err?.message ?? '未知错误',
            hint: err?.hint ?? '照片已保留，可点「重新识别」再试一次',
          },
        })
      }
    },
    [patch, pollKnowledgeTags],
  )

  /**
   * 统一流水线（选图即上传原图并识别）：
   * 点样本 / 选图 → 进度页连续完成 上传原图→识别→进入确认页，不做任何裁剪或压缩。
   */
  const runPipeline = useCallback(
    async (prepared: PreparedImage, opts: { sampleId: string | null; isExam: boolean }) => {
      const seq = ++runSeqRef.current
      const alive = () => runSeqRef.current === seq
      if (preparedRef.current && preparedRef.current.url && preparedRef.current.url !== prepared.url) {
        URL.revokeObjectURL(preparedRef.current.url)
      }
      preparedRef.current = prepared
      const { sampleId, isExam } = opts
      patch({
        phase: 'recognizing',
        prepared,
        sampleId,
        isExam,
        uploading: true,
        uploadPct: 0,
        uploadMeta: null,
        task: null,
        error: null,
        stageText: '正在上传原图',
      })
      try {
        const meta = (await api.upload(
          prepared.blob,
          prepared.name,
          { sampleId, phash: prepared.phash, isExam },
          (pct) => {
            if (alive()) patch({ uploadPct: pct })
          },
        )) as UploadMeta
        if (!alive()) return
        try {
          const signed = await api.signImage(meta.image_id)
          meta.image_src = signed.url
        } catch {
          meta.image_src = ''
        }
        if (!alive()) return
        patch({ uploadMeta: meta, uploading: false, uploadPct: 100, sampleId, isExam, stageText: '照片已上传，正在等待服务端识别' })
        await runRecognize(meta, isExam, seq)
      } catch (e) {
        if (!alive()) return
        failToRecovery('图片上传失败', e, '照片已保留，点「重新上传并识别」即可重试，无需重拍')
      }
    },
    [failToRecovery, patch, runRecognize],
  )

  /** 恢复卡一键重试：已上传则只「重新识别」，否则「重新上传并识别」 */
  const retryPipeline = useCallback(async () => {
    if (!state.prepared) return
    if (state.uploadMeta) {
      const seq = ++runSeqRef.current
      await runRecognize(state.uploadMeta, state.isExam, seq)
      return
    }
    await runPipeline(state.prepared, {
      sampleId: state.sampleId,
      isExam: state.isExam,
    })
  }, [runPipeline, runRecognize, state.isExam, state.prepared, state.sampleId, state.uploadMeta])

  /** 选图即上传原图并识别：不裁剪、不旋转、不压缩，保留完整题面 */
  const pickFile = useCallback(
    async (file: File, isExam: boolean) => {
      patch({ error: null })
      // 原图就超过 12MB 时直接提示，不发起请求（BUG-07）
      if (rejectTooLarge(file)) return
      try {
        const prepared = await prepareRawImage(file)
        await runPipeline(prepared, { sampleId: null, isExam })
      } catch (e) {
        patch({
          phase: 'upload',
          uploading: false,
          error: {
            title: '照片读取失败',
            detail: e instanceof Error ? e.message : '无法读取该图片',
            hint: '请换一张 JPG / PNG / WebP 原图后重试',
          },
        })
      }
    },
    [patch, rejectTooLarge, runPipeline],
  )

  const pickSample = useCallback(
    async (sampleId: string, imageUrlPath: string, isExam: boolean) => {
      patch({ error: null, uploading: true, uploadPct: 0 })
      try {
        // 样本图已是服务端裁好的原图：直接原样上传，不做客户端重编码，
        // 否则字节变了会被服务端的样本哈希校验拒绝绑定（BUG-19）
        const res = await fetch(imageUrlPath)
        if (!res.ok) throw new Error('样本图片加载失败')
        const blob = await res.blob()
        const prepared: PreparedImage = {
          blob,
          name: `${sampleId}.png`,
          url: URL.createObjectURL(blob),
          // 仅用于去重提示，不参与服务端样本绑定（绑定向来以 sha256 为准）
          phash: Array.from(sampleId)
            .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
            .join('')
            .slice(0, 16)
            .padEnd(16, '0'),
        }
        await runPipeline(prepared, { sampleId, isExam })
      } catch (e) {
        patch({
          phase: 'upload',
          uploading: false,
          error: {
            title: '演示样本加载失败',
            detail: e instanceof Error ? e.message : '未知错误',
            hint: '请确认服务端已启动并生成样本图（npm run samples）',
          },
        })
      }
    },
    [patch, runPipeline],
  )

  const setExamFlag = useCallback((v: boolean) => patch({ isExam: v }), [patch])

  /* ------------------------------ 步骤编辑 ------------------------------ */

  const setSteps = useCallback((fn: (prev: EditableStep[]) => EditableStep[]) => {
    setState((s) => ({ ...s, steps: fn(s.steps) }))
  }, [])

  const updateText = useCallback(
    (key: string, text: string) => {
      setSteps((prev) => prev.map((s) => (s.key === key ? { ...s, text } : s)))
      pushEdit({ action: 'edit_text', target: idxOf(key), detail: text.slice(0, 40) })
    },
    [pushEdit, setSteps],
  )

  const updateLatex = useCallback(
    (key: string, latex: string) => {
      setSteps((prev) =>
        prev.map((s) =>
          s.key === key
            ? {
                ...s,
                latex: latex.trim() ? latex : null,
                resolvedChoice: s.conflict && latex.trim() ? 'manual' : s.resolvedChoice,
              }
            : s,
        ),
      )
      pushEdit({ action: 'edit_latex', target: idxOf(key), detail: latex.slice(0, 40) })
    },
    [pushEdit, setSteps],
  )

  const moveStep = useCallback(
    (key: string, dir: -1 | 1) => {
      setState((s) => {
        const i = s.steps.findIndex((x) => x.key === key)
        const j = i + dir
        if (i < 0 || j < 0 || j >= s.steps.length) return s
        const next = [...s.steps]
        ;[next[i], next[j]] = [next[j], next[i]]
        return { ...s, steps: next }
      })
      pushEdit({ action: 'reorder', target: idxOf(key), detail: dir === -1 ? '上移' : '下移' })
    },
    [pushEdit],
  )

  const splitStep = useCallback(
    (key: string, position: number) => {
      setState((s) => {
        const i = s.steps.findIndex((x) => x.key === key)
        if (i < 0) return s
        const cur = s.steps[i]
        const cut = Math.max(1, Math.min(position, cur.text.length - 1))
        if (cur.text.length < 2) return s
        const first: EditableStep = { ...cur, text: cur.text.slice(0, cut).trim(), key: cur.key }
        const second: EditableStep = {
          ...cur,
          key: nextKey(),
          text: cur.text.slice(cut).trim() || '（补写步骤）',
          latex: null,
          conf: cur.conf,
          conflict: null,
          resolvedChoice: null,
          // 手动拆分后不再声称与原切片一一对应，留空以免误追溯
          lines: [],
          marker: null,
        }
        const next = [...s.steps]
        next.splice(i, 1, first, second)
        return { ...s, steps: next }
      })
      pushEdit({ action: 'split', target: idxOf(key), detail: `在第 ${position} 字处拆分` })
    },
    [pushEdit],
  )

  const mergeStep = useCallback(
    (key: string) => {
      setState((s) => {
        const i = s.steps.findIndex((x) => x.key === key)
        if (i < 0 || i >= s.steps.length - 1) return s
        const a = s.steps[i]
        const b = s.steps[i + 1]
        const merged: EditableStep = {
          ...a,
          text: `${a.text}；${b.text}`,
          latex: a.latex ?? b.latex,
          conflict: a.conflict ?? b.conflict,
          conf: Math.min(a.conf, b.conf),
          lines: [...(a.lines ?? []), ...(b.lines ?? [])],
          marker: a.marker ?? b.marker ?? null,
        }
        const next = [...s.steps]
        next.splice(i, 2, merged)
        return { ...s, steps: next }
      })
      pushEdit({ action: 'merge', target: idxOf(key), detail: '与下一步合并' })
    },
    [pushEdit],
  )

  const toggleInclude = useCallback(
    (key: string) => {
      let nowIncluded = true
      setState((s) => ({
        ...s,
        steps: s.steps.map((x) => {
          if (x.key !== key) return x
          nowIncluded = !x.included
          return { ...x, included: !x.included }
        }),
      }))
      pushEdit({
        action: nowIncluded ? 'restore' : 'strike',
        target: idxOf(key),
        detail: nowIncluded ? '恢复该步骤' : '标记为划掉（不计入解答）',
      })
    },
    [pushEdit],
  )

  const resolveConflict = useCallback(
    (key: string, choice: 'ocr' | 'vision') => {
      setSteps((prev) =>
        prev.map((s) => {
          if (s.key !== key || !s.conflict) return s
          const value = choice === 'ocr' ? s.conflict.ocr : s.conflict.vision
          return {
            ...s,
            latex: value ?? s.latex,
            resolvedChoice: choice,
          }
        }),
      )
      pushEdit({
        action: 'resolve_conflict',
        target: idxOf(key),
        detail: choice === 'ocr' ? '采纳印刷/公式通道读数' : '采纳手写通道读数',
      })
    },
    [pushEdit, setSteps],
  )

  const addStep = useCallback(() => {
    setSteps((prev) => [
      ...prev,
      {
        key: nextKey(),
        idx: prev.length + 1,
        text: '',
        latex: null,
        included: true,
        bbox: null,
        conf: 1,
        status: 'verified',
        conflict: null,
        resolvedChoice: null,
        expanded: true,
      },
    ])
    pushEdit({ action: 'edit_text', target: 0, detail: '手动补充步骤' })
  }, [pushEdit, setSteps])

  const removeStep = useCallback(
    (key: string) => {
      setSteps((prev) => prev.filter((s) => s.key !== key))
      pushEdit({ action: 'strike', target: idxOf(key), detail: '删除空步骤' })
    },
    [pushEdit, setSteps],
  )

  /** 逐条独立展开/收起「详情」层（仅 UI 态，提交前不重置） */
  const toggleStepExpand = useCallback(
    (idx: number | string) => {
      setSteps((prev) =>
        prev.map((s) =>
          (typeof idx === 'string' ? s.key === idx : s.idx === idx) ? { ...s, expanded: !s.expanded } : s,
        ),
      )
    },
    [setSteps],
  )

  /** 统一更新入口：patch 仅允许 text / latex / included（UI 态与其它字段不可借此修改） */
  const updateStep = useCallback(
    (idx: number | string, patch: Partial<Pick<EditableStep, 'text' | 'latex' | 'included'>>) => {
      const list = stepsRef.current
      const step = typeof idx === 'string' ? list.find((s) => s.key === idx) : list.find((s) => s.idx === idx)
      if (!step) return
      if (typeof patch.text === 'string') updateText(step.key, patch.text)
      if ('latex' in patch) updateLatex(step.key, patch.latex ?? '')
      if (typeof patch.included === 'boolean' && patch.included !== step.included) toggleInclude(step.key)
    },
    [toggleInclude, updateLatex, updateText],
  )

  /* -------------------------------- 确认 -------------------------------- */

  const unresolvedConflicts = state.steps
    .filter((s) => s.included && s.conflict && !s.resolvedChoice)
    .map((s) => s.idx)

  const canConfirm = state.steps.some((s) => s.included) && unresolvedConflicts.length === 0

  /** 确认完成（或人工裁定原题）后统一进入批改；带世代守卫，切档案/重置后旧结果不再写入 state */
  const finishGrade = useCallback(
    async (confirm: ConfirmedSolution, seq: number) => {
      const alive = () => runSeqRef.current === seq
      patch({ phase: 'grading', stageText: '生成批改报告', error: null })
      try {
        const { task_id } = await api.grade(confirm.confirm_id)
        if (!alive()) return
        const done = await pollTask(task_id, (t) => {
          if (alive()) setState((s) => ({ ...s, task: t, stageText: t.stage }))
        })
        if (!alive()) return
        if (done.status === 'failed') {
          patch({
            phase: 'confirming',
            error: {
              title: '批改失败',
              detail: done.error?.message ?? '未知错误',
              hint: done.error?.hint,
            },
          })
          return
        }
        const grade = await api.grading(task_id)
        if (!alive()) return
        const doneSubIds = state.activeSubId
          ? Array.from(new Set([...state.doneSubIds, state.activeSubId]))
          : state.doneSubIds
        patch({
          phase: 'graded',
          grade,
          task: done,
          doneSubIds,
          // 新批改默认无错步标记；若接口带回旧标记则同步（兼容重复进入）
          wrongSteps: Array.isArray(grade.wrong_steps) ? grade.wrong_steps : [],
        })
      } catch (e) {
        if (!alive()) return
        const err = e as ApiError
        patch({
          phase: 'confirming',
          error: { title: '批改流程中断', detail: err.message, hint: err.hint },
        })
      }
    },
    [patch, state.activeSubId, state.doneSubIds],
  )

  const confirmSolution = useCallback(
    async (studentNote: string) => {
      if (!state.recognition) return
      const seq = runSeqRef.current
      const alive = () => runSeqRef.current === seq
      const payload = {
        task_id: state.recognition.task_id,
        steps: state.steps.map((s, i) => ({
          idx: i + 1,
          text: s.text,
          latex: s.latex,
          included: s.included,
          lines: s.lines,
          marker: s.marker ?? null,
        })),
        student_note: studentNote,
        edits: state.edits,
        resolved_conflicts: state.steps.filter((s) => s.conflict && s.resolvedChoice).map((s) => s.idx),
        // B2：把确认页修正后的题干一并提交，供题库"完全相同"匹配
        stem: state.stemDraft.trim() || undefined,
        // A1：复做确认需要标明归属，服务端据此放行同题判题
        redo_of: state.redoOf ?? undefined,
        // 多题子题 id（单题旧流程为 undefined）
        sub_id: state.activeSubId ?? undefined,
        // T1：确认时定稿的知识标签（最多 5 个，空则由服务端回退识别期结果）
        knowledge_points: (state.knowledgeTags?.knowledge_points ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 5),
      }
      patch({ phase: 'grading', stageText: '正在提交确认结果', error: null, grade: null, locate: null })
      try {
        const confirm = await api.confirm(payload)
        if (!alive()) return
        if (state.redoOf) {
          patch({ confirm, stageText: '按节点判题' })
          const reviewResult = await api.reviewSubmit(state.redoOf, confirm.confirm_id)
          if (!alive()) return
          patch({ phase: 'reviewed', reviewResult })
          return
        }
        patch({ confirm, stageText: '题库检索中' })
        const locate = await api.locate(confirm.confirm_id)
        if (!alive()) return
        // 双路检索未达成一致：暂停自动批改，进入「定位候选确认」，由学生确认原题或按模型解批改
        const dual = locate.meta?.dual_retrieval
        if (dual?.decision === 'needs_review' && (dual.candidates?.length ?? 0) > 0) {
          patch({ locate, phase: 'locating', stageText: '双路检索未达成一致，请确认原题' })
          return
        }
        patch({ locate })
        await finishGrade(confirm, seq)
      } catch (e) {
        if (!alive()) return
        const err = e as ApiError
        patch({
          phase: 'confirming',
          error: { title: '批改流程中断', detail: err.message, hint: err.hint },
        })
      }
    },
    [finishGrade, patch, state.activeSubId, state.edits, state.knowledgeTags, state.recognition, state.redoOf, state.steps, state.stemDraft],
  )

  /** 学生从双路候选中点选「就是这道题」→ 采用题库标准解 → 继续批改 */
  const chooseLocateCandidate = useCallback(
    async (source: string, questionId: string) => {
      const confirm = state.confirm
      if (!confirm) return
      const seq = runSeqRef.current
      const alive = () => runSeqRef.current === seq
      patch({ error: null, stageText: '正在确认原题' })
      try {
        const locate = await api.locateChoice(confirm.confirm_id, source, questionId)
        if (!alive()) return
        patch({ locate })
        await finishGrade(confirm, seq)
      } catch (e) {
        if (!alive()) return
        const err = e as ApiError
        patch({ error: { title: '确认原题失败', detail: err.message, hint: err.hint } })
      }
    },
    [finishGrade, patch, state.confirm],
  )

  /** 学生点「都不是，按模型解批改」→ 沿用本次模型解直接进入批改 */
  const skipLocateChoice = useCallback(async () => {
    const confirm = state.confirm
    if (!confirm) return
    const seq = runSeqRef.current
    await finishGrade(confirm, seq)
  }, [finishGrade, state.confirm])

  const setStem = useCallback((v: string) => patch({ stemDraft: v }), [patch])

  /** T1：确认页编辑知识标签（去重、去空、≤5、单个 ≤40 字）；source 标为 confirmed */
  const setKnowledgePoints = useCallback(
    (tags: string[]) => {
      const canonical = Array.from(
        new Set(tags.map((t) => String(t ?? '').trim()).filter(Boolean).map((t) => t.slice(0, 40))),
      ).slice(0, 5)
      patch({
        knowledgeTags: {
          state: 'ready',
          knowledge_points: canonical,
          tag_ids: [],
          source: 'confirmed',
          confidence: 1,
          notice: null,
        },
      })
    },
    [patch],
  )

  /* ---------------------- 多题：直接答案解析 / 子题切换 ---------------------- */

  const directInflight = useRef(new Set<string>())
  const directDone = useRef(new Set<string>())

  const requestDirectAnswer = useCallback(
    async (subId: string) => {
      const taskId = state.recognition?.task_id
      if (!taskId) return
      const key = `${taskId}:${subId}`
      if (directInflight.current.has(key) || directDone.current.has(key)) return
      directInflight.current.add(key)
      setState((s) => ({
        ...s,
        directAnswers: { ...s.directAnswers, [subId]: { loading: true } },
      }))
      try {
        const data = await api.directAnswer(taskId, subId)
        directDone.current.add(key)
        setState((s) => ({
          ...s,
          directAnswers: { ...s.directAnswers, [subId]: { data } },
        }))
      } catch (e) {
        const err = e as ApiError
        setState((s) => ({
          ...s,
          directAnswers: {
            ...s.directAnswers,
            [subId]: { error: err.message || '答案解析失败，请重试' },
          },
        }))
      } finally {
        directInflight.current.delete(key)
      }
    },
    [state.recognition?.task_id],
  )

  const enterSubQuestion = useCallback(
    (subId: string) => {
      const rec = state.recognition
      const q = state.subQuestions.find((x) => x.sub_id === subId)
      if (!rec || !q) return
      const ocrStem = rec.channel_ocr.stem.map((b) => b.text).join('')
      patch({
        activeSubId: subId,
        phase: 'confirming',
        steps: buildEditableSteps(rec, q),
        removedMarks: q.removed_marks ?? [],
        stemDraft: q.stem_text || ocrStem,
        edits: [],
        confirm: null,
        locate: null,
        grade: null,
        error: null,
        wrongSteps: [],
      })
    },
    [patch, state.recognition, state.subQuestions],
  )

  const backToMulti = useCallback(() => {
    patch({
      phase: 'multi',
      activeSubId: null,
      steps: [],
      removedMarks: [],
      edits: [],
      confirm: null,
      locate: null,
      grade: null,
      error: null,
      wrongSteps: [],
    })
  }, [patch])

  /** 刷新识别期预取状态（官方题源 / 模型解答）：只读快照，不触发新请求 */
  const refreshPrefetch = useCallback(async () => {
    const taskId = state.recognition?.task_id
    if (!taskId) return
    try {
      const res = await api.prefetch(taskId)
      if (res.prefetch) patch({ prefetch: res.prefetch })
    } catch {
      /* 预取状态读不到不影响主流程 */
    }
  }, [patch, state.recognition?.task_id])

  /* -------------------------------- 重置 -------------------------------- */

  const startRedo = useCallback((gradeTaskId: string) => {
    runSeqRef.current += 1
    if (preparedRef.current) URL.revokeObjectURL(preparedRef.current.url)
    preparedRef.current = null
    setState((s) => ({ ...EMPTY, meta: s.meta, phase: 'upload', redoOf: gradeTaskId }))
    // 复做/复习进入时：若上一轮存在 wrong_steps，保留 AI 步骤与红底标记作为对照提示
    void api
      .record(gradeTaskId)
      .then((rec: any) => {
        const ws: number[] = Array.isArray(rec?.wrong_steps)
          ? rec.wrong_steps.filter((n: unknown) => typeof n === 'number' && Number.isInteger(n))
          : []
        setState((s) =>
          s.redoOf === gradeTaskId
            ? {
                ...s,
                wrongSteps: ws,
                redoBaseline:
                  ws.length > 0
                    ? {
                        skeleton: Array.isArray(rec?.skeleton) ? rec.skeleton : [],
                        method: String(rec?.method ?? ''),
                        wrongSteps: ws,
                      }
                    : null,
              }
            : s,
        )
      })
      .catch(() => undefined)
  }, [])

  /** 刷新/直达链接时按 task_id 复原批改页（BUG-17） */
  const hydrateFromTask = useCallback(async (taskId: string) => {
    runSeqRef.current += 1
    patch({ phase: 'grading', stageText: '正在加载批改结果', error: null })
    try {
      const [rec, detail] = await Promise.all([api.record(taskId), api.ledgerDetail(taskId)])
      setState((s) => ({
        ...EMPTY,
        meta: s.meta,
        phase: 'graded',
        grade: rec,
        locate: detail?.locate
          ? ({
              hit: detail.locate.source?.type === 'bank' || detail.locate.source?.type === 'user_upload',
              question_id: rec.provenance?.question_id ?? null,
              stem: detail.locate.stem ?? null,
              knowledge_points: detail.locate.knowledge_points ?? [],
              standard_solution: null,
              source: detail.locate.source,
              meta: {
                notice: null,
                matched_by: detail.locate.meta?.matched_by ?? 'none',
                score: detail.locate.meta?.score ?? 1,
                derivation: [],
                dual_retrieval: detail.locate.meta?.dual_retrieval ?? {
                  enabled: false,
                  reason: '历史记录未保存双路明细',
                  candidates: [],
                },
              },
            } as unknown as LocateResult)
          : null,
        confirm: {
          confirm_id: (rec as any).confirm_id,
          version: 1,
          confirmed_at: (rec as any).created_at,
        } as unknown as ConfirmedSolution,
        stemDraft: detail?.locate?.stem ?? '',
        wrongSteps: Array.isArray((rec as any).wrong_steps) ? (rec as any).wrong_steps : [],
        redoBaseline: null,
        toast: null,
      }))
    } catch (e) {
      patch({
        phase: 'upload',
        error: { title: '无法打开该批改记录', detail: e instanceof Error ? e.message : '记录不存在或已删除' },
      })
    }
  }, [patch])

  const reset = useCallback(() => {
    runSeqRef.current += 1
    if (preparedRef.current) URL.revokeObjectURL(preparedRef.current.url)
    preparedRef.current = null
    setState((s) => ({ ...EMPTY, meta: s.meta, phase: 'upload', toast: null }))
  }, [])

  /** 错误步骤标记：乐观更新 + 调接口，失败回滚并 toast（只改展示状态，不参与判分） */
  const toggleWrongStep = useCallback(
    async (n: number) => {
      const gradeTaskId = state.grade?.task_id
      if (!gradeTaskId) return
      const prev = state.wrongSteps
      const next = prev.includes(n)
        ? prev.filter((x) => x !== n)
        : Array.from(new Set([...prev, n])).sort((a, b) => a - b)
      patch({ wrongSteps: next })
      try {
        const res = await api.setWrongSteps(gradeTaskId, next)
        if (Array.isArray(res?.wrong_steps)) {
          setState((s) => (s.grade?.task_id === gradeTaskId ? { ...s, wrongSteps: res.wrong_steps } : s))
        }
      } catch (e) {
        setState((s) =>
          s.grade?.task_id === gradeTaskId
            ? { ...s, wrongSteps: prev, toast: `标记保存失败：${e instanceof Error ? e.message : '请稍后重试'}` }
            : s,
        )
        setTimeout(() => {
          setState((s) => ({ ...s, toast: null }))
        }, 3200)
      }
    },
    [patch, state.grade?.task_id, state.wrongSteps],
  )

  const imageSrc = state.uploadMeta
    ? state.uploadMeta.image_src || ''
    : state.prepared?.url ?? ''

  return {
    state,
    imageSrc,
    unresolvedConflicts,
    canConfirm,
    bootstrap,
    pickFile,
    pickSample,
    setExamFlag,
    retryPipeline,
    updateText,
    updateLatex,
    moveStep,
    splitStep,
    mergeStep,
    toggleInclude,
    resolveConflict,
    addStep,
    removeStep,
    toggleStepExpand,
    updateStep,
    toggleWrongStep,
    confirmSolution,
    chooseLocateCandidate,
    skipLocateChoice,
    setStem,
    setKnowledgePoints,
    refreshPrefetch,
    requestDirectAnswer,
    enterSubQuestion,
    backToMulti,
    reset,
    clearError,
    startRedo,
    hydrateFromTask,
  }
}

export type FlowApi = ReturnType<typeof useFlow>
export type { ErrorLabel }

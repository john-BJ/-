import { useCallback, useRef, useState } from 'react'
import { api, ApiError, pollTask } from '../lib/api'
import { MAX_UPLOAD_BYTES } from '../lib/image'
import { prepareImage, type PreparedImage } from '../lib/image'
import type {
  BBox,
  ConfirmedSolution,
  DiffItem,
  EditLog,
  ErrorLabel,
  GradeResult,
  LocateResult,
  Meta,
  RecognizeResult,
  RemovedMark,
  PrefetchSnapshot,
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
}

export type Phase = 'boot' | 'upload' | 'recognizing' | 'confirming' | 'grading' | 'graded' | 'reviewed'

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
  pendingCrop: null,
  stemDraft: '',
  prefetch: null,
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
  /** 已选好但还没框选的原图；为空表示无待处理文件 */
  pendingCrop: { file: File; isExam: boolean } | null
  /** 复做模式：不为空时，确认后提交到 ⑤ 的分步判题，而不是再次首次批改 */
  redoOf: string | null
  reviewResult: any | null
  /** 确认页可编辑的题干：参与题库匹配（为空时服务端回退识别原文） */
  stemDraft: string
  /** 识别期预取（官方解答 / 模型解答）的实时状态 */
  prefetch: PrefetchSnapshot | null
}

let seq = 0
const nextKey = () => `s${++seq}`

export function useFlow() {
  const [state, setState] = useState<FlowState>(EMPTY)
  const preparedRef = useRef<PreparedImage | null>(null)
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

  const doUpload = useCallback(
    async (prepared: PreparedImage, sampleId: string | null, isExam: boolean, cropped = false) => {
      patch({ uploading: true, uploadPct: 0, error: null })
      try {
        const meta = (await api.upload(
          prepared.blob,
          prepared.name,
          { sampleId, phash: prepared.phash, isExam, cropped },
          (pct) => patch({ uploadPct: pct }),
        )) as UploadMeta
        try {
          const signed = await api.signImage(meta.image_id)
          meta.image_src = signed.url
        } catch {
          meta.image_src = ''
        }
        patch({
          pendingCrop: null,
          uploadMeta: meta,
          uploading: false,
          uploadPct: 100,
          sampleId,
          isExam,
          phase: 'upload',
        })
      } catch (e) {
        const err = e as ApiError
        patch({
          uploading: false,
          error: {
            title: '图片上传失败',
            detail: err.message,
            hint: err.code === 'FILE_TOO_LARGE' ? '请压缩后重试，或换一张照片' : undefined,
          },
        })
      }
    },
    [patch],
  )

  const pickFile = useCallback(
    async (file: File, isExam: boolean) => {
      patch({ error: null })
      // 原图就超过 12MB 时直接提示，不发起请求（BUG-07）
      if (file.size > MAX_UPLOAD_BYTES) {
        patch({
          error: {
            title: '原图超过 12MB',
            detail: '请压缩或重新拍摄后再上传',
            hint: '手机可在相册里裁切或使用“小图”模式',
          },
        })
        return
      }
      // 先进入框选步骤：用户确认范围并摆正后才上传（见 applyCrop）
      patch({ pendingCrop: { file, isExam }, error: null, uploadMeta: null, prepared: null })
    },
    [patch],
  )

  /** 框选完成 → 裁切/旋转 → 上传 */
  const applyCrop = useCallback(
    async (prepared: PreparedImage) => {
      const isExam = state.pendingCrop?.isExam ?? state.isExam
      preparedRef.current = prepared
      patch({ prepared, sampleId: null, uploadMeta: null, isExam })
      await doUpload(prepared, null, isExam, true)
    },
    [doUpload, patch, state.pendingCrop, state.isExam],
  )

  const cancelCrop = useCallback(() => {
    patch({ pendingCrop: null, prepared: null, error: null })
  }, [patch])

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
          width: 0,
          height: 0,
          sharpness: 0,
          originalBytes: blob.size,
          // 仅用于去重提示，不参与服务端样本绑定（绑定向来以 sha256 为准）
          phash: Array.from(sampleId)
            .map((c) => c.charCodeAt(0).toString(16).padStart(2, '0'))
            .join('')
            .slice(0, 16)
            .padEnd(16, '0'),
        }
        preparedRef.current = prepared
        patch({ prepared, sampleId, isExam })
        await doUpload(prepared, sampleId, isExam)
      } catch (e) {
        patch({
          uploading: false,
          error: {
            title: '演示样本加载失败',
            detail: e instanceof Error ? e.message : '未知错误',
            hint: '请确认服务端已启动并生成样本图（npm run samples）',
          },
        })
      }
    },
    [doUpload, patch],
  )

  const setExamFlag = useCallback(
    (v: boolean) => patch({ isExam: v }),
    [patch],
  )

  /* -------------------------------- 识别 -------------------------------- */

  const startRecognize = useCallback(async () => {
    if (!state.uploadMeta) return
    patch({ phase: 'recognizing', error: null, task: null, stageText: '提交识别任务' })
    try {
      const { task_id } = await api.recognize(state.uploadMeta.image_id, state.isExam)
      const done = await pollTask(task_id, (t) =>
        setState((s) => ({ ...s, task: t, stageText: t.stage })),
      )
      if (done.status === 'failed') {
        patch({
          phase: 'upload',
          error: {
            title: '识别失败',
            detail: done.error?.message ?? '未知错误',
            hint: done.error?.hint,
          },
        })
        return
      }
      const rec = await api.recognition(task_id)
      // 需求②：确认页编辑的单位是「学生逻辑步」（服务端已把逐行切片按逻辑合并）；
      // 没有分步结果时退回原始切片，界面行为与旧版一致。
      const logical = rec.channel_vision.logical_steps ?? []
      const steps: EditableStep[] = logical.length
        ? logical.map((l) => {
            const parts = l.lines.map((i) => rec.channel_vision.steps.find((s) => s.idx === i)).filter(Boolean)
            const conflicts = l.lines
              .map((i) => rec.diff.find((d) => d.step === i && d.status === 'conflict'))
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
            }
          })
        : rec.channel_vision.steps.map((s) => ({
            key: nextKey(),
            idx: s.idx,
            text: s.text,
            latex: s.latex,
            included: true,
            bbox: s.bbox,
            conf: s.conf,
            status: s.status,
            conflict: rec.diff.find((d) => d.step === s.idx && d.status === 'conflict') ?? null,
            resolvedChoice: null,
            lines: [s.idx],
            marker: null,
          }))
      patch({
        phase: 'confirming',
        recognition: rec,
        steps,
        removedMarks: rec.channel_vision.removed_marks,
        task: done,
        stemDraft: rec.channel_ocr.stem.map((b) => b.text).join(''),
        prefetch: rec.meta.prefetch ?? null,
      })
    } catch (e) {
      const err = e as ApiError
      patch({
        phase: 'upload',
        error: { title: '识别任务失败', detail: err.message, hint: err.hint },
      })
    }
  }, [patch, state.uploadMeta])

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

  /* -------------------------------- 确认 -------------------------------- */

  const unresolvedConflicts = state.steps
    .filter((s) => s.included && s.conflict && !s.resolvedChoice)
    .map((s) => s.idx)

  const canConfirm = state.steps.some((s) => s.included) && unresolvedConflicts.length === 0

  const confirmSolution = useCallback(
    async (studentNote: string) => {
      if (!state.recognition) return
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
      }
      patch({ phase: 'grading', stageText: '正在提交确认结果', error: null, grade: null, locate: null })
      try {
        const confirm = await api.confirm(payload)
        if (state.redoOf) {
          patch({ confirm, stageText: '按节点判题' })
          const reviewResult = await api.reviewSubmit(state.redoOf, confirm.confirm_id)
          patch({ phase: 'reviewed', reviewResult })
          return
        }
        patch({ confirm, stageText: '题库检索中' })
        const locate = await api.locate(confirm.confirm_id)
        patch({ locate, stageText: '生成批改报告' })
        const { task_id } = await api.grade(confirm.confirm_id)
        const done = await pollTask(task_id, (t) => setState((s) => ({ ...s, task: t, stageText: t.stage })))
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
        patch({ phase: 'graded', grade, task: done })
      } catch (e) {
        const err = e as ApiError
        patch({
          phase: 'confirming',
          error: { title: '批改流程中断', detail: err.message, hint: err.hint },
        })
      }
    },
    [patch, state.edits, state.recognition, state.steps, state.stemDraft, state.redoOf],
  )

  const setStem = useCallback((v: string) => patch({ stemDraft: v }), [patch])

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
    if (preparedRef.current) URL.revokeObjectURL(preparedRef.current.url)
    preparedRef.current = null
    setState((s) => ({ ...EMPTY, meta: s.meta, phase: 'upload', redoOf: gradeTaskId }))
  }, [])

  /** 刷新/直达链接时按 task_id 复原批改页（BUG-17） */
  const hydrateFromTask = useCallback(async (taskId: string) => {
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
              hit: true,
              question_id: rec.provenance?.question_id ?? null,
              stem: detail.locate.stem ?? null,
              knowledge_points: detail.locate.knowledge_points ?? [],
              standard_solution: null,
              source: detail.locate.source,
              meta: {
                notice: null,
                matched_by: 'fingerprint',
                score: 1,
                derivation: [],
                dual_retrieval: { enabled: false, reason: 'saved', candidates: [] },
              },
            } as unknown as LocateResult)
          : null,
        confirm: {
          confirm_id: (rec as any).confirm_id,
          version: 1,
          confirmed_at: (rec as any).created_at,
        } as unknown as ConfirmedSolution,
        stemDraft: detail?.locate?.stem ?? '',
      }))
    } catch (e) {
      patch({
        phase: 'upload',
        error: { title: '无法打开该批改记录', detail: e instanceof Error ? e.message : '记录不存在或已删除' },
      })
    }
  }, [patch])

  const reset = useCallback(() => {
    if (preparedRef.current) URL.revokeObjectURL(preparedRef.current.url)
    preparedRef.current = null
    setState((s) => ({ ...EMPTY, meta: s.meta, phase: 'upload' }))
  }, [])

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
    startRecognize,
    updateText,
    updateLatex,
    moveStep,
    splitStep,
    mergeStep,
    toggleInclude,
    resolveConflict,
    addStep,
    removeStep,
    confirmSolution,
    setStem,
    refreshPrefetch,
    reset,
    clearError,
    startRedo,
    hydrateFromTask,
    applyCrop,
    cancelCrop,
  }
}

export type FlowApi = ReturnType<typeof useFlow>
export type { ErrorLabel }

import type { ConfirmedSolution, ConfirmedStep, EditLog, GradeResult, LocateResult, Meta, Question, RecognizeResult, SubjectGraph, TaskState } from './types'
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public hint?: string) { super(message) }
}
export interface PublicUser { user_id: string; email: string; display_name: string }
export interface TermsState { version: string; accepted: boolean; accepted_version: string | null; accepted_at: string | null; operator: string | null; url: string }
export interface TermsDoc { version: string; effective_at: string; operator: string | null; body_md: string }

const documentPath = location.pathname.replace(/\/(?:index\.html?)$/i, '/').replace(/\/+$/, '')
const API_BASE = documentPath
const apiPath = (value: string) => API_BASE + value
export const assetUrl = (value: string) => {
  if (/^(?:https?:|data:|blob:)/i.test(value) || value.startsWith(API_BASE + '/')) return value
  return apiPath(value.startsWith('/') ? value : '/' + value)
}
function mounted(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('/figures/')) return apiPath('/api' + value)
    if (/^\/(?:api|samples)\//.test(value)) return apiPath(value)
    return value
  }
  if (Array.isArray(value)) return value.map(mounted)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mounted(item)]))
  return value
}
let epoch = 0
let controller = new AbortController()
let snapshotKey: string | undefined
let sessionPromise: Promise<PublicUser | null> | null = null
export const sessionEpoch = () => epoch
function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
export function requestStudentLogin(): void {
  window.frameElement?.dispatchEvent(new CustomEvent('rdfz:lesson-identity'))
}
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'rdfz:lesson-identity-changed') return
  const key = stable(event.data.student ?? null)
  if (snapshotKey === key) return
  snapshotKey = key
  epoch++
  controller.abort()
  controller = new AbortController()
  sessionPromise = null
  window.dispatchEvent(new Event('rdfz:local-session-reset'))
  void restoreSession().catch(() => undefined)
})
export async function logout(): Promise<void> { requestStudentLogin() }
async function parseError(response: Response): Promise<ApiError> {
  let code = 'HTTP_ERROR', message = `请求失败（${response.status}）`, hint: string | undefined
  try { const data = await response.json(); code = data?.error?.code ?? code; message = data?.error?.message ?? message; hint = data?.error?.hint ?? undefined } catch { /* 非 JSON 响应 */ }
  return new ApiError(response.status, code, message, hint)
}
export async function restoreSession(): Promise<PublicUser | null> {
  if (sessionPromise) return sessionPromise
  const ownEpoch = epoch
  sessionPromise = (async () => {
    const response = await fetch(apiPath('/api/auth/me'), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
    if (response.status === 401) return null
    if (!response.ok) throw await parseError(response)
    const data = await response.json()
    if (ownEpoch !== epoch) throw new DOMException('身份已切换', 'AbortError')
    return data.user ?? null
  })().catch((error) => {
    if (ownEpoch === epoch) sessionPromise = null
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    return null
  })
  return sessionPromise
}
const publicRead = (value: string) => value === '/meta' || value.startsWith('/bank/') || value === '/legal/terms' || value === '/auth/me'
export async function request<T>(value: string, init: RequestInit = {}): Promise<T> {
  const ownEpoch = epoch
  const headers = new Headers(init.headers)
  if (init.body && !(init.body instanceof FormData)) headers.set('content-type', 'application/json')
  const response = await fetch(apiPath('/api' + value), { ...init, headers, credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
  if (ownEpoch !== epoch) throw new DOMException('身份已切换', 'AbortError')
  if (response.status === 401 && !['GET', 'HEAD'].includes(init.method || 'GET') && !publicRead(value)) requestStudentLogin()
  if (!response.ok) throw await parseError(response)
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (ownEpoch !== epoch) throw new DOMException('身份已切换', 'AbortError')
  return mounted(data) as T
}
const query = (params: Record<string, string | number | undefined>) => {
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') qs.set(key, String(value))
  return qs.size ? '?' + qs.toString() : ''
}
const post = <T,>(value: string, body?: unknown) => request<T>(value, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })
export const api = {
  meta: () => request<Meta>('/meta'),
  async upload(file: Blob, filename: string, opts: { sampleId?: string | null; phash: string; isExam: boolean; cropped?: boolean }, onProgress?: (pct: number) => void): Promise<any> {
    const form = new FormData()
    if (opts.sampleId) form.append('sample_id', opts.sampleId)
    form.append('phash', opts.phash)
    form.append('is_exam_question', String(opts.isExam))
    if (opts.cropped) form.append('cropped', 'true')
    form.append('file', file, filename)
    onProgress?.(0)
    const result = await request<any>('/uploads' + (opts.sampleId ? '?sample_id=' + encodeURIComponent(opts.sampleId) : ''), { method: 'POST', body: form })
    onProgress?.(100)
    return result
  },
  recognize: (image_id: string, is_exam_question: boolean) => post<{ task_id: string }>('/recognize', { image_id, is_exam_question }),
  task: (task_id: string) => request<TaskState>(`/tasks/${task_id}`),
  recognition: (task_id: string) => request<RecognizeResult>(`/recognitions/${task_id}`),
  confirm: (payload: { task_id: string; steps: ConfirmedStep[]; student_note: string; edits: EditLog[]; resolved_conflicts: number[]; stem?: string; redo_of?: string }) => post<ConfirmedSolution>('/solutions/confirm', payload),
  locate: (confirm_id: string) => post<LocateResult>('/locate', { confirm_id }),
  grade: (confirm_id: string) => post<{ task_id: string }>('/grade', { confirm_id }),
  grading: (task_id: string) => request<GradeResult>(`/gradings/${task_id}`),
  derivation: (task_id: string) => request<{ derivation: { text: string; latex: string | null }[]; note: string }>(`/gradings/${task_id}/derivation`),
  saveNote: (task_id: string, note: string) => request<{ ok: boolean }>(`/gradings/${task_id}/note`, { method: 'PATCH', body: JSON.stringify({ note }) }),
  graph: (subject: 'math' | 'physics') => request<SubjectGraph>(`/bank/graph?subject=${subject}`),
  questions: (params: { topic?: string; limit?: number; offset?: number } = {}) => request<{ total: number; offset: number; limit: number; items: Question[]; topics?: Record<string, number> }>('/bank/questions' + query(params)),
  records: (params: { labels?: string[]; overall?: string } = {}) => request<RecordsResponse>('/records' + query({ labels: params.labels?.join(','), overall: params.overall })),
  record: (task_id: string) => request<GradeResult & { created_at: string }>(`/records/${task_id}`),
  modelsHealth: () => request<ModelsHealth>('/models/health'),
  ledger: (params: { labels?: string[]; state?: string; days?: number; limit?: number; offset?: number } = {}) => request<any>('/ledger' + query({ ...params, labels: params.labels?.join(',') })),
  ledgerDetail: (grade_task_id: string) => request<any>(`/ledger/${grade_task_id}`),
  reviewToday: () => request<any>('/review/today'),
  reviewDetail: (grade_task_id: string) => request<any>(`/review/${grade_task_id}`),
  reviewSubmit: (grade_task_id: string, confirm_id: string) => post<any>(`/review/${grade_task_id}/submit`, { confirm_id }),
  feynmanStart: (grade_task_id: string) => post<any>('/feynman/start', { grade_task_id }),
  feynmanGet: (session_id: string) => request<any>(`/feynman/${session_id}`),
  feynmanByGrade: (grade_task_id: string) => request<any>(`/feynman/by-grade/${grade_task_id}`),
  feynmanAnswer: (session_id: string, answer: string, input_mode: 'text' | 'voice' = 'text') => post<any>(`/feynman/${session_id}/answer`, { answer, input_mode }),
  signImage: (imageId: string) => request<{ url: string; expires_in: number }>(`/images/${imageId}/sign`),
  terms: () => request<TermsDoc>('/legal/terms'),
  me: () => request<{ user: PublicUser; terms: TermsState }>('/auth/me'),
  acceptTerms: (terms_version: string, accepted: boolean) => post<{ ok: boolean; terms: TermsState }>('/auth/consent', { terms_version, accepted }),
  copyRecord: (taskId: string) => post<{ copy_id: string; grade_task_id: string; stem: string; knowledge_points: string[]; source: any; method: string; node_count: number; notice: string }>(`/records/${taskId}/copy`),
  copySubmit: (copyId: string, steps: { text: string; latex: string | null }[], student_note = '') => post<{ copy_id: string; grade_task_id: string; task_id: string; grading: any; copy_count: number }>(`/copies/${copyId}/submit`, { steps, student_note }),
  exportData: () => request<any>('/export'),
  pdfSingle: (gradeTaskId: string) => post<PdfRecordView>('/pdf/single', { grade_task_id: gradeTaskId }),
  pdfBundle: (payload: { grade_task_ids?: string[]; labels?: string[]; days?: number; limit?: number }) => post<PdfRecordView>('/pdf/bundle', payload),
  pdfMeta: (pdfId: string) => request<PdfRecordView>(`/pdf/${encodeURIComponent(pdfId)}/meta`),
  pdfRetry: (pdfId: string) => post<PdfRecordView>(`/pdf/${encodeURIComponent(pdfId)}/retry`, {}),
  async pdfDownload(pdfId: string, filename: string): Promise<void> {
    const ownEpoch = epoch
    const response = await fetch(apiPath(`/api/pdf/${encodeURIComponent(pdfId)}`), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
    if (!response.ok) throw await parseError(response)
    const blob = await response.blob()
    if (ownEpoch !== epoch) throw new DOMException('身份已切换', 'AbortError')
    const url = URL.createObjectURL(blob), anchor = document.createElement('a')
    anchor.href = url; anchor.download = filename; anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
  },
}
export interface PdfRecordView { pdf_id: string; status: 'ok' | 'html_only' | 'rendering' | 'failed' | 'deleted'; kind: 'single' | 'bundle'; scope_count: number; pages: number | null; bytes: number | null; generated_at: string; degraded: boolean; error: string | null; url: string }
export interface RecordItem { task_id: string; created_at: string; overall: 'correct' | 'partial' | 'wrong' | 'unjudged'; primary_label: string | null; first_error_step: number | null; question_id: string | null; method: string; stem_snippet: string; source_type: string }
export interface RecordsResponse { items: RecordItem[]; total: number; label_stats: { label: string; count: number }[]; overall_stats: { overall: string; count: number }[]; filters: { labels: string[]; overall: string | null; limit: number } }
export interface ModelsHealth { mode: 'mock' | 'live'; live_ready: boolean; checked_at: string; providers: { role: string; label: string; model: string; configured: boolean; status: 'ok' | 'unconfigured' | 'failed' | 'mock' | 'unverified'; latency_ms?: number; error?: string }[] }
export async function pollTask(task_id: string, onTick: (task: TaskState) => void, intervalMs = 550): Promise<TaskState> {
  const started = Date.now(), ownEpoch = epoch
  for (;;) {
    if (ownEpoch !== epoch) throw new DOMException('身份已切换', 'AbortError')
    const task = await api.task(task_id)
    onTick(task)
    if (task.status === 'succeeded' || task.status === 'failed') return task
    if (Date.now() - started > 180000) throw new ApiError(504, 'POLL_TIMEOUT', '处理超时，请稍后重试')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

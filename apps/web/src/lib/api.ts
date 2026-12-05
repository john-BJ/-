import type { ConfirmedSolution, ConfirmedStep, EditLog, GradeResult, LocateResult, Meta, Question, RecognizeResult, SubjectGraph, TaskState } from './types'

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public hint?: string) { super(message) }
}
export interface PublicUser { user_id: string; email: string; display_name: string; kind?: 'student' | 'guest' }
export const platformMode = import.meta.env.VITE_RDFZ_PLATFORM === 'true'
const ACCESS_KEY = 'cuoti.access'
const REFRESH_KEY = 'cuoti.refresh'
let accessToken = platformMode ? '' : localStorage.getItem(ACCESS_KEY) ?? ''
let refreshToken = platformMode ? '' : localStorage.getItem(REFRESH_KEY) ?? ''
let confirmedUser: PublicUser | null = null
let generation = 0
let controller = new AbortController()
let snapshot: string | undefined
const identityListeners = new Set<() => void>()
const completedTasks = new Map<string, TaskState>()

export function lessonUrl(resource: string): string {
  const current = new URL(window.location.href)
  const match = current.pathname.match(/^\/lesson-app\/[^/]+(?:\/_teacher\/[^/]+)?(?=\/|$)/)
  const root = match ? new URL(match[0] + '/', current.origin) : new URL('./', current)
  return new URL(resource.replace(/^\/+/, ''), root).href
}

export function requestIdentityLogin() {
  if (!platformMode) return
  window.frameElement?.dispatchEvent(new CustomEvent('rdfz:lesson-identity'))
}

export function subscribeIdentity(listener: () => void) {
  identityListeners.add(listener)
  return () => { identityListeners.delete(listener) }
}

function identityKey(value: unknown): string {
  if (!value || typeof value !== 'object') return 'null'
  const student = value as Record<string, unknown>
  return JSON.stringify([
    student.kind ?? null, student.studentId ?? null, student.name ?? null,
    student.schoolId ?? null, student.classId ?? null, student.className ?? null,
    student.studentNumber ?? null, stableValue(student.group),
  ])
}
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]))
  }
  return value ?? null
}

// 模块加载时先监听，再由 App 异步读取会话。消息内容从不作为业务授权。
if (platformMode) window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== 'rdfz:lesson-identity-changed') return
  const key = identityKey(event.data.student)
  if (snapshot === key) return
  snapshot = key
  generation++
  controller.abort()
  controller = new AbortController()
  confirmedUser = null
  completedTasks.clear()
  for (const listener of identityListeners) listener()
})

function storeTokens(access: string, refresh?: string) {
  accessToken = access
  localStorage.setItem(ACCESS_KEY, access)
  if (refresh) { refreshToken = refresh; localStorage.setItem(REFRESH_KEY, refresh) }
}
export function logout() {
  if (platformMode) { requestIdentityLogin(); return }
  accessToken = ''; refreshToken = ''; confirmedUser = null
  completedTasks.clear()
  localStorage.removeItem(ACCESS_KEY)
  localStorage.removeItem(REFRESH_KEY)
}
async function parseError(response: Response): Promise<ApiError> {
  try {
    const data = await response.json()
    return new ApiError(response.status, data?.error?.code ?? 'HTTP_ERROR', data?.error?.message ?? `请求失败（${response.status}）`, data?.error?.hint ?? undefined)
  } catch { return new ApiError(response.status, 'HTTP_ERROR', `请求失败（${response.status}）`) }
}
async function tryRefresh(): Promise<boolean> {
  if (platformMode || !refreshToken) return false
  try {
    const response = await fetch(lessonUrl('api/auth/refresh'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: refreshToken }) })
    if (!response.ok) return false
    const data = await response.json()
    storeTokens(data.access_token, data.refresh_token)
    return true
  } catch { return false }
}
async function passwordAuth(path: string, body: unknown): Promise<PublicUser> {
  if (platformMode) {
    requestIdentityLogin()
    throw new ApiError(401, 'HOST_IDENTITY_REQUIRED', '请在宿主身份框中选择学生身份')
  }
  const response = await fetch(lessonUrl(`api/auth/${path}`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!response.ok) throw await parseError(response)
  const data = await response.json()
  storeTokens(data.access_token, data.refresh_token)
  confirmedUser = data.user
  return data.user
}
export const loginWithPassword = (email: string, password: string) => passwordAuth('login', { email, password })
export const registerAccount = (email: string, password: string, display_name: string) => passwordAuth('register', { email, password, display_name })
export const loginDemo = () => loginWithPassword('demo@cuoti.local', 'demo1234')

export async function restoreSession(): Promise<PublicUser | null> {
  const started = generation
  if (!platformMode && !accessToken) return null
  const headers = new Headers()
  if (!platformMode && accessToken) headers.set('authorization', `Bearer ${accessToken}`)
  let response = await fetch(lessonUrl('api/auth/me'), { headers, cache: 'no-store', signal: controller.signal })
  if (!platformMode && response.status === 401 && await tryRefresh()) {
    headers.set('authorization', `Bearer ${accessToken}`)
    response = await fetch(lessonUrl('api/auth/me'), { headers, cache: 'no-store' })
  }
  if (started !== generation) throw new DOMException('身份已变化', 'AbortError')
  if (response.status === 401) { confirmedUser = null; return null }
  if (!response.ok) throw await parseError(response)
  const data = await response.json()
  if (started !== generation) throw new DOMException('身份已变化', 'AbortError')
  confirmedUser = data.user ?? null
  return confirmedUser
}

function requireActiveIdentity() {
  if (platformMode && !confirmedUser) {
    requestIdentityLogin()
    throw new ApiError(401, 'UNAUTHORIZED', '请先确认学生身份，再重新执行本次操作')
  }
}

export async function request<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
  const method = init.method ?? 'GET'
  if (!['GET', 'HEAD'].includes(method)) requireActiveIdentity()
  const started = generation
  const headers = new Headers(init.headers)
  if (!platformMode && accessToken) headers.set('authorization', `Bearer ${accessToken}`)
  if (init.body && !(init.body instanceof FormData)) headers.set('content-type', 'application/json')
  const response = await fetch(lessonUrl(`api${path}`), { ...init, headers, cache: 'no-store', signal: controller.signal })
  if (started !== generation) throw new DOMException('身份已变化', 'AbortError')
  if (response.status === 401 && !platformMode && !retried && await tryRefresh()) return request<T>(path, init, true)
  if (!response.ok) throw await parseError(response)
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (started !== generation) throw new DOMException('身份已变化', 'AbortError')
  return data as T
}

async function submitTask(path: string, body: unknown): Promise<{ task_id: string }> {
  const result = await request<{ task_id: string; task?: TaskState }>(path, { method: 'POST', body: JSON.stringify(body) })
  // 新接口响应前已经完成工作。保存终态供原流程读取，避免伪装为后台排队。
  if (result.task) completedTasks.set(result.task_id, result.task)
  return result
}

export const api = {
  meta: async () => {
    const meta = await request<Meta>('/meta')
    return { ...meta, samples: meta.samples.map((sample) => ({ ...sample, image_url: lessonUrl(sample.image_url) })) }
  },
  async upload(file: Blob, filename: string, opts: { sampleId?: string | null; phash: string; isExam: boolean }, onProgress?: (pct: number) => void): Promise<any> {
    requireActiveIdentity()
    const form = new FormData()
    if (opts.sampleId) form.append('sample_id', opts.sampleId)
    form.append('phash', opts.phash)
    form.append('is_exam_question', String(opts.isExam))
    form.append('file', file, filename)
    onProgress?.(0)
    const result = await request<any>(`/uploads${opts.sampleId ? `?sample_id=${encodeURIComponent(opts.sampleId)}` : ''}`, { method: 'POST', body: form })
    onProgress?.(100)
    return result
  },
  recognize: (image_id: string, is_exam_question: boolean) => submitTask('/recognize', { image_id, is_exam_question }),
  task: (task_id: string) => request<TaskState>(`/tasks/${task_id}`),
  recognition: (task_id: string) => request<RecognizeResult>(`/recognitions/${task_id}`),
  confirm: (payload: { task_id: string; steps: ConfirmedStep[]; student_note: string; edits: EditLog[]; resolved_conflicts: number[] }) => request<ConfirmedSolution>('/solutions/confirm', { method: 'POST', body: JSON.stringify(payload) }),
  locate: (confirm_id: string) => request<LocateResult>('/locate', { method: 'POST', body: JSON.stringify({ confirm_id }) }),
  grade: (confirm_id: string) => submitTask('/grade', { confirm_id }),
  grading: (task_id: string) => request<GradeResult>(`/gradings/${task_id}`),
  derivation: (task_id: string) => request<{ derivation: { text: string; latex: string | null }[]; note: string }>(`/gradings/${task_id}/derivation`),
  saveNote: (task_id: string, note: string) => request<{ ok: boolean }>(`/gradings/${task_id}/note`, { method: 'PATCH', body: JSON.stringify({ note }) }),
  graph: (subject: 'math' | 'physics') => request<SubjectGraph>(`/bank/graph?subject=${subject}`),
  questions: () => request<{ total: number; items: Question[] }>('/bank/questions'),
  records: (params: { labels?: string[]; overall?: string } = {}) => {
    const query = new URLSearchParams()
    if (params.labels?.length) query.set('labels', params.labels.join(','))
    if (params.overall) query.set('overall', params.overall)
    return request<RecordsResponse>(`/records${query.size ? `?${query}` : ''}`)
  },
  record: (task_id: string) => request<GradeResult & { created_at: string }>(`/records/${task_id}`),
  modelsHealth: () => request<ModelsHealth>('/models/health'),
  ledger: (params: { labels?: string[]; state?: string; days?: number } = {}) => {
    const query = new URLSearchParams()
    if (params.labels?.length) query.set('labels', params.labels.join(','))
    if (params.state) query.set('state', params.state)
    if (params.days) query.set('days', String(params.days))
    return request<any>(`/ledger${query.size ? `?${query}` : ''}`)
  },
  ledgerDetail: (grade_task_id: string) => request<any>(`/ledger/${grade_task_id}`),
  reviewToday: () => request<any>('/review/today'),
  reviewDetail: (grade_task_id: string) => request<any>(`/review/${grade_task_id}`),
  reviewSubmit: (grade_task_id: string, confirm_id: string) => request<any>(`/review/${grade_task_id}/submit`, { method: 'POST', body: JSON.stringify({ confirm_id }) }),
  feynmanStart: (grade_task_id: string) => request<any>('/feynman/start', { method: 'POST', body: JSON.stringify({ grade_task_id }) }),
  feynmanGet: (session_id: string) => request<any>(`/feynman/${session_id}`),
  feynmanByGrade: (grade_task_id: string) => request<any>(`/feynman/by-grade/${grade_task_id}`),
  feynmanAnswer: (session_id: string, answer: string, input_mode: 'text' | 'voice' = 'text') => request<any>(`/feynman/${session_id}/answer`, { method: 'POST', body: JSON.stringify({ answer, input_mode }) }),
  asr: async (file: Blob, filename = 'answer.webm') => {
    if (platformMode) throw new ApiError(410, 'ASR_UNAVAILABLE', '宿主未提供语音转写，请使用文字作答')
    const form = new FormData()
    form.append('file', file, filename)
    return request<{ text: string; meta: any }>('/asr', { method: 'POST', body: form })
  },
}

export interface RecordItem {
  task_id: string; created_at: string; overall: 'correct' | 'partial' | 'wrong' | 'unjudged'
  primary_label: string | null; first_error_step: number | null; question_id: string | null
  method: string; stem_snippet: string; source_type: string
}
export interface RecordsResponse {
  items: RecordItem[]; total: number; label_stats: { label: string; count: number }[]
  overall_stats: { overall: string; count: number }[]
  filters: { labels: string[]; overall: string | null; limit: number }
}
export interface ModelsHealth {
  mode: 'mock' | 'live'; live_ready: boolean; checked_at: string
  providers: { role: string; label: string; model: string; configured: boolean; status: 'ok' | 'unconfigured' | 'failed' | 'mock' | 'unverified'; latency_ms?: number; error?: string }[]
}

export async function pollTask(task_id: string, onTick: (task: TaskState) => void, intervalMs = 550): Promise<TaskState> {
  const cached = completedTasks.get(task_id)
  if (cached) { completedTasks.delete(task_id); onTick(cached); return cached }
  const started = Date.now()
  const identity = generation
  for (;;) {
    if (identity !== generation) throw new DOMException('身份已变化', 'AbortError')
    const task = await api.task(task_id)
    onTick(task)
    if (task.status === 'succeeded' || task.status === 'failed') return task
    if (Date.now() - started > 180000) throw new ApiError(504, 'POLL_TIMEOUT', '处理超时，请稍后重试')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
export function imageUrl(uri: string): string {
  const url = new URL(lessonUrl(uri))
  if (!platformMode && accessToken) url.searchParams.set('token', accessToken)
  return url.href
}

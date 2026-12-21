import type {
  ConfirmedSolution,
  ConfirmedStep,
  EditLog,
  GradeResult,
  LocateResult,
  Meta,
  Question,
  RecognizeResult,
  SubjectGraph,
  TaskState,
} from './types'

export class ApiError extends Error {
  code: string
  hint?: string
  status: number

  constructor(status: number, code: string, message: string, hint?: string) {
    super(message)
    this.status = status
    this.code = code
    this.hint = hint
  }
}

export interface PublicUser {
  user_id: string
  username: string
  display_name: string
}

export interface Profile {
  profile_id: string
  account_id: string
  owner_id: string
  name: string
  is_default: boolean
  created_at: string
  updated_at: string
  archived_at: string | null
}

export interface ProfilesView {
  items: Profile[]
  default_profile_id: string
  active_limit: number
}

export interface TermsState {
  version: string
  accepted: boolean
  accepted_version: string | null
  accepted_at: string | null
  operator: string | null
  url: string
}

export interface TermsDoc {
  version: string
  effective_at: string
  operator: string | null
  body_md: string
}

const API_BASE = (import.meta.env.BASE_URL || '/').replace(/\/$/, '')
const apiPath = (p: string) => API_BASE + p

const ACCESS_KEY = 'cuoti.access'
const REFRESH_KEY = 'cuoti.refresh'
const PROFILE_KEY = 'cuoti.profile'

let accessToken = localStorage.getItem(ACCESS_KEY) ?? ''
let refreshToken = localStorage.getItem(REFRESH_KEY) ?? ''
/** 当前学习档案 id：由 App 在档案列表确定后设置；request / 上传 XHR / PDF 下载统一附带 X-Profile-Id */
let activeProfileId = localStorage.getItem(PROFILE_KEY) ?? ''

export function getActiveProfileId(): string {
  return activeProfileId
}

export function setActiveProfile(id: string | null | undefined): void {
  activeProfileId = String(id ?? '').trim()
  if (activeProfileId) localStorage.setItem(PROFILE_KEY, activeProfileId)
  else localStorage.removeItem(PROFILE_KEY)
}

function profileHeader(): Record<string, string> {
  return activeProfileId ? { 'x-profile-id': activeProfileId } : {}
}

function storeTokens(access: string, refresh?: string) {
  accessToken = access
  localStorage.setItem(ACCESS_KEY, access)
  if (refresh) {
    refreshToken = refresh
    localStorage.setItem(REFRESH_KEY, refresh)
  }
}

export async function logout(): Promise<void> {
  // 通知服务端递增 token_version，旧令牌立即失效（BUG-10）
  if (accessToken) {
    try {
      await fetch(apiPath('/api/auth/logout'), {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, ...profileHeader() },
      })
    } catch {
      /* 离线也允许本地退出 */
    }
  }
  accessToken = ''
  refreshToken = ''
  localStorage.removeItem(ACCESS_KEY)
  localStorage.removeItem(REFRESH_KEY)
  setActiveProfile(null)
}

function authBody(data: { access_token: string; refresh_token: string; user: PublicUser }): PublicUser {
  storeTokens(data.access_token, data.refresh_token)
  return data.user
}

async function parseError(res: Response): Promise<ApiError> {
  let code = 'HTTP_ERROR'
  let message = `请求失败（${res.status}）`
  let hint: string | undefined
  try {
    const data = await res.json()
    if (data?.error) {
      code = data.error.code ?? code
      message = data.error.message ?? message
      hint = data.error.hint ?? undefined
    }
  } catch {
    /* 非 JSON 响应 */
  }
  return new ApiError(res.status, code, message, hint)
}

async function tryRefresh(): Promise<boolean> {
  if (!refreshToken) return false
  try {
    const res = await fetch(apiPath('/api/auth/refresh'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    })
    if (!res.ok) return false
    const data = await res.json()
    storeTokens(data.access_token, data.refresh_token)
    return true
  } catch {
    return false
  }
}

/** 账户名格式：6–15 位中文、字母、数字或下划线（与服务端一致） */
export const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{6,15}$/

export interface UsernameCheck {
  username: string
  valid: boolean
  available: boolean
  reason: string | null
}

/** 登录：仅账户名 + 密码（不要求邮箱） */
export async function loginWithPassword(
  username: string,
  password: string,
  consent?: { terms_version: string; accepted: boolean },
): Promise<PublicUser & { terms?: TermsState }> {
  const res = await fetch(apiPath('/api/auth/login'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password, consent }),
  })
  if (!res.ok) throw await parseError(res)
  const data = await res.json()
  const user = authBody(data)
  return { ...user, terms: data.terms as TermsState | undefined }
}

/** 注册：账户名 + 两次密码；仅在账户名合规、未被占用且两次密码一致时成功 */
export async function registerAccount(
  username: string,
  password: string,
  confirmPassword: string,
  display_name: string,
  consent?: { terms_version: string; accepted: boolean },
): Promise<{ ok: boolean; username: string; message: string }> {
  const res = await fetch(apiPath('/api/auth/register'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      confirm_password: confirmPassword,
      display_name,
      consent,
    }),
  })
  if (!res.ok) throw await parseError(res)
  return (await res.json()) as { ok: boolean; username: string; message: string }
}

/** 注册页自动检测账户名是否已被占用 */
export async function checkUsername(username: string): Promise<UsernameCheck> {
  const res = await fetch(apiPath(`/api/auth/username-available?username=${encodeURIComponent(username)}`))
  if (!res.ok) throw await parseError(res)
  return (await res.json()) as UsernameCheck
}

export async function loginDemo(): Promise<PublicUser> {
  return loginWithPassword('demo123', 'demo1234')
}

/**
 * 恢复会话：有 token 就验一次，过期则尝试 refresh；失败返回 null（交给登录页处理）。
 * 注意：不再「静默自动登录演示账号」——多用户下每个账号的数据必须分开。
 */
export async function restoreSession(): Promise<PublicUser | null> {
  if (!accessToken) return null
  const me = await fetch(apiPath('/api/auth/me'), { headers: { authorization: `Bearer ${accessToken}` } })
  if (me.ok) {
    const data = await me.json()
    return data.user as PublicUser
  }
  if (await tryRefresh()) {
    const retry = await fetch(apiPath('/api/auth/me'), { headers: { authorization: `Bearer ${accessToken}` } })
    if (retry.ok) return ((await retry.json()).user ?? null) as PublicUser | null
  }
  logout()
  return null
}

export async function request<T>(path: string, init: RequestInit = {}, retried = false): Promise<T> {
  const headers = new Headers(init.headers)
  if (accessToken) headers.set('authorization', `Bearer ${accessToken}`)
  for (const [k, v] of Object.entries(profileHeader())) headers.set(k, v)
  if (init.body && !(init.body instanceof FormData)) headers.set('content-type', 'application/json')

  let res: Response
  try {
    res = await fetch(apiPath(`/api${path}`), { ...init, headers })
  } catch {
    throw new ApiError(0, 'NETWORK', '网络连接失败，请检查网络后重试', '若网络已恢复，直接点原按钮重试即可')
  }

  if (res.status === 401 && !retried) {
    if (await tryRefresh()) return request<T>(path, init, true)
    logout()
    throw new ApiError(401, 'UNAUTHENTICATED', '登录状态已失效，请重新登录')
  }
  if (!res.ok) throw await parseError(res)
  if (res.status === 204) return undefined as T
  try {
    return (await res.json()) as T
  } catch {
    throw new ApiError(500, 'BAD_RESPONSE', '服务返回内容异常，请稍后重试')
  }
}

/* ------------------------------- 具体接口 ------------------------------- */

export const api = {
  meta: () => request<Meta>('/meta'),

  async upload(
    file: Blob,
    filename: string,
    opts: { sampleId?: string | null; phash: string; isExam: boolean },
    onProgress?: (pct: number) => void,
  ): Promise<any> {
    const send = (): Promise<any> =>
      new Promise((resolve, reject) => {
        const form = new FormData()
        // 注意顺序：字段先于文件，服务端在解析文件时才能拿到这些字段
        if (opts.sampleId) form.append('sample_id', opts.sampleId)
        form.append('phash', opts.phash)
        form.append('is_exam_question', String(opts.isExam))
        form.append('file', file, filename)

        const xhr = new XMLHttpRequest()
        const url = opts.sampleId ? `/api/uploads?sample_id=${encodeURIComponent(opts.sampleId)}` : '/api/uploads'
        xhr.open('POST', apiPath(url))
        if (accessToken) xhr.setRequestHeader('authorization', `Bearer ${accessToken}`)
        if (activeProfileId) xhr.setRequestHeader('x-profile-id', activeProfileId)
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable && onProgress) onProgress(Math.round((e.loaded / e.total) * 100))
        }
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText))
            } catch {
              reject(new ApiError(500, 'BAD_JSON', '上传响应解析失败'))
            }
          } else {
            let code = 'UPLOAD_FAILED'
            let message = `上传失败（${xhr.status}）`
            try {
              const data = JSON.parse(xhr.responseText)
              code = data?.error?.code ?? code
              message = data?.error?.message ?? message
            } catch {
              /* ignore */
            }
            reject(new ApiError(xhr.status, code, message))
          }
        }
        xhr.onerror = () => reject(new ApiError(0, 'NETWORK', '网络异常，上传中断'))
        xhr.send(form)
      })

    try {
      return await send()
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        if (await tryRefresh()) return send()
        logout()
        throw new ApiError(401, 'UNAUTHENTICATED', '登录状态已失效，请重新登录')
      }
      throw e
    }
  },

  recognize: (image_id: string, is_exam_question: boolean) =>
    request<{ task_id: string }>('/recognize', {
      method: 'POST',
      body: JSON.stringify({ image_id, is_exam_question }),
    }),

  task: (task_id: string) => request<TaskState>(`/tasks/${task_id}`),

  recognition: (task_id: string) => request<RecognizeResult>(`/recognitions/${task_id}`),

  /** 识别期预取状态：官方题源查到没、模型解答好没好 */
  prefetch: (task_id: string) =>
    request<{ task_id: string; prefetch: import('./types').PrefetchSnapshot | null }>(
      `/answers/${task_id}/prefetch`,
    ),

  /** T1：识别期知识标签状态（后台打标） */
  knowledgeTags: (task_id: string) =>
    request<import('./types').KnowledgeTagResult & { task_id: string }>(`/recognitions/${task_id}/knowledge-tags`),

  /** T3/T4：类似题推荐（bank-only 或含联网补充） */
  similar: (task_id: string, limit?: number) =>
    request<import('./types').SimilarResult>(`/gradings/${task_id}/similar${limit ? `?limit=${limit}` : ''}`),
  refreshSimilar: (task_id: string) =>
    request<import('./types').SimilarResult>(`/gradings/${task_id}/similar/refresh`, { method: 'POST', body: JSON.stringify({}) }),

  confirm: (payload: {
    task_id: string
    steps: ConfirmedStep[]
    student_note: string
    edits: EditLog[]
    resolved_conflicts: number[]
    /** B2：确认页修正后的题干 */
    stem?: string
    /** A1：复做时指向的原批改 task_id */
    redo_of?: string
    /** 多题子题 id */
    sub_id?: string
    /** T1：确认时定稿的知识标签 */
    knowledge_points?: string[]
  }) =>
    request<ConfirmedSolution>('/solutions/confirm', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  locate: (confirm_id: string) =>
    request<LocateResult>('/locate', { method: 'POST', body: JSON.stringify({ confirm_id }) }),

  /** 双路检索未达成一致时，学生从候选中确认原题 */
  locateChoice: (confirm_id: string, source: string, question_id: string) =>
    request<LocateResult>('/locate/choice', {
      method: 'POST',
      body: JSON.stringify({ confirm_id, source, question_id }),
    }),

  /** 学习档案 */
  profilesList: (includeArchived = false) =>
    request<ProfilesView>(`/profiles${includeArchived ? '?include_archived=1' : ''}`),
  createProfile: (name: string) =>
    request<{ profile: Profile }>('/profiles', { method: 'POST', body: JSON.stringify({ name }) }),
  updateProfile: (profile_id: string, patch: { name?: string; archived?: boolean }) =>
    request<{ profile: Profile }>(`/profiles/${encodeURIComponent(profile_id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  archiveProfile: (profile_id: string) =>
    request<{ ok: boolean; profile: Profile }>(`/profiles/${encodeURIComponent(profile_id)}`, {
      method: 'DELETE',
    }),
  restoreProfile: (profile_id: string) =>
    request<{ profile: Profile }>(`/profiles/${encodeURIComponent(profile_id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: false }),
    }),

  grade: (confirm_id: string) =>
    request<{ task_id: string }>('/grade', { method: 'POST', body: JSON.stringify({ confirm_id }) }),

  grading: (task_id: string) => request<GradeResult>(`/gradings/${task_id}`),

  /** 选择题/填空题：直接答案 + 解析（不返回步骤/骨架/推导） */
  directAnswer: (task_id: string, sub_id: string, force = false) =>
    request<import('./types').DirectAnswerResult>('/direct-answers', {
      method: 'POST',
      body: JSON.stringify({ task_id, sub_id, force }),
    }),

  derivation: (task_id: string) =>
    request<{ derivation: { text: string; latex: string | null }[]; note: string }>(
      `/gradings/${task_id}/derivation`,
    ),

  saveNote: (task_id: string, note: string) =>
    request<{ ok: boolean }>(`/gradings/${task_id}/note`, {
      method: 'PATCH',
      body: JSON.stringify({ note }),
    }),

  /** 错误步骤标记（AI 步骤 1…N）：只改展示状态，不影响判分 */
  setWrongSteps: (task_id: string, wrong_steps: number[]) =>
    request<{ ok: boolean; task_id: string; wrong_steps: number[]; total_steps: number }>(
      `/gradings/${task_id}/wrong-steps`,
      {
        method: 'PATCH',
        body: JSON.stringify({ wrong_steps }),
      },
    ),

  graph: (subject: 'math' | 'physics') => request<SubjectGraph>(`/bank/graph?subject=${subject}`),

  questions: (params: { subject?: 'math' | 'physics'; topic?: string; limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams()
    if (params.subject) qs.set('subject', params.subject)
    if (params.topic) qs.set('topic', params.topic)
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return request<{ total: number; offset: number; limit: number; items: Question[]; topics?: Record<string, number> }>(
      `/bank/questions${suffix}`,
    )
  },

  records: (params: { labels?: string[]; overall?: string } = {}) => {
    const qs = new URLSearchParams()
    if (params.labels?.length) qs.set('labels', params.labels.join(','))
    if (params.overall) qs.set('overall', params.overall)
    return request<RecordsResponse>(`/records${qs.toString() ? `?${qs.toString()}` : ''}`)
  },

  record: (task_id: string) => request<GradeResult & { created_at: string }>(`/records/${task_id}`),

  modelsHealth: () => request<ModelsHealth>('/models/health'),

  /* ------------------------------ V4 新增接口 ------------------------------ */

  ledger: (params: { labels?: string[]; state?: string; days?: number; limit?: number; offset?: number } = {}) => {
    const qs = new URLSearchParams()
    if (params.labels?.length) qs.set('labels', params.labels.join(','))
    if (params.state) qs.set('state', params.state)
    if (params.days) qs.set('days', String(params.days))
    if (params.limit) qs.set('limit', String(params.limit))
    if (params.offset) qs.set('offset', String(params.offset))
    return request<any>(`/ledger${qs.toString() ? `?${qs.toString()}` : ''}`)
  },
  ledgerDetail: (grade_task_id: string) => request<any>(`/ledger/${grade_task_id}`),

  reviewToday: () => request<any>('/review/today'),
  reviewDetail: (grade_task_id: string) => request<any>(`/review/${grade_task_id}`),
  reviewSubmit: (grade_task_id: string, confirm_id: string) =>
    request<any>(`/review/${grade_task_id}/submit`, {
      method: 'POST',
      body: JSON.stringify({ confirm_id }),
    }),

  feynmanStart: (grade_task_id: string) =>
    request<any>('/feynman/start', { method: 'POST', body: JSON.stringify({ grade_task_id }) }),
  feynmanGet: (session_id: string) => request<any>(`/feynman/${session_id}`),
  feynmanByGrade: (grade_task_id: string) => request<any>(`/feynman/by-grade/${grade_task_id}`),
  feynmanAnswer: (
    session_id: string,
    answer: string,
    input_mode: 'text' | 'voice' = 'text',
    image_id: string | null = null,
  ) =>
    request<any>(`/feynman/${session_id}/answer`, {
      method: 'POST',
      body: JSON.stringify({ answer, input_mode, image_id }),
    }),

  asr: async (file: Blob, filename = 'answer.webm') => {
    const form = new FormData()
    form.append('file', file, filename)
    return request<{ text: string; meta: any }>('/asr', { method: 'POST', body: form })
  },

  signImage: (imageId: string) =>
    request<{ url: string; expires_in: number }>(`/images/${imageId}/sign`),

  /* ------------------------- 协议 / 复制错题 / 导出 ------------------------- */

  terms: () => request<TermsDoc>('/legal/terms'),
  me: () => request<{ user: PublicUser; terms: TermsState; profiles?: Profile[]; default_profile_id?: string }>('/auth/me'),
  acceptTerms: (terms_version: string, accepted: boolean) =>
    request<{ ok: boolean; terms: TermsState }>('/auth/consent', {
      method: 'POST',
      body: JSON.stringify({ terms_version, accepted }),
    }),

  copyRecord: (taskId: string) =>
    request<{
      copy_id: string
      grade_task_id: string
      stem: string
      knowledge_points: string[]
      source: any
      method: string
      node_count: number
      notice: string
    }>(`/records/${taskId}/copy`, { method: 'POST' }),

  copySubmit: (copyId: string, steps: { text: string; latex: string | null }[], student_note = '') =>
    request<{ copy_id: string; grade_task_id: string; task_id: string; grading: any; copy_count: number }>(
      `/copies/${copyId}/submit`,
      { method: 'POST', body: JSON.stringify({ steps, student_note }) },
    ),

  exportData: () => request<any>('/export'),
  exportAll: () => request<any>('/export?all=1'),

  /* ------------------------------- PDF 归档 ------------------------------- */

  pdfCapability: () => request<{ format: 'pdf' | 'html' }>('/pdf-capability'),
  pdfSingle: (gradeTaskId: string) =>
    request<PdfRecordView>('/pdf/single', { method: 'POST', body: JSON.stringify({ grade_task_id: gradeTaskId }) }),

  pdfBundle: (payload: { grade_task_ids?: string[]; labels?: string[]; days?: number; limit?: number }) =>
    request<PdfRecordView>('/pdf/bundle', { method: 'POST', body: JSON.stringify(payload) }),

  pdfMeta: (pdfId: string) => request<PdfRecordView>(`/pdf/${encodeURIComponent(pdfId)}/meta`),

  pdfRetry: (pdfId: string) =>
    request<PdfRecordView>(`/pdf/${encodeURIComponent(pdfId)}/retry`, { method: 'POST', body: '{}' }),

  /**
   * 下载归档文件：必须走 fetch + blob。
   * 本站在浏览器侧用 Authorization 头携带身份，<a href> 不会带 token，直接跳转必然 401。
   */
  async pdfDownload(pdfId: string, filename: string): Promise<void> {
    const response = await fetch(apiPath(`/api/pdf/${encodeURIComponent(pdfId)}`), {
      headers: {
        ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
        ...profileHeader(),
      },
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (!response.ok) throw await parseError(response)
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 4000)
  },
}

export interface PdfRecordView {
  pdf_id: string
  status: 'ok' | 'html_only' | 'rendering' | 'failed' | 'deleted'
  kind: 'single' | 'bundle'
  scope_count: number
  pages: number | null
  bytes: number | null
  generated_at: string
  degraded: boolean
  error: string | null
  url: string
}

export interface RecordItem {
  task_id: string
  created_at: string
  overall: 'correct' | 'partial' | 'wrong' | 'unjudged'
  primary_label: string | null
  first_error_step: number | null
  question_id: string | null
  method: string
  stem_snippet: string
  source_type: string
}

export interface RecordsResponse {
  items: RecordItem[]
  total: number
  label_stats: { label: string; count: number }[]
  overall_stats: { overall: string; count: number }[]
  filters: { labels: string[]; overall: string | null; limit: number }
}

export interface ModelsHealth {
  mode: 'mock' | 'live'
  live_ready: boolean
  checked_at: string
  providers: {
    role: string
    label: string
    model: string
    configured: boolean
    status: 'ok' | 'unconfigured' | 'failed' | 'mock'
    latency_ms?: number
    error?: string
  }[]
}

/** 轮询任务直到结束，返回最终 task（失败时也返回，由调用方读 error） */
export async function pollTask(
  task_id: string,
  onTick: (t: TaskState) => void,
  intervalMs = 550,
): Promise<TaskState> {
  const started = Date.now()
  for (;;) {
    const t = await api.task(task_id)
    onTick(t)
    if (t.status === 'succeeded' || t.status === 'failed') return t
    if (Date.now() - started > 180_000) {
      throw new ApiError(504, 'POLL_TIMEOUT', '处理超时，请稍后重试', '任务仍在服务端执行，可刷新页面查看')
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

export const assetUrl = (u: string) => API_BASE + u


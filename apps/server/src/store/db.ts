import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { env, ensureDirs } from '../env'
import { ApiError } from '../lib/errors'
import { logger } from '../lib/logger'
import type { ConfirmedSolution, DirectAnswerRec, GradeResult, LocateResult, RecognizeResult, TaskState } from '../types'

/* --------------------------------- 记录类型 -------------------------------- */

export interface UserRec {
  user_id: string
  /** 本站账户名（登录用；6–15 位字母/数字/下划线/中文；旧邮箱账号迁移时自动生成） */
  username: string
  /** 历史字段：邮箱仅保留兼容旧数据，已不作为登录入口 */
  email?: string
  display_name: string
  password_hash: string
  password_salt: string
  created_at: string
  /** 令牌版本：递增即让该用户已签发的 access/refresh 全部失效 */
  token_version?: number
  /** 当前有效 refresh 的 jti 哈希（轮换后旧 refresh 立即失效；兼容旧字段，仅保留最近一条） */
  refresh_jti?: string | null
  /** 多设备并存：每个设备一条 refresh 记录（新方案，优先读这个） */
  refresh_jtis?: { hash: string; created_at: string }[]
  /** 已同意的用户协议版本与时间（登录/注册时勾选） */
  consent_terms_version?: string | null
  consented_at?: string | null
  /** 默认学习档案 id（旧账号惰性补建；默认档案的 profile_id = owner_id = user_id） */
  default_profile_id?: string
}

/** 学习档案（账号下隔离错题/复习/费曼/PDF/图片的独立数据域） */
export interface LearnerProfileRec {
  profile_id: string
  account_id: string
  owner_id: string
  name: string
  is_default: boolean
  created_at: string
  updated_at: string
  archived_at: string | null
}

export interface ImageRec {
  image_id: string
  owner_id: string
  file: string
  uri: string
  width: number
  height: number
  bytes: number
  sha256: string
  phash: string | null
  mime: string
  sample_id: string | null
  is_exam_question: boolean
  created_at: string
}

export interface RecognitionRec extends RecognizeResult {
  image_id: string
  owner_id: string
  sample_id: string | null
  created_at: string
}

export interface GradingRec {
  task_id: string
  confirm_id: string
  owner_id: string
  result: GradeResult
  derivation: { text: string; latex: string | null }[]
  created_at: string
  /** T1：批改时的知识标签快照（旧数据缺省时回退 locate） */
  knowledge_points?: string[]
  /** ocr=常规批改；copy=复制错题补做（不进台账卡片、不建复习计划） */
  source?: 'ocr' | 'copy'
  /** 复制错题指向的原批改 task_id */
  copied_from?: string | null
  /** 多题子题 id（q1/q2…） */
  sub_id?: string | null
  /** 题型（单题旧记录可为空） */
  question_type?: string | null
  /** steps=常规分步批改；direct=直接答案解析（预留，默认不写入） */
  grading_mode?: 'steps' | 'direct'
  /** 用户手动标记的错误步骤序号（AI 步骤 1…N，即 node_id 数字号）；不参与判分 */
  wrong_steps?: number[]
}

export interface NoteRec {
  grade_task_id: string
  owner_id: string
  note: string
  updated_at: string
}

export interface LocateRec {
  confirm_id: string
  owner_id: string
  result: LocateResult
  created_at: string
}

export interface RecordSummary {
  task_id: string
  created_at: string
  overall: string
  primary_label: string | null
  first_error_step: number | null
  question_id: string | null
  method: string
  stem_snippet: string
  source_type: string
}

/* ------------------------------ V4 增量记录类型 ----------------------------- */

export interface ReviewScheduleRec {
  grade_task_id: string
  owner_id: string
  question_id: string | null
  stage: number
  due_at: string
  last_reviewed_at: string | null
  review_count: number
  status: string
  created_at: string
}

export interface ReviewAttemptRec {
  attempt_id: string
  owner_id: string
  grade_task_id: string
  image_id: string | null
  confirm_id: string | null
  node_judgement: { node_id: string; verdict: string; evidence: string; judge_mode?: string }[]
  overall: string
  stage_before: number | null
  stage_after: number | null
  created_at: string
}

export interface FeynmanSessionRec {
  session_id: string
  owner_id: string
  grade_task_id: string
  question_id: string | null
  template_version: string
  state: 'pending' | 'reviewing' | 'mastered'
  rounds_planned: number
  rounds_done: number
  mastery_confidence: number | null
  mastery_probability: number | null
  memorized_recitation: boolean
  patched: boolean
  created_at: string
  finished_at: string | null
}

export interface FeynmanRoundRec {
  round_id: string
  session_id: string
  idx: number
  q_text: string
  q_template_id: string | null
  a_text: string | null
  input_mode: 'text' | 'voice' | null
  /** 学生复做的解题过程照片（仅存档对照，不参与本轮评分；旧记录缺省为 null） */
  image_id?: string | null
  round_kind: 'ask' | 'reask'
  reask_of: string | null
  probe_type: string | null
  jargon_flag: boolean
  score: { concept: number; condition: number; causality: number; completeness: number } | null
  verdict: string | null
  effective_verdict: string | null
  gap: string | null
  created_at: string
}

export interface ReviewStateRec {
  owner_id: string
  scope: 'question' | 'node'
  target_id: string
  state: 'pending' | 'reviewing' | 'mastered'
  mastery_confidence: number | null
  consecutive_fail: number
  memorized_flag: boolean
  updated_at: string
}

/** 题级标准解（按 question_id 归并，保证同一道题每次判分标准一致） */
export interface QuestionSolutionRec {
  question_id: string
  stem: string
  method: string
  answer: string
  nodes: unknown[]
  derivation: { text: string; latex: string | null }[]
  updated_at: string
}

export interface PdfRecordRec {
  pdf_id: string
  owner_id: string
  kind: 'single' | 'bundle'
  scope: string[]
  status: string
  url: string | null
  pages: number | null
  bytes: number | null
  content_hash: string | null
  template_version: string
  render_version: string
  data_version: number
  generated_at: string
  error: string | null
}

export interface BatchRec {
  batch_id: string
  owner_id: string
  source_type: 'pdf' | 'images'
  page_count: number
  status: string
  payload: any
  created_at: string
}

export interface BatchCandidateRec {
  cand_id: string
  batch_id: string
  owner_id: string
  page_idx: number
  bbox: [number, number, number, number]
  question_no: string | null
  stem_text: string
  stem_hash: string
  dup_of: string | null
  ocr_conf: number
  kg: string[]
  state: 'pending' | 'accepted' | 'skipped' | 'merged'
  question_id: string | null
  created_at: string
}

/* ---------------------------- 下一迭代：公共题池 ---------------------------- */

/** 用户题目写回题库（全站共享；owner_id 仅作贡献者留痕，不做可见性隔离） */
export interface UserQuestionRec {
  uq_id: string
  /** 首个提交者；继续被命中不再改主 */
  owner_id: string
  question_id: string | null
  stem: string
  stem_plain: string
  /** sha256(normText(stem_plain))，完全相同判定用 */
  stem_hash: string
  knowledge_points: string[]
  standard_solution: { method: string; nodes: any[]; answer: string }
  full_derivation: { text: string; latex: string | null }[]
  source: { type: 'user_submitted'; url: string | null; license_note: string }
  hit_count: number
  created_at: string
}

/** 复制错题的一次补做记录（归属原题，不新增错题卡片） */
export interface CopyAttemptRec {
  copy_id: string
  owner_id: string
  /** 原批改 task_id */
  grade_task_id: string
  question_id: string | null
  stem: string
  knowledge_points: string[]
  image_id: string | null
  steps_count: number
  grading: GradeResult | null
  created_at: string
}

/** 费曼追问：首次批改时生成并存入台账，仅服务端使用（不对用户展示原文） */
export interface FeynmanProbeRec {
  probe_id: string
  owner_id: string
  grade_task_id: string
  question_id: string | null
  probe_text: string
  target_error: string
  key_idea: string
  difficulty: 1 | 2 | 3
  probe_type: string
  source: 'ai' | 'template'
  template_id: string | null
  created_at: string
  /** T2：来源——首次批改定向生成（grade）还是识别期探针池补足（pool） */
  origin?: 'grade' | 'pool'
  pool_probe_id?: string | null
  /** Q1：被标错步作为追问靶点时，记录的 AI 步骤序号（1…N）；无标记/普通探针为空 */
  target_step?: number | null
}

/** T2：题目级费曼探针池（识别期预生成，不依赖具体错因；原文只服务端可见） */
export interface FeynmanProbePoolRec {
  pool_id: string
  owner_id: string
  recognition_task_id: string
  stem_hash: string
  question_id: string | null
  probe_text: string
  target_error: string
  key_idea: string
  difficulty: 1 | 2 | 3
  probe_type: string
  source: 'ai' | 'template'
  created_at: string
}

/** T3/T4：类似题推荐缓存（按 grade_task_id 归属，TTL 由 expires_at 控制） */
export interface SimilarRecommendationRec {
  grade_task_id: string
  owner_id: string
  question_id: string | null
  knowledge_points: string[]
  topic: string | null
  bank_result: unknown
  online_result: unknown | null
  fallback: unknown | null
  created_at: string
  expires_at: string
  /** 在线失败缓存截止时间（5 分钟内不重试） */
  online_failed_until?: string | null
}

const USERNAME_ALLOWED = /[^A-Za-z0-9_\u4e00-\u9fa5]/g

function deriveLegacyUsername(u: { user_id?: string; email?: string }, used: Set<string>): string {
  const email = String(u.email ?? '').trim()
  const special = u.user_id === 'u_demo' || email.toLowerCase() === 'demo@cuoti.local'
  let base = special
    ? 'demo123'
    : (email.includes('@') ? email.split('@')[0] : email).replace(USERNAME_ALLOWED, '').slice(0, 15) || `user_${String(u.user_id ?? '').slice(-6)}`
  if (!base) base = `user_${String(u.user_id ?? '').slice(-6)}`
  let candidate = base
  let n = 2
  while (used.has(candidate.toLowerCase())) {
    const suffix = String(n++)
    candidate = `${base.slice(0, Math.max(1, 15 - suffix.length))}${suffix}`
  }
  return candidate
}

/* --------------------------------- 数据库 --------------------------------- */

class Repo {
  private file: string
  private data: any
  private depth = 0
  /** 有未落盘的改动 */
  private dirty = false
  /** 已排队一次 setImmediate 合并写 */
  private scheduled = false
  /** 正在写盘 */
  private writing = false
  /** 连续写失败，对外应返回 503 */
  private failing = false
  private retryDelay = 100
  private retryTimer: NodeJS.Timeout | null = null
  private stopped = false
  private lockFile: string
  /** 备注专用追加日志：小写入立即落盘，整库快照后台合并 */
  private journalFile: string

  constructor() {
    ensureDirs()
    this.file = path.join(env.dataDir, 'db.json')
    this.lockFile = path.join(env.dataDir, '.instance.lock')
    this.journalFile = path.join(env.dataDir, 'notes.journal')
    this.acquireLock()
    this.data = this.load()
    this.replayJournal()
    this.migrateUsernames()
  }

  /**
   * 旧数据迁移：为没有 username 的历史用户（原邮箱注册）派生账户名。
   * 规则：演示账号 → demo123；其他 → 邮箱 @ 前部分（清洗为允许字符，重名追加数字后缀）。
   */
  private migrateUsernames() {
    const users: UserRec[] = Array.isArray(this.data.users) ? this.data.users : []
    const used = new Set<string>()
    for (const u of users) if (typeof u.username === 'string' && u.username.trim()) used.add(u.username.trim().toLowerCase())
    let changed = false
    for (const u of users) {
      if (typeof u.username === 'string' && u.username.trim()) continue
      u.username = deriveLegacyUsername(u, used)
      used.add(u.username.toLowerCase())
      changed = true
    }
    if (changed) this.tx(() => {})
  }

  /** 单实例进程锁：同一 DATA_DIR 只允许一个进程（BUG-06） */
  private acquireLock() {
    if (fs.existsSync(this.lockFile)) {
      const pid = Number(fs.readFileSync(this.lockFile, 'utf8').trim())
      let alive = false
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try {
          process.kill(pid, 0)
          alive = true
        } catch {
          alive = false
        }
      }
      if (alive) {
        throw new Error(
          `数据目录已被进程 ${pid} 占用（${this.lockFile}）。同一 DATA_DIR 只允许单实例运行；如确认该进程已退出，请删除锁文件后重试。`,
        )
      }
      fs.rmSync(this.lockFile, { force: true })
    }
    fs.writeFileSync(this.lockFile, String(process.pid))
    process.once('exit', () => {
      try {
        const holder = Number(fs.readFileSync(this.lockFile, 'utf8').trim())
        if (holder === process.pid) fs.rmSync(this.lockFile, { force: true })
      } catch {
        /* 忽略 */
      }
    })
  }

  private empty() {
    return {
      version: 1,
      users: [],
      profiles: [],
      images: [],
      tasks: [],
      recognitions: [],
      confirmations: [],
      locates: [],
      gradings: [],
      notes: [],
      review_schedules: [],
      review_attempts: [],
      feynman_sessions: [],
      feynman_rounds: [],
      review_states: [],
      pdf_records: [],
      question_solutions: [],
      batches: [],
      batch_candidates: [],
      user_questions: [],
      copy_attempts: [],
      feynman_probes: [],
      direct_answers: [],
      feynman_probe_pool: [],
      similar_recommendations: [],
    }
  }

  private load(): any {
    if (!fs.existsSync(this.file)) return this.empty()
    const raw = fs.readFileSync(this.file, 'utf8')
    try {
      return { ...this.empty(), ...JSON.parse(raw) }
    } catch {
      throw new Error(`数据文件损坏，拒绝覆盖：${this.file}`)
    }
  }

  /** 一次业务操作一个写入批次：内存变更合并后异步落盘，同一事件循环只写一次 */
  private tx<T>(fn: () => T): T {
    if (this.failing) {
      throw new ApiError(503, 'STORAGE_BUSY', '存储写入失败，正在重试', '请检查数据目录权限与磁盘空间后重试')
    }
    this.depth++
    try {
      return fn()
    } finally {
      this.depth--
      if (this.depth === 0) this.markDirty()
    }
  }

  private markDirty() {
    this.dirty = true
    if (this.scheduled || this.stopped) return
    this.scheduled = true
    setImmediate(() => {
      this.scheduled = false
      void this.flushAsync()
    })
  }

  /** 异步落盘：临时文件 + 原子改名；失败保留 dirty 并指数退避重试 */
  private async flushAsync(): Promise<void> {
    if (this.writing || !this.dirty || this.stopped) return
    this.writing = true
    this.dirty = false
    try {
      await this.writeSnapshot()
      this.failing = false
      this.retryDelay = 100
    } catch (e) {
      this.dirty = true
      this.failing = true
      logger.error({ err: e, file: this.file }, 'db flush failed, will retry')
      this.scheduleRetry()
    } finally {
      this.writing = false
      if (this.dirty && !this.failing) this.markDirty()
    }
  }

  private scheduleRetry() {
    if (this.retryTimer) return
    const delay = this.retryDelay
    this.retryDelay = Math.min(this.retryDelay * 2, 5000)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.flushAsync()
    }, delay)
    this.retryTimer.unref?.()
  }

  private async writeSnapshot(): Promise<void> {
    const journalSize = fs.existsSync(this.journalFile) ? fs.statSync(this.journalFile).size : 0
    const json = JSON.stringify(this.data)
    const tmp = `${this.file}.tmp`
    await fsp.writeFile(tmp, json)
    if (fs.existsSync(this.file)) {
      try {
        await fsp.copyFile(this.file, `${this.file}.bak`)
      } catch {
        /* 备份失败不阻塞主写入 */
      }
    }
    await fsp.rename(tmp, this.file)
    // 快照已包含日志里的全部备注；期间没有新增才截断，避免丢掉并发写入
    try {
      const nowSize = fs.existsSync(this.journalFile) ? fs.statSync(this.journalFile).size : 0
      if (nowSize === journalSize && nowSize > 0) fs.truncateSync(this.journalFile, 0)
    } catch {
      /* 截断失败不影响主流程，下次快照会再处理 */
    }
  }

  /** 启动时重放备注日志：崩溃后最多丢最后一条未落盘的备注 */
  private replayJournal() {
    if (!fs.existsSync(this.journalFile)) return
    const lines = fs.readFileSync(this.journalFile, 'utf8').split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const e = JSON.parse(line)
        if (e?.t !== 'note') continue
        const cur = this.data.notes.find((n: any) => n.grade_task_id === e.grade_task_id)
        if (cur) Object.assign(cur, { owner_id: e.owner_id, note: e.note, updated_at: e.at })
        else this.data.notes.push({ grade_task_id: e.grade_task_id, owner_id: e.owner_id, note: e.note, updated_at: e.at })
      } catch {
        /* 跳过损坏行 */
      }
    }
    if (lines.length) {
      try {
        this.flushSync()
        fs.truncateSync(this.journalFile, 0)
      } catch {
        /* 留待下次 */
      }
    }
  }

  /** 等待当前批次落盘；失败抛 503。用于必须确认耐久性的写接口 */
  async settle(): Promise<void> {
    if (this.failing) {
      throw new ApiError(503, 'STORAGE_BUSY', '存储写入失败，已保留待重试数据', '请检查数据目录权限与磁盘空间')
    }
    if (this.writing) {
      const deadline = Date.now() + 3000
      while (this.writing && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5))
      }
    } else if (this.dirty) {
      await this.flushAsync()
    }
    if (this.failing) {
      throw new ApiError(503, 'STORAGE_BUSY', '存储写入失败，已保留待重试数据', '请检查数据目录权限与磁盘空间')
    }
  }

  /** 同步落盘，仅用于进程退出 */
  private flushSync() {
    const json = JSON.stringify(this.data)
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, json)
    if (fs.existsSync(this.file)) {
      try {
        fs.copyFileSync(this.file, `${this.file}.bak`)
      } catch {
        /* 忽略 */
      }
    }
    fs.renameSync(tmp, this.file)
    this.dirty = false
  }

  close() {
    this.stopped = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    try {
      this.flushSync()
    } catch (e) {
      logger.error({ err: e }, 'final flush failed')
    }
  }

  private byId(list: any[], key: string, id: string) {
    return list.find((r) => r[key] === id)
  }

  /* -------------------------------- 用户 -------------------------------- */

  seedDemoUser(): UserRec {
    const existing = this.findUserByUsername('demo123')
    if (existing) return existing
    return this.createUser({
      username: 'demo123',
      display_name: '演示同学',
      password: 'demo1234',
      user_id: 'u_demo',
    })
  }

  /** 按账户名查找（忽略大小写与首尾空白） */
  findUserByUsername(username: string): UserRec | undefined {
    const key = String(username ?? '').trim().toLowerCase()
    if (!key) return undefined
    return this.data.users.find((u: UserRec) => String(u.username ?? '').trim().toLowerCase() === key)
  }

  /** 账户名是否已被占用（忽略大小写） */
  usernameTaken(username: string): boolean {
    return Boolean(this.findUserByUsername(username))
  }

  /** 历史兼容：旧邮箱匹配（仅用于旧账号登录兜底，不再作为注册/登录入口） */
  findUserByEmail(email: string): UserRec | undefined {
    const key = String(email ?? '').trim().toLowerCase()
    if (!key) return undefined
    return this.data.users.find((u: UserRec) => String(u.email ?? '').trim().toLowerCase() === key)
  }

  findUserById(id: string): UserRec | undefined {
    return this.byId(this.data.users, 'user_id', id)
  }

  createUser(input: { username: string; display_name?: string; password: string; user_id?: string }): UserRec {
    const salt = crypto.randomBytes(16).toString('hex')
    const uname = input.username.trim()
    const rec: UserRec = {
      user_id: input.user_id ?? `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`,
      username: uname,
      display_name: (input.display_name ?? '').trim() || uname,
      password_hash: hashPassword(input.password, salt),
      password_salt: salt,
      created_at: nowIso(),
    }
    this.tx(() => this.data.users.push(rec))
    return rec
  }

  countUsers(): number {
    return this.data.users.length
  }

  /* ----------------------------- 令牌与设备 ----------------------------- */

  tokenVersion(user_id: string): number {
    return Number(this.findUserById(user_id)?.token_version ?? 0)
  }

  /** 递增版本：退出登录 / 强制下线，已签发的 access 与 refresh 立即失效 */
  bumpTokenVersion(user_id: string): number {
    const u = this.findUserById(user_id)
    if (!u) return 0
    const next = Number(u.token_version ?? 0) + 1
    this.tx(() => {
      u.token_version = next
      u.refresh_jti = null
    })
    return next
  }

  setRefreshJti(user_id: string, hash: string | null) {
    const u = this.findUserById(user_id)
    if (!u) return
    this.tx(() => {
      u.refresh_jti = hash
    })
  }

  getRefreshJti(user_id: string): string | null {
    return this.findUserById(user_id)?.refresh_jti ?? null
  }

  /** 多设备：追加一条 refresh（超过 10 条淘汰最旧） */
  addRefreshJti(user_id: string, hash: string) {
    const u = this.findUserById(user_id)
    if (!u) return
    this.tx(() => {
      const list = Array.isArray(u.refresh_jtis) ? u.refresh_jtis.filter((x) => x.hash !== hash) : []
      list.push({ hash, created_at: nowIso() })
      u.refresh_jtis = list.slice(-10)
      // 兼容旧字段与旧校验逻辑：保留最近一条
      u.refresh_jti = hash
    })
  }

  /** 校验 refresh：命中多设备列表或旧单值字段都算有效 */
  hasRefreshJti(user_id: string, hash: string): boolean {
    const u = this.findUserById(user_id)
    if (!u) return false
    if (Array.isArray(u.refresh_jtis) && u.refresh_jtis.some((x) => x.hash === hash)) return true
    return (u.refresh_jti ?? null) === hash
  }

  /** 登出单个设备：只移除该 refresh，其它设备继续可用 */
  removeRefreshJti(user_id: string, hash: string) {
    const u = this.findUserById(user_id)
    if (!u) return
    this.tx(() => {
      if (Array.isArray(u.refresh_jtis)) u.refresh_jtis = u.refresh_jtis.filter((x) => x.hash !== hash)
      if ((u.refresh_jti ?? null) === hash) {
        u.refresh_jti = u.refresh_jtis?.length ? u.refresh_jtis[u.refresh_jtis.length - 1].hash : null
      }
    })
  }

  clearRefreshJtis(user_id: string) {
    const u = this.findUserById(user_id)
    if (!u) return
    this.tx(() => {
      u.refresh_jtis = []
      u.refresh_jti = null
    })
  }

  /* ------------------------------ 用户协议同意 ------------------------------ */

  getConsent(user_id: string): { version: string | null; at: string | null } {
    const u = this.findUserById(user_id)
    return { version: u?.consent_terms_version ?? null, at: u?.consented_at ?? null }
  }

  setConsent(user_id: string, version: string) {
    const u = this.findUserById(user_id)
    if (!u) return
    this.tx(() => {
      u.consent_terms_version = version
      u.consented_at = nowIso()
    })
  }

  findUserByEmailInsensitive(email: string): UserRec | undefined {
    return this.findUserByEmail(email)
  }

  /* ------------------------------ 学习档案 ------------------------------ */

  /** 惰性确保默认档案：owner_id = profile_id = account_id（旧数据零迁移） */
  ensureDefaultProfile(account: { user_id: string; username?: string; display_name?: string }): LearnerProfileRec {
    const existing = this.findDefaultProfile(account.user_id)
    if (existing) return existing
    const now = nowIso()
    const name = (String(account.display_name ?? '').trim() || String(account.username ?? '').trim() || '我的学习档案').slice(0, 20)
    const rec: LearnerProfileRec = {
      profile_id: account.user_id,
      account_id: account.user_id,
      owner_id: account.user_id,
      name,
      is_default: true,
      created_at: now,
      updated_at: now,
      archived_at: null,
    }
    this.tx(() => {
      this.data.profiles.push(rec)
      const u = this.findUserById(account.user_id)
      if (u) u.default_profile_id = rec.profile_id
    })
    return rec
  }

  findDefaultProfile(account_id: string): LearnerProfileRec | undefined {
    const list: LearnerProfileRec[] = Array.isArray(this.data.profiles) ? this.data.profiles : []
    const found =
      list.find((p) => p.account_id === account_id && p.is_default && !p.archived_at) ??
      list.find((p) => p.account_id === account_id && p.profile_id === account_id && !p.archived_at)
    return found
  }

  getProfile(profile_id: string): LearnerProfileRec | undefined {
    const list: LearnerProfileRec[] = Array.isArray(this.data.profiles) ? this.data.profiles : []
    return list.find((p) => p.profile_id === profile_id)
  }

  listProfiles(account_id: string, includeArchived = false): LearnerProfileRec[] {
    const list: LearnerProfileRec[] = Array.isArray(this.data.profiles) ? this.data.profiles : []
    return list
      .filter((p) => p.account_id === account_id && (includeArchived || !p.archived_at))
      .sort((a, b) => {
        if (a.is_default !== b.is_default) return a.is_default ? -1 : 1
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1
        return a.profile_id < b.profile_id ? -1 : a.profile_id > b.profile_id ? 1 : 0
      })
  }

  countActiveProfiles(account_id: string): number {
    return this.listProfiles(account_id, false).length
  }

  insertProfile(rec: LearnerProfileRec) {
    this.tx(() => {
      this.data.profiles.push({ ...rec })
    })
  }

  updateProfile(
    profile_id: string,
    patch: Partial<Pick<LearnerProfileRec, 'name' | 'archived_at' | 'updated_at' | 'is_default'>>,
  ): LearnerProfileRec | undefined {
    const cur = this.getProfile(profile_id)
    if (!cur) return undefined
    this.tx(() => {
      Object.assign(cur, patch)
    })
    return cur
  }

  setDefaultProfileId(account_id: string, profile_id: string) {
    const u = this.findUserById(account_id)
    if (!u) return
    this.tx(() => {
      u.default_profile_id = profile_id
    })
  }

  /** 旧邮箱账号迁出账户名 */
  static deriveLegacyUsername(u: { user_id?: string; email?: string }, used: Set<string>): string {
    return deriveLegacyUsername(u, used)
  }

  /* -------------------------------- 图片 -------------------------------- */

  insertImage(rec: ImageRec) {
    this.tx(() => {
      const i = this.data.images.findIndex((r: ImageRec) => r.image_id === rec.image_id)
      if (i >= 0) this.data.images[i] = { ...rec }
      else this.data.images.push({ ...rec })
    })
  }

  getImage(image_id: string): ImageRec | undefined {
    return this.byId(this.data.images, 'image_id', image_id)
  }

  getImageOwned(image_id: string, owner_id: string): ImageRec | undefined {
    return this.data.images.find((r: ImageRec) => r.image_id === image_id && r.owner_id === owner_id)
  }

  findDuplicate(owner_id: string, sha256: string, phash: string | null, sample_id: string | null): ImageRec | undefined {
    const sampleKey = sample_id ?? ''
    const same = this.data.images
      .filter((r: ImageRec) => r.owner_id === owner_id && (r.sample_id ?? '') === sampleKey)
      .sort((a: ImageRec, b: ImageRec) => b.created_at.localeCompare(a.created_at))
    const exact = same.find((r: ImageRec) => r.sha256 === sha256)
    if (exact) return exact
    if (!phash) return undefined
    for (const row of same.filter((r: ImageRec) => r.phash).slice(0, 50)) {
      if (phashDistance(row.phash!, phash) <= 5) return row
    }
    return undefined
  }

  setImageExamFlag(image_id: string, owner_id: string, flag: boolean) {
    this.tx(() => {
      const rec = this.data.images.find((r: ImageRec) => r.image_id === image_id && r.owner_id === owner_id)
      if (rec) rec.is_exam_question = flag
    })
  }

  /* -------------------------------- 任务 -------------------------------- */

  upsertTask(t: TaskState) {
    this.tx(() => {
      const cur = this.byId(this.data.tasks, 'task_id', t.task_id)
      if (cur) {
        Object.assign(cur, {
          status: t.status,
          stage: t.stage,
          progress: t.progress,
          error: t.error ?? null,
          usage: t.usage,
          updated_at: t.updated_at,
        })
      } else {
        this.data.tasks.push({ ...t, error: t.error ?? null })
      }
    })
  }

  /** 进度更新只改内存，不触发落盘；任务结束（succeeded/failed）再走 upsertTask */
  upsertTaskProgress(t: TaskState) {
    const cur = this.byId(this.data.tasks, 'task_id', t.task_id)
    if (!cur) return
    Object.assign(cur, {
      status: t.status,
      stage: t.stage,
      progress: t.progress,
      error: t.error ?? null,
      usage: t.usage,
      updated_at: t.updated_at,
    })
  }

  getTask(task_id: string): TaskState | undefined {
    const r = this.byId(this.data.tasks, 'task_id', task_id)
    return r ? ({ ...r } as TaskState) : undefined
  }

  /* ------------------------------- 识别结果 ------------------------------- */

  insertRecognition(rec: RecognitionRec) {
    this.tx(() => {
      const i = this.data.recognitions.findIndex((r: RecognitionRec) => r.task_id === rec.task_id)
      if (i >= 0) this.data.recognitions[i] = { ...rec }
      else this.data.recognitions.push({ ...rec })
    })
  }

  getRecognition(task_id: string): RecognitionRec | undefined {
    return this.byId(this.data.recognitions, 'task_id', task_id)
  }

  /* ------------------------------ ConfirmedSolution ------------------------------ */

  insertConfirmation(sol: ConfirmedSolution) {
    this.tx(() => {
      const i = this.data.confirmations.findIndex((r: ConfirmedSolution) => r.confirm_id === sol.confirm_id)
      if (i >= 0) this.data.confirmations[i] = { ...sol }
      else this.data.confirmations.push({ ...sol })
    })
  }

  getConfirmation(confirm_id: string): ConfirmedSolution | undefined {
    return this.byId(this.data.confirmations, 'confirm_id', confirm_id)
  }

  listConfirmationsByTask(task_id: string): ConfirmedSolution[] {
    return this.data.confirmations
      .filter((r: ConfirmedSolution) => r.task_id === task_id)
      .sort((a: ConfirmedSolution, b: ConfirmedSolution) => a.version - b.version)
  }

  /* --------------------------------- 定位 --------------------------------- */

  insertLocate(rec: LocateRec) {
    this.tx(() => {
      const i = this.data.locates.findIndex((r: LocateRec) => r.confirm_id === rec.confirm_id)
      if (i >= 0) this.data.locates[i] = { ...rec }
      else this.data.locates.push({ ...rec })
    })
  }

  getLocate(confirm_id: string): LocateResult | undefined {
    const r = this.byId(this.data.locates, 'confirm_id', confirm_id)
    return r?.result
  }

  /* --------------------------------- 批改 --------------------------------- */

  insertGrading(rec: GradingRec, stemSnippet: string) {
    const r = rec.result
    const row = {
      task_id: rec.task_id,
      confirm_id: rec.confirm_id,
      owner_id: rec.owner_id,
      overall: r.overall,
      primary_label: r.error_localization.primary_label,
      first_error_step: r.error_localization.first_error_step,
      question_id: r.provenance.question_id,
      method: r.method,
      stem_snippet: stemSnippet,
      source_type: r.provenance.source_type,
      result: r,
      derivation: rec.derivation,
      created_at: rec.created_at,
      source: rec.source ?? 'ocr',
      copied_from: rec.copied_from ?? null,
      sub_id: rec.sub_id ?? null,
      question_type: rec.question_type ?? null,
      knowledge_points: rec.knowledge_points ?? [],
      grading_mode: rec.grading_mode ?? 'steps',
      wrong_steps: Array.isArray(rec.wrong_steps) ? [...rec.wrong_steps] : [],
    }
    this.tx(() => {
      const i = this.data.gradings.findIndex((g: any) => g.task_id === rec.task_id)
      if (i >= 0) this.data.gradings[i] = row
      else this.data.gradings.push(row)
    })
  }

  countGradings(owner_id: string, opts: { labels?: string[]; overall?: string } = {}): number {
    return this.data.gradings
      .filter((r: any) => r.owner_id === owner_id && (r.source ?? 'ocr') !== 'copy')
      .filter((r: any) => (opts.labels?.length ? opts.labels.includes(r.primary_label) : true))
      .filter((r: any) => (opts.overall ? r.overall === opts.overall : true)).length
  }

  private gradingView(r: any): GradingRec {
    return {
      task_id: r.task_id,
      confirm_id: r.confirm_id,
      owner_id: r.owner_id,
      result: r.result,
      derivation: r.derivation,
      created_at: r.created_at,
      knowledge_points: r.knowledge_points ?? [],
      source: r.source ?? 'ocr',
      copied_from: r.copied_from ?? null,
      sub_id: r.sub_id ?? null,
      question_type: r.question_type ?? null,
      grading_mode: r.grading_mode ?? 'steps',
      // 旧数据无此字段时按空数组处理
      wrong_steps: Array.isArray(r.wrong_steps) ? r.wrong_steps : [],
    }
  }

  getGrading(task_id: string): GradingRec | undefined {
    const r = this.byId(this.data.gradings, 'task_id', task_id)
    return r ? this.gradingView(r) : undefined
  }

  findGradingByConfirm(confirm_id: string, owner_id: string): GradingRec | undefined {
    const r = this.data.gradings.find((g: any) => g.confirm_id === confirm_id && g.owner_id === owner_id)
    return r ? this.gradingView(r) : undefined
  }

  /** 写入错误步骤标记（仅展示状态，不改 result / 判分字段） */
  setWrongSteps(task_id: string, owner_id: string, wrong_steps: number[]): GradingRec | undefined {
    const row = this.data.gradings.find((g: any) => g.task_id === task_id && g.owner_id === owner_id)
    if (!row) return undefined
    this.tx(() => {
      row.wrong_steps = [...wrong_steps]
    })
    return this.getGrading(task_id)
  }

  listGradings(owner_id: string, opts: { labels?: string[]; overall?: string; limit?: number; offset?: number } = {}): RecordSummary[] {
    const limit = Math.min(10000, opts.limit ?? 50)
    const offset = Math.max(0, opts.offset ?? 0)
    return this.data.gradings
      .filter((r: any) => r.owner_id === owner_id && (r.source ?? 'ocr') !== 'copy')
      .filter((r: any) => (opts.labels?.length ? opts.labels.includes(r.primary_label) : true))
      .filter((r: any) => (opts.overall ? r.overall === opts.overall : true))
      .sort((a: any, b: any) => b.created_at.localeCompare(a.created_at))
      .slice(offset, offset + limit)
      .map((r: any) => ({
        task_id: r.task_id,
        created_at: r.created_at,
        overall: r.overall,
        primary_label: r.primary_label,
        first_error_step: r.first_error_step,
        question_id: r.question_id,
        method: r.method,
        stem_snippet: r.stem_snippet,
        source_type: r.source_type,
      }))
  }

  labelCounts(owner_id: string): { label: string; count: number }[] {
    const map = new Map<string, number>()
    for (const r of this.data.gradings) {
      if (r.owner_id !== owner_id || !r.primary_label || (r.source ?? 'ocr') === 'copy') continue
      map.set(r.primary_label, (map.get(r.primary_label) ?? 0) + 1)
    }
    return [...map.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count)
  }

  overallCounts(owner_id: string): { overall: string; count: number }[] {
    const map = new Map<string, number>()
    for (const r of this.data.gradings) {
      if (r.owner_id !== owner_id || (r.source ?? 'ocr') === 'copy') continue
      map.set(r.overall, (map.get(r.overall) ?? 0) + 1)
    }
    return [...map.entries()].map(([overall, count]) => ({ overall, count }))
  }

  /* --------------------------------- 备注 --------------------------------- */

  getNote(grade_task_id: string): NoteRec | undefined {
    return this.byId(this.data.notes, 'grade_task_id', grade_task_id)
  }

  upsertNote(grade_task_id: string, owner_id: string, note: string) {
    // 先落小日志：单条 <1ms，保证接口返回即耐久；整库快照由后台合并
    const at = nowIso()
    try {
      fs.appendFileSync(this.journalFile, JSON.stringify({ t: 'note', grade_task_id, owner_id, note, at }) + '\n')
    } catch (e) {
      logger.error({ err: e }, 'note journal append failed')
      throw new ApiError(503, 'STORAGE_BUSY', '存储写入失败，请稍后重试', '请检查数据目录权限与磁盘空间')
    }
    this.tx(() => {
      const cur = this.byId(this.data.notes, 'grade_task_id', grade_task_id)
      if (cur) Object.assign(cur, { owner_id, note, updated_at: nowIso() })
      else this.data.notes.push({ grade_task_id, owner_id, note, updated_at: nowIso() })
    })
  }

  /* ============================ V4：复习调度 ============================ */

  ensureSchedule(grade_task_id: string, owner_id: string, question_id: string | null, dueAt?: string) {
    const due = dueAt ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString()
    this.tx(() => {
      if (this.byId(this.data.review_schedules, 'grade_task_id', grade_task_id)) return
      this.data.review_schedules.push({
        grade_task_id,
        owner_id,
        question_id,
        stage: 0,
        due_at: due,
        last_reviewed_at: null,
        review_count: 0,
        status: 'pending',
        created_at: nowIso(),
      })
    })
  }

  getSchedule(grade_task_id: string): ReviewScheduleRec | undefined {
    return this.byId(this.data.review_schedules, 'grade_task_id', grade_task_id)
  }

  listDueSchedules(owner_id: string, beforeIso: string): ReviewScheduleRec[] {
    return this.data.review_schedules
      .filter((r: ReviewScheduleRec) => r.owner_id === owner_id && r.due_at <= beforeIso && r.status !== 'paused')
      .sort((a: ReviewScheduleRec, b: ReviewScheduleRec) => a.due_at.localeCompare(b.due_at))
      .slice(0, 200)
  }

  /** 本人全部复习计划（导出用，不限到期） */
  listSchedules(owner_id: string): ReviewScheduleRec[] {
    return this.data.review_schedules
      .filter((r: ReviewScheduleRec) => r.owner_id === owner_id)
      .sort((a: ReviewScheduleRec, b: ReviewScheduleRec) => a.due_at.localeCompare(b.due_at))
  }

  advanceSchedule(grade_task_id: string, passed: boolean, intervals: number[]) {
    const cur = this.getSchedule(grade_task_id)
    if (!cur) return
    const stage = passed ? Math.min(cur.stage + 1, intervals.length - 1) : 0
    const due = new Date(Date.now() + intervals[stage] * 24 * 3600 * 1000).toISOString()
    this.tx(() => {
      Object.assign(cur, { stage, due_at: due, last_reviewed_at: nowIso(), review_count: cur.review_count + 1 })
    })
  }

  insertAttempt(rec: ReviewAttemptRec) {
    this.tx(() => this.data.review_attempts.push({ ...rec }))
  }

  listAttempts(owner_id: string, grade_task_id: string): ReviewAttemptRec[] {
    return this.data.review_attempts
      .filter((r: ReviewAttemptRec) => r.owner_id === owner_id && r.grade_task_id === grade_task_id)
      .sort((a: ReviewAttemptRec, b: ReviewAttemptRec) => b.created_at.localeCompare(a.created_at))
  }

  /* ============================ V4：费曼追问 ============================ */

  insertSession(s: FeynmanSessionRec) {
    this.tx(() => this.data.feynman_sessions.push({ ...s }))
  }

  updateSession(session_id: string, patch: Partial<FeynmanSessionRec>) {
    const cur = this.byId(this.data.feynman_sessions, 'session_id', session_id)
    if (!cur) return
    this.tx(() => Object.assign(cur, patch))
  }

  getSession(session_id: string): FeynmanSessionRec | undefined {
    return this.byId(this.data.feynman_sessions, 'session_id', session_id)
  }

  listSessions(owner_id: string, grade_task_id?: string): FeynmanSessionRec[] {
    const rows = this.data.feynman_sessions
      .filter((r: FeynmanSessionRec) => r.owner_id === owner_id && (grade_task_id ? r.grade_task_id === grade_task_id : true))
      .sort((a: FeynmanSessionRec, b: FeynmanSessionRec) => b.created_at.localeCompare(a.created_at))
    return grade_task_id ? rows : rows.slice(0, 100)
  }

  insertRound(r: FeynmanRoundRec) {
    this.tx(() => this.data.feynman_rounds.push({ ...r }))
  }

  updateRound(round_id: string, patch: Partial<FeynmanRoundRec>) {
    const cur = this.byId(this.data.feynman_rounds, 'round_id', round_id)
    if (!cur) return
    this.tx(() => Object.assign(cur, patch))
  }

  listRounds(session_id: string): FeynmanRoundRec[] {
    return this.data.feynman_rounds
      .filter((r: FeynmanRoundRec) => r.session_id === session_id)
      .sort((a: FeynmanRoundRec, b: FeynmanRoundRec) => a.idx - b.idx)
  }

  /* ============================ V4：掌握状态 ============================ */

  upsertState(rec: ReviewStateRec) {
    this.tx(() => {
      const cur = this.data.review_states.find(
        (r: ReviewStateRec) => r.owner_id === rec.owner_id && r.scope === rec.scope && r.target_id === rec.target_id,
      )
      if (cur) Object.assign(cur, rec)
      else this.data.review_states.push({ ...rec })
    })
  }

  getState(owner_id: string, scope: string, target_id: string): ReviewStateRec | undefined {
    return this.data.review_states.find(
      (r: ReviewStateRec) => r.owner_id === owner_id && r.scope === scope && r.target_id === target_id,
    )
  }

  listStates(owner_id: string): ReviewStateRec[] {
    return this.data.review_states.filter((r: ReviewStateRec) => r.owner_id === owner_id)
  }

  /* ============================== V4：PDF ============================== */

  /** 题级标准解：同一 question_id 的解答只存一份，复做/再次上传都复用它 */
  upsertQuestionSolution(rec: QuestionSolutionRec) {
    this.tx(() => {
      const list = this.data.question_solutions
      const i = list.findIndex((r: QuestionSolutionRec) => r.question_id === rec.question_id)
      if (i >= 0) list[i] = { ...rec }
      else list.push({ ...rec })
    })
  }
  getQuestionSolution(questionId: string): QuestionSolutionRec | undefined {
    return this.byId(this.data.question_solutions, 'question_id', questionId)
  }
  insertPdf(rec: PdfRecordRec) {
    this.tx(() => {
      const i = this.data.pdf_records.findIndex((r: PdfRecordRec) => r.pdf_id === rec.pdf_id)
      if (i >= 0) this.data.pdf_records[i] = { ...rec }
      else this.data.pdf_records.push({ ...rec })
    })
  }

  getPdf(pdf_id: string, owner_id: string): PdfRecordRec | undefined {
    return this.data.pdf_records.find((r: PdfRecordRec) => r.pdf_id === pdf_id && r.owner_id === owner_id)
  }

  findPdfByHash(owner_id: string, content_hash: string): PdfRecordRec | undefined {
    return this.data.pdf_records
      .filter((r: PdfRecordRec) => r.owner_id === owner_id && r.content_hash === content_hash && r.status === 'ok')
      .sort((a: PdfRecordRec, b: PdfRecordRec) => b.generated_at.localeCompare(a.generated_at))[0]
  }

  listPdfs(owner_id: string): PdfRecordRec[] {
    return this.data.pdf_records
      .filter((r: PdfRecordRec) => r.owner_id === owner_id)
      .sort((a: PdfRecordRec, b: PdfRecordRec) => b.generated_at.localeCompare(a.generated_at))
      .slice(0, 50)
  }

  /* ============================= V4：批量导入 ============================= */

  insertBatch(b: BatchRec) {
    this.tx(() => this.data.batches.push({ ...b }))
  }

  updateBatch(batch_id: string, patch: { status?: string; payload?: any; page_count?: number }) {
    const cur = this.getBatch(batch_id, '')
    if (!cur) return
    this.tx(() => {
      cur.status = patch.status ?? cur.status
      cur.page_count = patch.page_count ?? cur.page_count
      cur.payload = patch.payload ?? cur.payload
    })
  }

  getBatch(batch_id: string, owner_id: string): BatchRec | undefined {
    return this.data.batches.find((r: BatchRec) => r.batch_id === batch_id && (owner_id ? r.owner_id === owner_id : true))
  }

  insertCandidate(c: BatchCandidateRec) {
    this.tx(() => this.data.batch_candidates.push({ ...c }))
  }

  listCandidates(batch_id: string): BatchCandidateRec[] {
    return this.data.batch_candidates
      .filter((r: BatchCandidateRec) => r.batch_id === batch_id)
      .sort((a: BatchCandidateRec, b: BatchCandidateRec) => a.page_idx - b.page_idx || a.created_at.localeCompare(b.created_at))
  }

  updateCandidate(cand_id: string, patch: Partial<BatchCandidateRec>) {
    const cur = this.byId(this.data.batch_candidates, 'cand_id', cand_id)
    if (!cur) return
    this.tx(() => Object.assign(cur, { state: patch.state ?? cur.state, question_id: patch.question_id ?? cur.question_id }))
  }

  /* =========================== 下一迭代：公共题池 =========================== */

  insertUserQuestion(rec: UserQuestionRec) {
    this.tx(() => {
      const i = this.data.user_questions.findIndex((r: UserQuestionRec) => r.uq_id === rec.uq_id)
      if (i >= 0) this.data.user_questions[i] = { ...rec }
      else this.data.user_questions.push({ ...rec })
    })
  }

  findUserQuestionByStemHash(stem_hash: string): UserQuestionRec | undefined {
    return this.data.user_questions.find((r: UserQuestionRec) => r.stem_hash === stem_hash)
  }

  listUserQuestions(): UserQuestionRec[] {
    return this.data.user_questions.slice()
  }

  bumpUserQuestionHit(uq_id: string) {
    const cur = this.data.user_questions.find((r: UserQuestionRec) => r.uq_id === uq_id)
    if (!cur) return
    this.tx(() => {
      cur.hit_count = Number(cur.hit_count ?? 0) + 1
    })
  }

  /* =========================== 下一迭代：复制错题 =========================== */

  insertCopyAttempt(rec: CopyAttemptRec) {
    this.tx(() => {
      const i = this.data.copy_attempts.findIndex((r: CopyAttemptRec) => r.copy_id === rec.copy_id)
      if (i >= 0) this.data.copy_attempts[i] = { ...rec }
      else this.data.copy_attempts.push({ ...rec })
    })
  }

  getCopyAttempt(copy_id: string): CopyAttemptRec | undefined {
    return this.byId(this.data.copy_attempts, 'copy_id', copy_id)
  }

  listCopyAttempts(owner_id: string, grade_task_id: string): CopyAttemptRec[] {
    return this.data.copy_attempts
      .filter((r: CopyAttemptRec) => r.owner_id === owner_id && r.grade_task_id === grade_task_id)
      .sort((a: CopyAttemptRec, b: CopyAttemptRec) => b.created_at.localeCompare(a.created_at))
  }

  /* ---------------- T2：题目级探针池 ---------------- */

  insertPoolProbe(rec: FeynmanProbePoolRec) {
    this.tx(() => this.data.feynman_probe_pool.push({ ...rec }))
  }

  listPoolProbes(owner_id: string, stem_hash: string): FeynmanProbePoolRec[] {
    return (this.data.feynman_probe_pool as FeynmanProbePoolRec[])
      .filter((r) => r.owner_id === owner_id && r.stem_hash === stem_hash)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.pool_id.localeCompare(b.pool_id))
  }

  listPoolProbesByTask(owner_id: string, recognition_task_id: string): FeynmanProbePoolRec[] {
    return (this.data.feynman_probe_pool as FeynmanProbePoolRec[])
      .filter((r) => r.owner_id === owner_id && r.recognition_task_id === recognition_task_id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.pool_id.localeCompare(b.pool_id))
  }

  hasPoolProbes(owner_id: string, stem_hash: string): boolean {
    return (this.data.feynman_probe_pool as FeynmanProbePoolRec[]).some((r) => r.owner_id === owner_id && r.stem_hash === stem_hash)
  }

  /* ---------------- T3/T4：类似题推荐缓存 ---------------- */

  getSimilarRec(grade_task_id: string): SimilarRecommendationRec | undefined {
    return (this.data.similar_recommendations as SimilarRecommendationRec[]).find((r) => r.grade_task_id === grade_task_id)
  }

  upsertSimilarRec(rec: SimilarRecommendationRec) {
    this.tx(() => {
      const list = this.data.similar_recommendations as SimilarRecommendationRec[]
      const i = list.findIndex((r) => r.grade_task_id === rec.grade_task_id)
      if (i >= 0) list[i] = { ...rec }
      else list.push({ ...rec })
    })
  }

  /* ========================= 下一迭代：费曼追问台账 ========================= */

  insertProbe(rec: FeynmanProbeRec) {
    this.tx(() => this.data.feynman_probes.push({ ...rec }))
  }

  listProbes(owner_id: string, grade_task_id: string): FeynmanProbeRec[] {
    return this.data.feynman_probes
      .filter((r: FeynmanProbeRec) => r.owner_id === owner_id && r.grade_task_id === grade_task_id)
      .sort((a: FeynmanProbeRec, b: FeynmanProbeRec) => a.created_at.localeCompare(b.created_at))
  }

  hasProbes(owner_id: string, grade_task_id: string): boolean {
    return this.data.feynman_probes.some(
      (r: FeynmanProbeRec) => r.owner_id === owner_id && r.grade_task_id === grade_task_id,
    )
  }

  /* ======================= 选择题/填空题：直接答案解析 ======================= */

  insertDirectAnswer(rec: DirectAnswerRec) {
    this.tx(() => {
      const i = this.data.direct_answers.findIndex((r: DirectAnswerRec) => r.task_id === rec.task_id && r.sub_id === rec.sub_id)
      if (i >= 0) this.data.direct_answers[i] = { ...rec }
      else this.data.direct_answers.push({ ...rec })
    })
  }

  getDirectAnswer(task_id: string, sub_id: string): DirectAnswerRec | undefined {
    return this.data.direct_answers.find((r: DirectAnswerRec) => r.task_id === task_id && r.sub_id === sub_id)
  }
}

/* --------------------------------- 工具函数 -------------------------------- */

function nowIso(): string {
  return new Date().toISOString()
}

export function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 32).toString('hex')
}

function phashDistance(a: string, b: string): number {
  try {
    const x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`)
    return x.toString(2).replace(/0/g, '').length
  } catch {
    return 64
  }
}

export const repo = new Repo()
export { nowIso, phashDistance }

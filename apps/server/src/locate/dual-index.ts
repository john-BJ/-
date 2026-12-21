import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { env } from '../env'
import { allQuestions } from '../bank/questions'
import { repo } from '../store/db'
import { embedTexts, embeddingConfigState } from '../gateway/embed'
import { logger } from '../lib/logger'
import { excerptOf, type DualSource } from './dual'

/**
 * 双路检索向量索引（派生缓存，不进导出、不要求备份）。
 *
 * - 文件：DUAL_INDEX_FILE，为空时 DATA_DIR/index/dual-retrieval.json；
 * - 元数据 version / model / dim / source_digest / user_digest / built_at + 条目（Float32→base64）；
 * - 只对题干文本（stem_plain，空则 stem 去 $，截断 2000 字符）做嵌入；
 * - 启动后台预热不阻塞；写盘失败/只读目录只降级（state='error'），不抛错；
 * - 单飞锁 + 失败 30s 冷却；题库摘要变化或公共题池新增时异步对账。
 */

const INDEX_VERSION = 1
const FAIL_COOLDOWN_MS = 30_000

export type VectorState = 'disabled' | 'configured' | 'building' | 'ready' | 'error'

export interface DualStatus {
  enabled: boolean
  vector_state: VectorState
  model: string
  index_count: number
  index_ready: boolean
  last_error: string | null
}

interface StoredEntry {
  kind: 'bank' | 'user'
  id: string
  stem_hash: string
  text_hash: string
  embedding: string
}

interface StoredIndex {
  version: number
  model: string
  dim: number
  source_digest: string
  user_digest: string
  built_at: string
  entries: StoredEntry[]
}

interface RuntimeEntry {
  kind: 'bank' | 'user'
  id: string
  question_id: string
  source: DualSource
  text_hash: string
  vec: Float32Array
  excerpt: string
}

export interface VectorHit {
  source: DualSource
  question_id: string
  vector_score: number
  stem_excerpt: string
}

let initialized = false
let state: VectorState = 'disabled'
let lastError: string | null = null
let vectors: RuntimeEntry[] = []
let dim = 0
let loadedBankDigest = ''
let loadedUserDigest = ''
let building: Promise<void> | null = null
let syncingUser: Promise<void> | null = null
let cooldownUntil = 0

const sha256 = (s: string): string => crypto.createHash('sha256').update(s).digest('hex')

/** 题库题干文本：只用 stem_plain，为空才退 stem 去 $；截断 2000 字符 */
export function stemTextOfQuestion(q: { stem_plain?: string | null; stem?: string | null }): string {
  const raw = String(q?.stem_plain ?? '').trim() || String(q?.stem ?? '').replace(/\$/g, '')
  return raw.replace(/\s+/g, ' ').trim().slice(0, 2000)
}

export function stemTextOfUserQuestion(uq: { stem_plain?: string | null; stem?: string | null }): string {
  return stemTextOfQuestion(uq)
}

function sortedQuestions(): ReturnType<typeof allQuestions> {
  return [...allQuestions()].sort((a, b) => (a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0))
}

function sortedUserQuestions() {
  return [...repo.listUserQuestions()].sort((a, b) => (a.uq_id < b.uq_id ? -1 : a.uq_id > b.uq_id ? 1 : 0))
}

export function computeBankDigest(): string {
  const h = crypto.createHash('sha256')
  for (const q of sortedQuestions()) {
    const text = stemTextOfQuestion(q)
    h.update(`${q.question_id}:${sha256(text)}\n`)
  }
  return h.digest('hex')
}

export function computeUserDigest(): string {
  const h = crypto.createHash('sha256')
  for (const u of sortedUserQuestions()) {
    const text = stemTextOfUserQuestion(u)
    h.update(`${u.uq_id}:${sha256(text)}\n`)
  }
  return h.digest('hex')
}

function encodeVec(vec: Float32Array): string {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64')
}

function decodeVec(base64: string, dimension: number): Float32Array | null {
  try {
    const buf = Buffer.from(base64, 'base64')
    if (buf.length !== dimension * 4) return null
    const vec = new Float32Array(dimension)
    for (let i = 0; i < dimension; i++) vec[i] = buf.readFloatLE(i * 4)
    return vec
  } catch {
    return null
  }
}

function toFloat32(vec: number[]): Float32Array {
  return Float32Array.from(vec)
}

function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  if (!na || !nb) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

function tryLoadFromDisk(bankDigest: string): { entries: RuntimeEntry[]; dim: number; model: string; userDigest: string } | null {
  try {
    const file = env.dual.embedding.indexFile
    if (!fs.existsSync(file)) return null
    const data = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredIndex
    if (!data || data.version !== INDEX_VERSION) return null
    if (data.model !== env.dual.embedding.model) return null
    if (data.source_digest !== bankDigest) return null
    const d = Number(data.dim)
    if (!Number.isInteger(d) || d <= 0 || d > 8192) return null
    if (!Array.isArray(data.entries)) return null
    const bankMap = new Map(sortedQuestions().map((q) => [q.question_id, q]))
    const userMap = new Map(sortedUserQuestions().map((u) => [u.uq_id, u]))
    const out: RuntimeEntry[] = []
    for (const e of data.entries) {
      if (!e || (e.kind !== 'bank' && e.kind !== 'user') || typeof e.id !== 'string') return null
      const vec = decodeVec(String(e.embedding ?? ''), d)
      if (!vec) return null
      if (e.kind === 'bank') {
        const q = bankMap.get(e.id)
        if (!q) continue
        out.push({
          kind: 'bank',
          id: e.id,
          question_id: e.id,
          source: 'self_built_bank',
          text_hash: String(e.text_hash ?? ''),
          vec,
          excerpt: excerptOf(stemTextOfQuestion(q)),
        })
      } else {
        const u = userMap.get(e.id)
        if (!u) continue
        out.push({
          kind: 'user',
          id: e.id,
          question_id: u.question_id ?? u.uq_id,
          source: 'user_pool',
          text_hash: String(e.text_hash ?? ''),
          vec,
          excerpt: excerptOf(stemTextOfUserQuestion(u)),
        })
      }
    }
    return { entries: out, dim: d, model: String(data.model), userDigest: String(data.user_digest ?? '') }
  } catch {
    return null
  }
}

function persistIndex(data: StoredIndex): void {
  const file = env.dual.embedding.indexFile
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
  fs.renameSync(tmp, file)
}

function toStored(entry: RuntimeEntry): StoredEntry {
  return {
    kind: entry.kind,
    id: entry.id,
    // 条目哈希按题干文本统一口径记录（与 source_digest 中的摘要口径一致）
    stem_hash: entry.text_hash,
    text_hash: entry.text_hash,
    embedding: encodeVec(entry.vec),
  }
}

function beginBuild(): Promise<void> {
  if (building) return building
  const cfg = embeddingConfigState()
  if (!cfg.configured) {
    state = 'disabled'
    lastError = cfg.reason
    return Promise.resolve()
  }
  if (state === 'error' && Date.now() < cooldownUntil) return Promise.resolve()
  building = (async () => {
    state = 'building'
    try {
      const bank = sortedQuestions()
      const users = sortedUserQuestions()
      const bankTexts = bank.map((q) => stemTextOfQuestion(q))
      const userTexts = users.map((u) => stemTextOfUserQuestion(u))
      const allTexts = [...bankTexts, ...userTexts]
      const vecs = await embedTexts(allTexts)
      if (vecs.length !== allTexts.length || !vecs.length || !vecs[0]?.length) {
        throw new Error('向量返回数量或维度异常')
      }
      const d = vecs[0].length
      if (vecs.some((v) => v.length !== d)) throw new Error('向量维度不一致')
      const next: RuntimeEntry[] = []
      bank.forEach((q, i) => {
        next.push({
          kind: 'bank',
          id: q.question_id,
          question_id: q.question_id,
          source: 'self_built_bank',
          text_hash: sha256(bankTexts[i]),
          vec: toFloat32(vecs[i]),
          excerpt: excerptOf(bankTexts[i]),
        })
      })
      users.forEach((u, i) => {
        const idx = bank.length + i
        next.push({
          kind: 'user',
          id: u.uq_id,
          question_id: u.question_id ?? u.uq_id,
          source: 'user_pool',
          text_hash: sha256(userTexts[i]),
          vec: toFloat32(vecs[idx]),
          excerpt: excerptOf(userTexts[i]),
        })
      })
      const bankDigest = computeBankDigest()
      const userDigest = computeUserDigest()
      const stored: StoredIndex = {
        version: INDEX_VERSION,
        model: env.dual.embedding.model,
        dim: d,
        source_digest: bankDigest,
        user_digest: userDigest,
        built_at: new Date().toISOString(),
        entries: next.map(toStored),
      }
      try {
        persistIndex(stored)
      } catch (e) {
        // 只读目录 / 写盘失败：不抛错不崩溃，只置 error 并降级（本轮不使用向量）
        const msg = e instanceof Error ? e.message : String(e)
        logger.warn({ err: msg, file: env.dual.embedding.indexFile }, 'dual index persist failed, degrade')
        vectors = []
        dim = 0
        loadedBankDigest = ''
        loadedUserDigest = ''
        state = 'error'
        lastError = `向量索引写入失败（数据目录不可写）：${msg.slice(0, 80)}`
        cooldownUntil = Date.now() + FAIL_COOLDOWN_MS
        return
      }
      vectors = next
      dim = d
      loadedBankDigest = bankDigest
      loadedUserDigest = userDigest
      state = 'ready'
      lastError = null
      cooldownUntil = 0
      logger.info({ count: next.length, dim: d, model: env.dual.embedding.model }, 'dual index ready')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      logger.warn({ err: msg }, 'dual index build failed')
      state = 'error'
      lastError = `向量索引构建失败：${msg.slice(0, 120)}`
      cooldownUntil = Date.now() + FAIL_COOLDOWN_MS
      vectors = []
      dim = 0
    } finally {
      building = null
    }
  })()
  return building
}

/** 启动时调用：不阻塞监听；已就绪索引加载失败则后台重建 */
export function warmDualIndex(): void {
  if (initialized) return
  initialized = true
  const cfg = embeddingConfigState()
  if (!cfg.configured) {
    state = 'disabled'
    lastError = cfg.reason
    return
  }
  state = 'configured'
  const bankDigest = computeBankDigest()
  const userDigest = computeUserDigest()
  const loaded = tryLoadFromDisk(bankDigest)
  if (loaded) {
    vectors = loaded.entries
    dim = loaded.dim
    loadedBankDigest = bankDigest
    loadedUserDigest = loaded.userDigest
    state = 'ready'
    lastError = null
    if (userDigest !== loaded.userDigest) void syncUserPoolIndex()
    return
  }
  void beginBuild()
}

/** 公共题池发生变化（批改写入新题）后调用：后台补嵌入，不阻塞批改 */
export function notifyUserPoolChanged(): void {
  if (!initialized) return
  if (state === 'ready') {
    void syncUserPoolIndex()
  } else if (state === 'error' && Date.now() >= cooldownUntil && !building) {
    void beginBuild()
  }
}

export function syncUserPoolIndex(): Promise<void> {
  if (syncingUser) return syncingUser
  if (state !== 'ready') return Promise.resolve()
  syncingUser = (async () => {
    try {
      if (computeBankDigest() !== loadedBankDigest) {
        void beginBuild()
        return
      }
      const users = sortedUserQuestions()
      const userDigest = computeUserDigest()
      if (userDigest === loadedUserDigest && vectors.some((v) => v.kind === 'user') === (users.length > 0)) return
      const userTexts = users.map((u) => stemTextOfUserQuestion(u))
      const hashes = userTexts.map((t) => sha256(t))
      const existing = new Map(vectors.filter((v) => v.kind === 'user').map((v) => [v.id, v]))
      const need: number[] = []
      users.forEach((u, i) => {
        const prev = existing.get(u.uq_id)
        if (!prev || prev.text_hash !== hashes[i]) need.push(i)
      })
      let fresh: number[][] = []
      if (need.length) {
        fresh = await embedTexts(need.map((i) => userTexts[i]))
        if (fresh.length !== need.length || fresh.some((v) => v.length !== dim)) {
          logger.warn({ need: need.length, dim }, 'user pool embedding dimension mismatch or count mismatch, skip')
          return
        }
      }
      const freshMap = new Map<number, Float32Array>()
      need.forEach((ui, k) => freshMap.set(ui, toFloat32(fresh[k])))
      const bankEntries = vectors.filter((v) => v.kind === 'bank')
      const nextUser: RuntimeEntry[] = []
      users.forEach((u, i) => {
        const prev = existing.get(u.uq_id)
        const vec = freshMap.get(i) ?? (prev && prev.text_hash === hashes[i] ? prev.vec : null)
        if (!vec) return
        nextUser.push({
          kind: 'user',
          id: u.uq_id,
          question_id: u.question_id ?? u.uq_id,
          source: 'user_pool',
          text_hash: hashes[i],
          vec,
          excerpt: excerptOf(userTexts[i]),
        })
      })
      const next = [...bankEntries, ...nextUser]
      try {
        persistIndex({
          version: INDEX_VERSION,
          model: env.dual.embedding.model,
          dim,
          source_digest: loadedBankDigest,
          user_digest: userDigest,
          built_at: new Date().toISOString(),
          entries: next.map(toStored),
        })
      } catch (e) {
        // 后台对账写盘失败不降级主链路，只记录
        logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'dual index user sync persist failed')
        return
      }
      vectors = next
      loadedUserDigest = userDigest
    } catch (e) {
      logger.warn({ err: e instanceof Error ? e.message : String(e) }, 'dual index user pool sync failed')
    } finally {
      syncingUser = null
    }
  })()
  return syncingUser
}

export function getDualStatus(): DualStatus {
  const cfg = embeddingConfigState()
  if (!cfg.configured) {
    return {
      enabled: false,
      vector_state: 'disabled',
      model: env.dual.embedding.model,
      index_count: vectors.length,
      index_ready: false,
      last_error: lastError ?? cfg.reason ?? null,
    }
  }
  return {
    enabled: true,
    vector_state: state,
    model: env.dual.embedding.model,
    index_count: vectors.length,
    index_ready: state === 'ready',
    last_error: lastError,
  }
}

export interface DualSearchResult {
  ok: boolean
  reason?: string
  model?: string
  hits?: VectorHit[]
}

/** V 路查询：未就绪 / 失败 / 冷却中均返回 ok:false + 原因，调用方按降级单路处理 */
export async function dualIndexSearch(input: { queryText: string; topK?: number }): Promise<DualSearchResult> {
  const cfg = embeddingConfigState()
  if (!cfg.configured) return { ok: false, reason: cfg.reason ?? '向量通道未启用' }
  if (!initialized) warmDualIndex()
  if (state === 'disabled') return { ok: false, reason: lastError ?? '向量通道未启用' }
  if (state === 'configured' || state === 'building') {
    if (state === 'configured' && !building) void beginBuild()
    return { ok: false, reason: '向量索引构建中' }
  }
  if (state === 'error') {
    if (!building && Date.now() >= cooldownUntil) {
      void beginBuild()
      return { ok: false, reason: '向量索引构建中' }
    }
    return { ok: false, reason: `向量检索不可用：${lastError ?? '索引不可用'}` }
  }
  // state === 'ready'
  const bankDigest = computeBankDigest()
  if (bankDigest !== loadedBankDigest) {
    void beginBuild()
    return { ok: false, reason: '向量索引构建中' }
  }
  if (computeUserDigest() !== loadedUserDigest && !syncingUser) void syncUserPoolIndex()
  if (Date.now() < cooldownUntil) {
    return { ok: false, reason: `向量检索暂时不可用（冷却中）：${lastError ?? '上游失败'}` }
  }
  if (!vectors.length || dim <= 0) return { ok: false, reason: '向量索引为空' }
  let qVec: number[]
  try {
    const arr = await embedTexts([String(input.queryText ?? '').slice(0, 2000)])
    qVec = arr[0] ?? []
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    lastError = msg
    cooldownUntil = Date.now() + FAIL_COOLDOWN_MS
    return { ok: false, reason: `向量检索调用失败：${msg.slice(0, 100)}` }
  }
  if (!qVec.length || qVec.length !== dim) {
    lastError = '向量维度不一致'
    cooldownUntil = Date.now() + FAIL_COOLDOWN_MS
    return { ok: false, reason: `向量检索调用失败：${lastError}` }
  }
  const query = toFloat32(qVec)
  const topK = Math.max(1, Math.min(20, input.topK ?? env.dual.embedding.vectorTopK))
  const scored = vectors
    .map((entry) => ({
      source: entry.source,
      question_id: entry.question_id,
      vector_score: Number(Math.max(0, Math.min(1, cosine(query, entry.vec))).toFixed(4)),
      stem_excerpt: entry.excerpt,
    }))
    .sort((a, b) => {
      if (b.vector_score !== a.vector_score) return b.vector_score - a.vector_score
      if (a.source !== b.source) return a.source < b.source ? -1 : 1
      return a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0
    })
    .slice(0, topK)
  return { ok: true, model: env.dual.embedding.model, hits: scored }
}

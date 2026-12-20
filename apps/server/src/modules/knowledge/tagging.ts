import fs from 'node:fs'
import path from 'node:path'
import { env } from '../../env'
import { call, type CallTrace } from '../../gateway'
import { findExactQuestion } from '../../bank/loader'
import { allQuestions } from '../../bank/questions'
import { similarity } from '../../lib/similarity'
import { logger } from '../../lib/logger'
import type { KnowledgeTagResult, KnowledgeTagSource, Question } from '../../types'

/**
 * 知识标签（T1）。
 *
 * - 受控词表：assets/bank/knowledge-tags.json（由 scripts/build-tag-dict.mjs 生成，canonical ≤ 300）；
 * - 输出一律过 normalizeKnowledgeTags：只保留词表内的规范名，最多 5 个；
 * - 解析顺序：题库 exact → 题库相似（≥ LOCATE_HIGH_SCORE）→ 模型从词表中选 → 失败不编造。
 * - 模型调用只走 gateway 的 call('tagging')；mock 模式返回空，调用方按失败降级。
 */

export interface TagDictTag {
  id: string
  name: string
  aliases: string[]
  topic: string
}

let dictCache: { file: string; mtimeMs: number; tags: TagDictTag[]; lookup: Map<string, TagDictTag> } | null = null

export function tagDictFile(): string {
  const fromEnv = String(process.env.KNOWLEDGE_TAGS_FILE ?? '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(path.dirname(env.bankFile), 'knowledge-tags.json')
}

/** 与 scripts/build-tag-dict.mjs 的 normKey 保持同一规则（服务端只用来兜底匹配别名变体） */
export function tagNormKey(raw: string): string {
  let s = String(raw ?? '').normalize('NFKC').replace(/\s+/g, '')
  s = s.replace(/（/g, '(').replace(/）/g, ')')
  s = s.replace(/\([^()]*\)$/g, '')
  s = s.replace(/^(利用|通过|借助|运用|应用|用)/, '')
  s = s.replace(/的/g, '')
  s = s.replace(/问题$/, '')
  s = s.replace(/法$/, '')
  return s
}

export function loadTagDict(): { tags: TagDictTag[]; lookup: Map<string, TagDictTag> } {
  const file = tagDictFile()
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(file).mtimeMs
  } catch {
    return { tags: [], lookup: new Map() }
  }
  if (dictCache && dictCache.file === file && dictCache.mtimeMs === mtimeMs) {
    return { tags: dictCache.tags, lookup: dictCache.lookup }
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { tags?: TagDictTag[] }
    const tags = (Array.isArray(raw.tags) ? raw.tags : []).filter((t) => t && typeof t.name === 'string')
    const lookup = new Map<string, TagDictTag>()
    for (const t of tags) {
      lookup.set(t.name, t)
      lookup.set(tagNormKey(t.name), t)
      for (const a of t.aliases ?? []) {
        lookup.set(a, t)
        lookup.set(tagNormKey(a), t)
      }
    }
    dictCache = { file, mtimeMs, tags, lookup }
    return { tags, lookup }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, '知识标签词表读取失败，按空词表处理')
    return { tags: [], lookup: new Map() }
  }
}

export interface NormalizedTags {
  canonical: string[]
  ids: string[]
  unknown: string[]
}

/** 归一化：命中词表（name/alias/归一化键）→ 规范名；未命中 → unknown（丢弃）；去重保序，最多 5 个 */
export function normalizeKnowledgeTags(raw: string[], max = 5): NormalizedTags {
  const { tags, lookup } = loadTagDict()
  const list = Array.isArray(raw) ? raw : []
  const canonical: string[] = []
  const ids: string[] = []
  const unknown: string[] = []
  for (const item of list) {
    const name = String(item ?? '').trim()
    if (!name) continue
    if (!tags.length) {
      // 词表缺失（部署漏带文件）时不拦用户输入，原样保留但去重
      if (!canonical.includes(name)) {
        canonical.push(name.slice(0, 40))
        ids.push('')
      }
      continue
    }
    const hit = lookup.get(name) ?? lookup.get(tagNormKey(name))
    if (!hit) {
      unknown.push(name)
      continue
    }
    if (canonical.includes(hit.name)) continue
    canonical.push(hit.name)
    ids.push(hit.id)
    if (canonical.length >= max) break
  }
  return { canonical, ids, unknown }
}

const TAG_PROMPT =
  '你是高中数学错题的知识点标注器。给定题目题面与候选受控标签列表，选出最相关的 1–5 个标签（优先 3 个）。' +
  '只能从候选列表里选，逐字一致；不确定就不要选；禁止输出列表外的标签。' +
  '输出 JSON：{"knowledge_points":["候选标签名"],"confidence":0.0}。'

export async function inferKnowledgeTagsByModel(input: {
  stem: string
  trace?: CallTrace[]
}): Promise<{ knowledge_points: string[]; confidence: number }> {
  const stem = String(input.stem ?? '').trim()
  if (!stem) return { knowledge_points: [], confidence: 0 }
  const { tags } = loadTagDict()
  if (!tags.length) return { knowledge_points: [], confidence: 0 }
  try {
    const raw = await call<{ knowledge_points?: string[]; confidence?: number }>(
      'tagging',
      {
        prompt: TAG_PROMPT,
        payload: JSON.stringify({ stem: stem.slice(0, 800), tags: tags.map((t) => t.name) }),
      },
      input.trace ?? [],
    )
    const picked = Array.isArray(raw?.knowledge_points) ? raw.knowledge_points.map((x) => String(x ?? '')) : []
    const norm = normalizeKnowledgeTags(picked)
    return {
      knowledge_points: norm.canonical,
      confidence: Math.max(0, Math.min(1, Number(raw?.confidence) || (norm.canonical.length ? 0.6 : 0))),
    }
  } catch (e) {
    logger.warn({ err: (e as Error).message }, '知识标签模型标注失败，按无标签处理')
    return { knowledge_points: [], confidence: 0 }
  }
}

function result(
  source: KnowledgeTagSource,
  raw: string[],
  confidence: number,
  notice: string | null = null,
): KnowledgeTagResult {
  const norm = normalizeKnowledgeTags(raw)
  return {
    state: 'ready',
    knowledge_points: norm.canonical,
    tag_ids: norm.ids,
    source: norm.canonical.length ? source : 'none',
    confidence: norm.canonical.length ? Number(confidence.toFixed(2)) : 0,
    notice,
  }
}

/** 识别/确认链路用：题库 exact → 题库相似 → 模型标注 → failed（不编造） */
export async function resolveKnowledgeTags(stem: string, trace: CallTrace[] = []): Promise<KnowledgeTagResult> {
  const text = String(stem ?? '').trim()
  if (!text) {
    return { state: 'failed', knowledge_points: [], tag_ids: [], source: 'none', confidence: 0, notice: '题面为空，无法标注知识标签' }
  }

  const exact = findExactQuestion(text)
  if (exact && exact.knowledge_points?.length) {
    const r = result('bank_exact', exact.knowledge_points, 1)
    if (r.knowledge_points.length) return r
  }

  let top: { q: Question; score: number } | null = null
  for (const q of allQuestions()) {
    const score = Number(similarity(text, q.stem_plain).toFixed(3))
    if (!top || score > top.score) top = { q, score }
  }
  if (top && top.score >= env.locateHighScore && top.q.knowledge_points?.length) {
    const r = result('bank_similar', top.q.knowledge_points, top.score)
    if (r.knowledge_points.length) return r
  }

  const byModel = await inferKnowledgeTagsByModel({ stem: text, trace })
  if (byModel.knowledge_points.length) return result('model', byModel.knowledge_points, byModel.confidence)

  return {
    state: 'failed',
    knowledge_points: [],
    tag_ids: [],
    source: 'none',
    confidence: 0,
    notice: '题库未命中且模型未给出词表内标签',
  }
}

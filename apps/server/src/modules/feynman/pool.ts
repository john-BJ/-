import { call, type CallTrace } from '../../gateway'
import { stemHashOf } from '../../bank/loader'
import { logger } from '../../lib/logger'
import { newId, nowIso } from '../../lib/util'
import { ERROR_LABELS, type ErrorLabel } from '../../types'
import { normalizeSlots, validateQuestion } from './templates'
import { isValidProbeText } from './relevance'
import { repo, type FeynmanProbePoolRec } from '../../store/db'

/**
 * 题目级费曼探针池（T2）：在识别阶段就为该题预生成 2–3 条不依赖具体错因的追问。
 *
 * 口径：
 * - 触发：/api/recognize 拿到题面后 fire-and-forget 调用 prepareProbePool，不阻塞识别返回；
 * - 生成：优先走 gateway call('feynman_probe')（probe_kind=topic），失败/不足 2 条用现有模板兜底（A1/A2/A4）；
 * - 存储：feynman_probe_pool，按 owner_id + stem_hash 归属，同一题面只生成一次（hasPoolProbes 幂等）；
 * - 原文只服务端可见，API 一律不下发 probe_text。
 */

export interface ProbePoolInput {
  ownerId: string
  recognitionTaskId: string
  stem: string
  questionId: string | null
  knowledgePoints: string[]
}

type Draft = {
  probe_text: string
  target_error: string
  key_idea: string
  difficulty: 1 | 2 | 3
  probe_type: string
  source: 'ai' | 'template'
}

function pickLabel(v: unknown): ErrorLabel {
  const s = String(v ?? '')
  return (ERROR_LABELS as string[]).includes(s) ? (s as ErrorLabel) : '概念误用'
}

/** 题面片段：去空白与标点，截 18 字，作为无知识点时的具体锚点（禁止出题面去编泛化追问） */
function stemAnchor(stem: string): string {
  const clean = String(stem ?? '')
    .replace(/\s+/g, '')
    .replace(/[，。；：、,.!?！？（）()【】\[\]]/g, '')
  return [...clean].slice(0, 18).join('')
}

/**
 * 题目级模板探针（无模型/模型不足时兜底）：
 * 只用本题知识点或题面片段作为追问锚点；两者都没有时返回空数组（宁缺不泛）。
 */
export function templatePoolProbes(input: Pick<ProbePoolInput, 'knowledgePoints'> & { stem?: string }): Draft[] {
  const kp = String(input.knowledgePoints?.[0] ?? '').trim()
  const anchor = (kp || stemAnchor(input.stem ?? '')).slice(0, 22)
  if (!anchor) return []
  const slots = normalizeSlots({ goal: anchor })
  const defs: { text: string; target: ErrorLabel; type: string }[] = [
    { text: `我没太懂这道题里「${anchor}」这一步，它为什么必须这么做？`, target: '概念误用', type: 'causality' },
    { text: `如果题里的「${anchor}」换一种情况，我还能这么做吗？我怕条件一变就错了。`, target: '条件遗漏', type: 'boundary' },
    { text: `「${anchor}」是怎么一路推到题目结论的？我中间那一步总接不上。`, target: '跳步', type: 'causality' },
  ]
  const out: Draft[] = []
  for (const d of defs) {
    if ([...d.text].length > 60) continue
    if (out.some((x) => x.probe_text === d.text)) continue
    const v = validateQuestion(d.text, { ...slots, goal: anchor })
    if (!v.ok) continue
    out.push({
      probe_text: d.text.slice(0, 120),
      target_error: d.target,
      key_idea: `围绕「${anchor}」的关键思路`,
      difficulty: 2,
      probe_type: d.type,
      source: 'template',
    })
  }
  return out.slice(0, 3)
}

async function aiPoolProbes(input: ProbePoolInput, trace: CallTrace[]): Promise<Draft[]> {
  try {
    const payload = JSON.stringify({
      stage: 'recognize',
      probe_kind: 'topic',
      stem: String(input.stem ?? '').slice(0, 600),
      knowledge_points: input.knowledgePoints.slice(0, 5),
    })
    const out = await call<{ probes?: { probe_text?: string; target_error?: string; key_idea?: string; difficulty?: number; probe_type?: string }[] }>(
      'feynman_probe',
      { probeContext: payload },
      trace,
    )
    const rows = Array.isArray(out?.probes) ? out.probes : []
    const anchorText = `${input.stem ?? ''} ${(input.knowledgePoints ?? []).join(' ')}`
    return rows
      .map((p) => ({
        probe_text: String(p?.probe_text ?? '').trim().slice(0, 120),
        target_error: pickLabel(p?.target_error),
        key_idea: String(p?.key_idea ?? '').slice(0, 200),
        difficulty: (Math.min(3, Math.max(1, Number(p?.difficulty) || 2)) as 1 | 2 | 3),
        probe_type: String(p?.probe_type ?? 'causality'),
        source: 'ai' as const,
      }))
      // 相关性闸门：空泛/跑题/考官句式的模型输出直接丢弃，后续走模板或不出探针
      .filter((p) => isValidProbeText(p.probe_text, anchorText))
      .filter((p, i, arr) => arr.findIndex((x) => x.probe_text === p.probe_text) === i)
      .slice(0, 3)
  } catch (e) {
    logger.warn({ err: (e as Error).message }, '题目级探针模型生成失败，走模板兜底')
    return []
  }
}

export async function prepareProbePool(input: ProbePoolInput, trace: CallTrace[] = []): Promise<FeynmanProbePoolRec[]> {
  const stem = String(input.stem ?? '').trim()
  if (!stem) return []
  const stemHash = stemHashOf(stem)
  if (repo.hasPoolProbes(input.ownerId, stemHash)) return repo.listPoolProbes(input.ownerId, stemHash)

  const ai = await aiPoolProbes(input, trace)
  let drafts: Draft[] = ai
  if (drafts.length < 2) {
    const tpl = templatePoolProbes({ knowledgePoints: input.knowledgePoints, stem })
    const seen = new Set(drafts.map((d) => d.probe_text))
    for (const t of tpl) {
      if (drafts.length >= 2 && drafts.length >= Math.max(2, ai.length)) break
      if (seen.has(t.probe_text)) continue
      seen.add(t.probe_text)
      drafts.push(t)
    }
  }
  if (!drafts.length) return []
  const created_at = nowIso()
  const recs: FeynmanProbePoolRec[] = drafts.slice(0, 3).map((d) => ({
    pool_id: newId('fpp'),
    owner_id: input.ownerId,
    recognition_task_id: input.recognitionTaskId,
    stem_hash: stemHash,
    question_id: input.questionId,
    probe_text: d.probe_text,
    target_error: d.target_error,
    key_idea: d.key_idea,
    difficulty: d.difficulty,
    probe_type: d.probe_type,
    source: d.source,
    created_at,
  }))
  for (const r of recs) repo.insertPoolProbe(r)
  return recs
}

/**
 * 批改补足（纯函数，便于单测）：从池里挑出与已生成探针不重复、优先不同类型的最多 need 条。
 */
export function pickPoolTopUp(
  existing: { probe_text: string; probe_type: string }[],
  pool: FeynmanProbePoolRec[],
  maxTotal = 3,
): FeynmanProbePoolRec[] {
  const need = maxTotal - existing.length
  if (need <= 0) return []
  const texts = new Set(existing.map((e) => String(e.probe_text ?? '').trim()))
  const types = new Set(existing.map((e) => String(e.probe_type ?? '')))
  const picked: FeynmanProbePoolRec[] = []
  // 先挑类型不同的，再按原顺序补足
  const ordered = [
    ...pool.filter((p) => !types.has(p.probe_type)),
    ...pool.filter((p) => types.has(p.probe_type)),
  ]
  for (const p of ordered) {
    if (picked.length >= need) break
    const t = String(p.probe_text ?? '').trim()
    if (!t || texts.has(t)) continue
    texts.add(t)
    picked.push(p)
  }
  return picked
}

/**
 * T3 离线验收：类似题检索（纯函数，不联网、不调模型）。
 *
 *  1) 自荐排除：抽 50 道题，返回项中 id === 本题 id 的数量必须为 0，且同一次返回内 id 不重复；
 *  2) 召回质量：20 道带 ≥2 个规范标签的题，top-5 内至少 1 条共享标签的比例 ≥ 90%；
 *     top1 score ≥ 0.62 的比例 ≥ 70%；
 *  3) 排序确定性：同一输入两次运行结果一致。
 *
 * 用法：pnpm exec tsx scripts/qa-similar.ts
 */
import { bankQuestionsFresh } from '../apps/server/src/bank/loader'
import { normalizeKnowledgeTags } from '../apps/server/src/modules/knowledge/tagging'
import { rankSimilarQuestions, type SimilarCandidate, type SimilarQuestionInput } from '../apps/server/src/modules/similar/retrieve'

const HIGH = Number(process.env.SIMILAR_HIGH_SCORE ?? '0.62') || 0.62
const MARGIN = Number(process.env.SIMILAR_MARGIN ?? '0.08') || 0.08

const bank = bankQuestionsFresh()
if (bank.length < 100) {
  console.error(`题库题数不足（${bank.length}），无法验收`)
  process.exit(1)
}
const candidates: SimilarCandidate[] = bank.map((q) => ({
  id: q.question_id,
  question_id: q.question_id,
  stem_plain: q.stem_plain,
  knowledge_points: normalizeKnowledgeTags(q.knowledge_points ?? []).canonical,
  topic: q.topic ?? null,
  difficulty: (q.difficulty as 1 | 2 | 3) ?? null,
  source: 'bank',
}))
const byId = new Map(candidates.map((c) => [c.id, c]))

function inputOf(c: SimilarCandidate): SimilarQuestionInput {
  return {
    question_id: c.id,
    stem_plain: c.stem_plain,
    knowledge_points: c.knowledge_points,
    topic: c.topic,
    difficulty: c.difficulty,
  }
}

let failed = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) console.log('  ✓', name, detail)
  else {
    failed++
    console.log('  ✗', name, detail)
  }
}

/* 1) 自荐排除（50 题） */
const step = Math.max(1, Math.floor(bank.length / 50))
const sample50 = bank.filter((_, i) => i % step === 0).slice(0, 50)
let selfHits = 0
let dupHits = 0
let deterministic = true
for (const q of sample50) {
  const c = byId.get(q.question_id)!
  const input = inputOf(c)
  const r1 = rankSimilarQuestions(input, candidates, { limit: 5, high: HIGH, margin: MARGIN })
  const r2 = rankSimilarQuestions(input, candidates, { limit: 5, high: HIGH, margin: MARGIN })
  if (r1.items.some((it) => it.id === input.question_id)) selfHits++
  const ids = r1.items.map((it) => it.id)
  if (new Set(ids).size !== ids.length) dupHits++
  if (ids.join('|') !== r2.items.map((it) => it.id).join('|')) deterministic = false
}
check('随机 50 题自荐数 = 0', selfHits === 0, `selfHits=${selfHits}`)
check('随机 50 题返回内无重复 id', dupHits === 0, `dupHits=${dupHits}`)
check('排序确定性（两次结果一致）', deterministic)

/* 2) 召回质量（20 题带 ≥2 标签） */
const rich20 = candidates.filter((c) => c.knowledge_points.length >= 2).filter((_, i) => i % Math.max(1, Math.floor(candidates.length / 60)) === 0).slice(0, 20)
let recallOk = 0
let top1High = 0
const details: string[] = []
for (const c of rich20) {
  const r = rankSimilarQuestions(inputOf(c), candidates, { limit: 5, high: HIGH, margin: MARGIN })
  const hit = r.items.some((it) => it.shared_tags.length >= 1)
  if (hit) recallOk++
  if (r.top1_score >= HIGH) top1High++
  details.push(`${c.id}: top1=${r.top1_score.toFixed(2)} high_conf=${r.high_conf_count} shared=${r.items[0]?.shared_tags.length ?? 0}`)
}
const recallRatio = recallOk / Math.max(1, rich20.length)
const top1Ratio = top1High / Math.max(1, rich20.length)
console.log('  召回明细：')
for (const d of details) console.log('   ', d)
check('20 题 top-5 含共享标签比例 ≥ 90%', recallRatio >= 0.9, `${(recallRatio * 100).toFixed(0)}%（${recallOk}/${rich20.length}）`)
check('20 题 top1 ≥ 0.62 比例 ≥ 70%', top1Ratio >= 0.7, `${(top1Ratio * 100).toFixed(0)}%（${top1High}/${rich20.length}）`)

console.log(`\n${failed === 0 ? '✓ 类似题离线验收通过' : `✗ 类似题离线验收失败 ${failed} 项`}`)
process.exit(failed === 0 ? 0 : 1)

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  confidenceOf,
  rankSimilarQuestions,
  stemKey,
  trigramJaccard,
  type SimilarCandidate,
  type SimilarQuestionInput,
} from '../../apps/server/src/modules/similar/retrieve'

const Q: SimilarQuestionInput = {
  question_id: 'Q0',
  stem_plain: '已知函数 f(x)=x^2-2x+3，求该函数在区间 [0,3] 上的最小值',
  knowledge_points: ['二次函数最值', '配方法'],
  topic: 'quadratic',
  difficulty: 2,
}

function cand(id: string, patch: Partial<SimilarCandidate>): SimilarCandidate {
  return {
    id,
    question_id: id,
    stem_plain: '无关题干示例文本',
    knowledge_points: [],
    topic: null,
    difficulty: null,
    source: 'bank',
    ...patch,
  }
}

const A = cand('M-A', { stem_plain: '求函数 f(x)=x^2-2x+3 在 [0,3] 上的最小值', knowledge_points: ['二次函数最值', '配方法'], topic: 'quadratic', difficulty: 2 })
const B = cand('M-B', { stem_plain: '求二次函数 y=2x^2-4x+1 的最小值', knowledge_points: ['二次函数最值'], topic: 'quadratic', difficulty: 3 })
const C = cand('M-C', { stem_plain: '解不等式 x^2-3x+2<0', knowledge_points: ['一元二次不等式'], topic: 'quadratic', difficulty: 1 })
const D = cand('M-D', { stem_plain: '已知正弦定理求三角形面积', knowledge_points: ['正弦定理'], topic: 'triangle', difficulty: 2 })

test('trigram 相似度：空串为 0、短串安全、同串为 1、越像越高', () => {
  assert.equal(trigramJaccard('', 'abc'), 0)
  assert.equal(trigramJaccard('abc', ''), 0)
  assert.equal(trigramJaccard('f(x)=x^2', 'f(x)=x^2'), 1)
  assert.ok(trigramJaccard('求函数在区间上的最小值', '求函数在区间上的最大值') > 0.5)
  assert.ok(trigramJaccard('求函数在区间上的最小值', '正弦定理求三角形面积') < 0.2)
})

test('题干归一化键：忽略空白与标点，空题干为空键', () => {
  assert.equal(stemKey(' 求 函数，f(x)=x^2  '), stemKey('求函数f(x)=x^2'))
  assert.equal(stemKey('   '), '')
})

test('排序：共享标签越多分越高；排除本题、同题干、空题干', () => {
  const cands = [C, B, A, D, cand('Q0', { stem_plain: '另一个题干' }), cand('M-SAME', { stem_plain: Q.stem_plain }), cand('M-EMPTY', { stem_plain: '   ' })]
  const res = rankSimilarQuestions(Q, cands, { limit: 5, high: 0.62, margin: 0.08 })
  const ids = res.items.map((i) => i.id)
  assert.equal(ids[0], 'M-A')
  assert.ok(ids.indexOf('M-B') < ids.indexOf('M-C'))
  assert.ok(ids.indexOf('M-C') < ids.indexOf('M-D'))
  assert.ok(!ids.includes('Q0'), '不得推荐本题')
  assert.ok(!ids.includes('M-SAME'), '不得推荐同题干')
  assert.ok(!ids.includes('M-EMPTY'), '不得推荐空题干')
})

test('打分公式：与手算一致（0.55*tag + 0.15*topic + 0.10*diff + 0.20*stem）', () => {
  const cands = [A]
  const res = rankSimilarQuestions(Q, cands, { limit: 5, high: 0.62 })
  const sim = trigramJaccard(Q.stem_plain, A.stem_plain)
  // 难度差 |2-2|=0 → difficulty_score = 1 - 0/2 = 1
  const expected = Math.round((0.55 * 1 + 0.15 * 1 + 0.1 * 1 + 0.2 * sim) * 10000) / 10000
  assert.equal(res.items[0].score, expected)
  assert.equal(res.items[0].confidence, 'high')
  assert.deepEqual(res.items[0].shared_tags, ['二次函数最值', '配方法'])
  assert.ok(res.items[0].match_basis.includes('shared_tag:二次函数最值'))
  assert.ok(res.items[0].match_basis.includes('topic:quadratic'))
  assert.ok(res.items[0].confidence_reason.includes('score'))
  assert.ok(res.items[0].confidence_reason.includes('共享标签 2 个'))
  assert.ok(res.items[0].confidence_reason.includes('top1-top2 gap'))
  assert.equal(res.items[0].source.type, 'self_bank')
  assert.equal(res.items[0].verified, true)
  assert.ok(res.items[0].recommend_reason.includes('二次函数最值'))
})

test('high_conf_count / gap / limit / 确定性排序', () => {
  const cands = [D, B, C, A]
  const r1 = rankSimilarQuestions(Q, cands, { limit: 2, high: 0.62 })
  const r2 = rankSimilarQuestions(Q, cands, { limit: 2, high: 0.62 })
  assert.deepEqual(r1.items.map((i) => i.id), r2.items.map((i) => i.id))
  assert.equal(r1.items.length, 2)
  assert.equal(r1.total_candidates, 4)
  assert.ok(r1.gap >= 0)
  assert.equal(r1.top1_score, r1.items[0].score)
  // A（双标签）与 B（单标签且 tag_overlap=1）都满足 score ≥ 0.62 且有共享标签 → 2 条高置信
  assert.equal(r1.high_conf_count, 2)
  assert.ok(r1.items[0].score >= 0.62)
  // 提高高置信线到 0.85 后只剩 A
  const strict = rankSimilarQuestions(Q, cands, { limit: 5, high: 0.85 })
  assert.equal(strict.high_conf_count, 1)
})

test('置信度分档：high 需同时过线与共享标签；medium/low 兜底', () => {
  assert.equal(confidenceOf(0.7, 1, 0.62), 'high')
  assert.equal(confidenceOf(0.7, 0, 0.62), 'medium')
  assert.equal(confidenceOf(0.5, 0, 0.62), 'medium')
  assert.equal(confidenceOf(0.3, 0, 0.62), 'low')
})

test('空候选/空标签输入不抛错：高分只可能来自 topic/diff/stem，不会误判 high', () => {
  const noTagQ: SimilarQuestionInput = { ...Q, knowledge_points: [] }
  const res = rankSimilarQuestions(noTagQ, [A, B], { limit: 5, high: 0.62 })
  assert.equal(res.high_conf_count, 0)
  assert.ok(res.items.every((i) => i.confidence !== 'high'))
  const empty = rankSimilarQuestions(Q, [], { limit: 5 })
  assert.deepEqual(empty.items, [])
  assert.equal(empty.high_conf_count, 0)
  assert.equal(empty.top1_score, 0)
})

test('limit 截断：limit 0/负数按 1 处理，>10 按 10 处理', () => {
  const res0 = rankSimilarQuestions(Q, [A, B, C, D], { limit: 0 })
  assert.equal(res0.items.length, 1)
  const many: SimilarCandidate[] = []
  for (let i = 0; i < 15; i++) many.push(cand(`M-${i}`, { stem_plain: `求函数 f(x)=x^2-2x+${i} 在区间 [0,3] 上的最小值`, knowledge_points: ['二次函数最值'], topic: 'quadratic', difficulty: 2 }))
  const resBig = rankSimilarQuestions(Q, many, { limit: 99 })
  assert.equal(resBig.items.length, 10)
})

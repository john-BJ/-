import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildOnlineQuery,
  confidenceForOnlineScore,
  finalizeOnlineCandidates,
  isBlacklisted,
  scoreOnlineCandidate,
  triggerReasons,
  type OnlineQuestion,
} from '../../apps/server/src/modules/similar/online'
import type { SimilarItem } from '../../apps/server/src/types'

const Q: OnlineQuestion = {
  question_id: 'M-QDR-001',
  stem_plain: '已知二次函数 f(x)=x^2-2x+3，求在区间 [0,3] 上的最小值与最大值',
  knowledge_points: ['一元二次不等式', '分类讨论'],
  topic: 'quadratic',
  difficulty: 2,
}

const SEARCH = [
  { title: '二次函数最值专题 - 学科网', url: 'https://www.zxxk.com/soft/1001.html', snippet: '二次函数在闭区间上的最值问题解析' },
  { title: '含参二次函数分类讨论 - 组卷网', url: 'https://zujuan.xkw.com/1q2002.html', snippet: '含参二次函数分类讨论例题' },
]

test('触发判定：高置信 < 3 触发，≥ 3 不触发', () => {
  assert.ok(triggerReasons({ highConfCount: 0, bankItemCount: 4, totalCandidates: 937, limit: 5, top1Score: 0.8 }).length >= 1)
  assert.ok(triggerReasons({ highConfCount: 1, bankItemCount: 4, totalCandidates: 937, limit: 5, top1Score: 0.8 }).includes('high_conf_count=1<3'))
  assert.ok(triggerReasons({ highConfCount: 2, bankItemCount: 4, totalCandidates: 937, limit: 5, top1Score: 0.8 }).length >= 1)
  assert.deepEqual(triggerReasons({ highConfCount: 3, bankItemCount: 5, totalCandidates: 937, limit: 5, top1Score: 0.9 }), [])
})

test('触发判定：C2（银行候选耗尽且不足 limit）与 C3（top1 未过线）作为独立 reason', () => {
  const r2 = triggerReasons({ highConfCount: 3, bankItemCount: 2, totalCandidates: 2, limit: 5, top1Score: 0.9 })
  assert.ok(r2.some((x) => x.startsWith('bank_items=2<5')))
  const r3 = triggerReasons({ highConfCount: 1, bankItemCount: 4, totalCandidates: 937, limit: 5, top1Score: 0.41 })
  assert.ok(r3.some((x) => x.startsWith('top1_score=0.41<0.62')))
})

test('联网项置信分：0.45*relevance + 0.35*tagMatch + 0.20*0.6，且标签封顶 medium', () => {
  assert.equal(scoreOnlineCandidate(0.78, 0.5), 0.65)
  assert.equal(confidenceForOnlineScore(0.65), 'medium')
  assert.equal(confidenceForOnlineScore(0.59), 'low')
  // 即使满分也不得为 high
  const full = scoreOnlineCandidate(1, 1)
  assert.ok(full > 0.9)
  assert.equal(confidenceForOnlineScore(full), 'medium')
})

test('检索串：≤100 字、只含题面与标签、不含多余字段', () => {
  const q = buildOnlineQuery({ stem_plain: Q.stem_plain.repeat(6), knowledge_points: Q.knowledge_points })
  assert.ok(q.length <= 100, `query length=${q.length}`)
  assert.ok(q.includes('"一元二次不等式"'))
  assert.ok(q.includes('相似题'))
  const short = buildOnlineQuery({ stem_plain: '$x^2$ 求最值', knowledge_points: [] })
  assert.ok(!short.includes('$'))
  assert.ok(!/\n/.test(short))
})

test('黑名单：搜索引擎结果页/登录页/非 http 一律拦', () => {
  assert.equal(isBlacklisted('https://www.bing.com/search?q=x'), true)
  assert.equal(isBlacklisted('https://www.baidu.com/s?wd=x'), true)
  assert.equal(isBlacklisted('https://example.com/login?next=/'), true)
  assert.equal(isBlacklisted('javascript:alert(1)'), true)
  assert.equal(isBlacklisted('https://www.zxxk.com/soft/1001.html'), false)
  assert.equal(isBlacklisted('https://zujuan.xkw.com/1q2002.html'), false)
})

test('后处理：伪造 URL（不在检索结果集）被丢弃并计数', () => {
  const out = finalizeOnlineCandidates({
    question: Q,
    searchResults: SEARCH,
    modelItems: [{ url: 'https://evil.example.com/fake', stem_summary: '二次函数最值', knowledge_points: ['分类讨论'], relevance: 0.9 }],
    bankItems: [],
  })
  assert.equal(out.items.length, 0)
  assert.equal(out.dropped.fabricated_url, 1)
})

test('后处理：合法项字段齐全、置信度 medium、confidence_reason 含固定尾句与域名', () => {
  const out = finalizeOnlineCandidates({
    question: Q,
    searchResults: SEARCH,
    modelItems: [
      { url: SEARCH[0].url, title: SEARCH[0].title, stem_summary: '求二次函数 f(x)=x^2-2x+3 在区间 [0,3] 上的最小值', knowledge_points: ['分类讨论', '不在词表的标签'], relevance: 0.78, reason: '同知识点' },
    ],
    bankItems: [],
  })
  assert.equal(out.items.length, 1)
  const it = out.items[0]
  assert.equal(it.origin, 'online')
  assert.equal(it.verified, false)
  assert.equal(it.source.type, 'web')
  assert.equal(it.source.url, SEARCH[0].url)
  assert.equal(it.source.site, 'www.zxxk.com')
  assert.ok(it.id.startsWith('web:') && it.id.length === 14)
  assert.deepEqual(it.shared_tags, ['分类讨论'])
  assert.equal(it.confidence, 'medium')
  // tagMatch = 1/2 = 0.5, relevance 0.78 → 0.65
  assert.equal(it.score, 0.65)
  assert.ok(it.confidence_reason.includes('联网补充，未经题库互校'))
  assert.ok(it.confidence_reason.includes('www.zxxk.com'))
  assert.ok(it.confidence_reason.includes('DeepSeek relevance 0.78'))
  assert.ok(it.confidence_reason.includes('标签命中 0.50'))
  assert.ok(it.match_basis.includes('web:www.zxxk.com'))
  assert.equal(it.knowledge_points.length, 1)
  assert.ok(it.recommend_reason.includes('www.zxxk.com'))
})

test('后处理：重复 URL / 与题库题干过近 → duplicate；黑名单 → blacklist', () => {
  const bankItems: SimilarItem[] = [
    {
      id: 'M-QDR-001',
      origin: 'bank',
      stem: '求二次函数 f(x)=x^2-2x+3 在区间 [0,3] 上的最小值',
      knowledge_points: ['分类讨论'],
      shared_tags: ['分类讨论'],
      topic: 'quadratic',
      difficulty: 2,
      score: 0.7,
      confidence: 'high',
      confidence_reason: 'x',
      match_basis: [],
      recommend_reason: 'x',
      source: { type: 'self_bank', site: null, title: null, url: null, fetched_at: null },
      verified: true,
    },
  ]
  const out = finalizeOnlineCandidates({
    question: Q,
    searchResults: [...SEARCH, { title: '登录', url: 'https://passport.zxxk.com/login', snippet: '' }],
    modelItems: [
      // 与题库题干几乎相同 → duplicate
      { url: SEARCH[0].url, stem_summary: '求二次函数 f(x)=x^2-2x+3 在区间 [0,3] 上的最小值', knowledge_points: ['分类讨论'], relevance: 0.8 },
      // 黑名单
      { url: 'https://passport.zxxk.com/login', stem_summary: '登录页', knowledge_points: [], relevance: 0.5 },
      // 合法
      { url: SEARCH[1].url, stem_summary: '含参二次函数分类讨论例题', knowledge_points: ['分类讨论'], relevance: 0.7 },
      // 同 URL 第二次 → duplicate
      { url: SEARCH[1].url, stem_summary: '另一个摘要', knowledge_points: [], relevance: 0.6 },
    ],
    bankItems,
  })
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].source.url, SEARCH[1].url)
  assert.equal(out.dropped.duplicate, 2)
  assert.equal(out.dropped.blacklist, 1)
})

test('后处理：maxExtra 限制、模型返回空 → 空列表、大小写/缺字段安全', () => {
  const empty = finalizeOnlineCandidates({ question: Q, searchResults: SEARCH, modelItems: [], bankItems: [] })
  assert.deepEqual(empty.items, [])
  const capped = finalizeOnlineCandidates({
    question: Q,
    searchResults: SEARCH,
    modelItems: SEARCH.map((s, i) => ({ url: s.url, stem_summary: `完全不同题干编号${i}`, knowledge_points: [], relevance: 0.5 })),
    bankItems: [],
    maxExtra: 1,
  })
  assert.equal(capped.items.length, 1)
  assert.equal(capped.items[0].confidence, 'low')
  assert.equal(capped.items[0].verified, false)
})

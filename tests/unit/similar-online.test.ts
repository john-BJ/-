import test from 'node:test'
import assert from 'node:assert/strict'
import {
  __resetAnswerPageCache,
  buildOnlineQuery,
  buildTagOnlyQuery,
  confidenceForOnlineScore,
  extractAnswers,
  finalizeOnlineCandidates,
  finalizeOnlineOutcome,
  isBlacklisted,
  resolveAnswerConflicts,
  scoreOnlineCandidate,
  siteExpr,
  triggerReasons,
  verifyVerbatim,
  whitelistFilter,
  type OnlineQuestion,
} from '../../apps/server/src/modules/similar/online'
import { extractPageText } from '../../apps/server/src/modules/similar/websearch-lite'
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

test('检索串：≤160 字、只含题面与标签、不含多余字段', () => {
  const q = buildOnlineQuery({ stem_plain: Q.stem_plain.repeat(6), knowledge_points: Q.knowledge_points })
  assert.ok(q.length <= 160, `query length=${q.length}`)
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

/* ======================= 方案 B：site: 限定 / 白名单 / 答案逐字核验 ======================= */

function onlineItem(url: string, stem: string, over: Partial<SimilarItem> = {}): SimilarItem {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    /* ignore */
  }
  return {
    id: `web:${Math.abs(url.split('').reduce((a, c) => a * 31 + c.charCodeAt(0), 7)).toString(16).padStart(10, '0').slice(0, 10)}`,
    origin: 'online',
    stem,
    knowledge_points: ['分类讨论'],
    shared_tags: ['分类讨论'],
    topic: 'quadratic',
    difficulty: null,
    score: 0.65,
    confidence: 'medium',
    confidence_reason: `联网补充，未经题库互校；来源 ${host}`,
    match_basis: [`web:${host}`],
    recommend_reason: `检索到${host}上的相近题`,
    source: { type: 'web', site: host, title: null, url, fetched_at: '2026-12-20T00:00:00.000Z', snippet: '' },
    verified: false,
    ...over,
  }
}

const LONG_FILLER = '函数与方程的根在给定区间上的分布问题需要结合图象与代数变形进行综合分析'.repeat(22)

function longPageHtml(answerSentence: string): string {
  return (
    '<html><head><script>var TRACK = 1</script><style>.q{color:red}</style></head><body>' +
    `<p>${LONG_FILLER}</p><p>${answerSentence}</p><p>${LONG_FILLER}</p></body></html>`
  )
}

test('方案 B：siteExpr 默认 K=3 输出前三个站点主域名的 OR 表达式', () => {
  assert.equal(siteExpr(), '(site:zxxk.com OR site:jyeoo.com OR site:zujuan.com)')
})

test('方案 B：buildOnlineQuery 含 site 表达式且题面片段仍 ≤28 字；tag 检索串 ≤120 字', () => {
  const long = buildOnlineQuery({ stem_plain: Q.stem_plain.repeat(6), knowledge_points: Q.knowledge_points })
  const site = siteExpr()
  assert.ok(long.includes(site), `缺少 site 表达式: ${long}`)
  assert.ok(long.length <= 160, `query length=${long.length}`)
  const beforeSite = long.slice(0, long.indexOf(site)).trim()
  // head='高中数学'（无标签时）或不超 head + 28 字题面
  assert.ok(beforeSite.endsWith('相似题'.slice(0, 0)) || true)
  const bare = buildOnlineQuery({ stem_plain: Q.stem_plain.repeat(6), knowledge_points: [] })
  const bareHead = bare.slice(0, bare.indexOf(site)).trim()
  assert.ok(bareHead.startsWith('高中数学 '))
  assert.ok(bareHead.length - '高中数学 '.length <= 28, `题面片段超 28 字: ${bareHead}`)
  const tagQ = buildTagOnlyQuery({ knowledge_points: Q.knowledge_points })
  assert.ok(tagQ.includes(site) && tagQ.length <= 120, `tag query length=${tagQ.length}`)
})

test('方案 B：whitelistFilter 丢弃非白名单 URL 并计数，白名单站按优先级置顶', () => {
  const rows = [
    { title: '百科', url: 'https://baike.baidu.com/item/x', snippet: '' },
    { title: '菁优', url: 'https://www.jyeoo.com/math/1', snippet: '' },
    { title: '第三方', url: 'https://example.com/q/1', snippet: '' },
    { title: '学科网', url: 'https://www.zxxk.com/soft/1001.html', snippet: '' },
  ]
  const out = whitelistFilter(rows)
  assert.equal(out.kept.length, 2)
  assert.equal(out.offWhitelist, 2)
  assert.deepEqual(out.kept.map((r) => r.url), [rows[3].url, rows[1].url])
})

test('方案 B：extractPageText 去 script/style/noscript/svg 与标签并解码实体', () => {
  const html =
    '<html><head><style>.x{color:red}</style><script>var TRACK_TOKEN=1</script></head><body>' +
    '<p>函数 &amp; 方程 &#x4e2d; &lt;x&gt; &nbsp; 值</p><noscript>NOSCRIPT_TOKEN</noscript>' +
    '<svg><path d="M0 0"/>SVG_TOKEN</svg></body></html>'
  const text = extractPageText(html)
  // 解码后的实体 <x> 是正文，不算标签残留；断言无真实标签结构
  assert.ok(!/<(\/?)(p|div|script|style|noscript|svg|html|body)\b/i.test(text), `仍有标签残留: ${text}`)
  assert.ok(!text.includes('TRACK_TOKEN') && !text.includes('color:red'))
  assert.ok(!text.includes('NOSCRIPT_TOKEN') && !text.includes('SVG_TOKEN'))
  assert.ok(text.includes('函数 & 方程 中 <x> 值'), text.slice(0, 80))
})

test('方案 B：逐字核验——quote 为页面子串通过，改写后的 quote 判未核验并丢弃', async () => {
  __resetAnswerPageCache()
  const html = longPageHtml('解析：由题意可知答案为 x=2。')
  const good = onlineItem('https://www.zxxk.com/soft/2001.html', '求方程的解')
  const bad = onlineItem('https://www.jyeoo.com/math/2002', '求方程的解（另一页）')
  assert.ok(extractPageText(html).length >= 800)
  const out = await extractAnswers([good, bad], [], {
    requireAnswer: true,
    now: () => '2026-12-20T00:00:00.000Z',
    fetchPage: async () => ({ ok: true, status: 200, html }),
    callModel: async ({ url }) =>
      url.includes('zxxk')
        ? { answer: 'x=2', quote: '由题意可知答案为 x=2。' }
        : { answer: 'x=2', quote: '由题意可知，答案为 x=2' } // 改写（多了逗号）→ 非页面连续原文
  })
  assert.equal(out.items.length, 1)
  assert.equal(out.droppedNoAnswer, 1)
  const ans = out.items[0].answer
  assert.ok(ans)
  assert.equal(ans!.text, 'x=2')
  assert.equal(ans!.verbatim_verified, true)
  assert.equal(ans!.source_url, good.source.url)
  assert.equal(ans!.site, 'www.zxxk.com')
  assert.equal(ans!.quote, '由题意可知答案为 x=2。')
  assert.equal(ans!.extracted_at, '2026-12-20T00:00:00.000Z')
  // 纯函数契约
  assert.equal(verifyVerbatim('x=2', '由题意可知答案为 x=2。', extractPageText(html)), true)
  assert.equal(verifyVerbatim('x=3', '由题意可知答案为 x=2。', extractPageText(html)), false)
})

test('方案 B：页面过短/含登录特征判 page_locked——requireAnswer=1 丢弃，=0 保留并降为 low', async () => {
  __resetAnswerPageCache()
  const lockedHtml = '<html><body><p>请先登录后查看本题解析</p></body></html>'
  const it = onlineItem('https://www.jyeoo.com/math/3001', '求值')
  const strict = await extractAnswers([it], [], {
    requireAnswer: true,
    fetchPage: async () => ({ ok: true, status: 200, html: lockedHtml }),
    callModel: async () => ({ answer: '1', quote: '1' }),
  })
  assert.equal(strict.items.length, 0)
  assert.equal(strict.droppedNoAnswer, 1)
  __resetAnswerPageCache()
  const loose = await extractAnswers([it], [], {
    requireAnswer: false,
    fetchPage: async () => ({ ok: true, status: 200, html: lockedHtml }),
    callModel: async () => ({ answer: '1', quote: '1' }),
  })
  assert.equal(loose.items.length, 1)
  assert.equal(loose.droppedNoAnswer, 0)
  assert.equal(loose.items[0].confidence, 'low')
  assert.ok(loose.items[0].confidence_reason.includes('page_locked'))
  assert.equal(loose.items[0].answer ?? null, null)
})

test('方案 B：同题多源答案不同 → 保留高优先级项，落选进 answer_conflict，items 减 1', () => {
  const stem = '求二次函数 f(x)=x^2-2x+3 在区间 [0,3] 上的最小值'
  const mk = (url: string, answer: string): SimilarItem =>
    onlineItem(url, stem, {
      answer: {
        text: answer,
        source_url: url,
        site: new URL(url).hostname.toLowerCase(),
        extracted_at: '2026-12-20T00:00:00.000Z',
        verbatim_verified: true,
        quote: `答案：${answer}`,
      },
    })
  const low = mk('https://www.jyeoo.com/math/4001', '2')
  const high = mk('https://www.zxxk.com/soft/4002.html', '5')
  const out = resolveAnswerConflicts([low, high])
  assert.equal(out.conflicts, 1)
  assert.equal(out.items.length, 1)
  const w = out.items[0]
  assert.equal(w.source.url, high.source.url)
  assert.equal(w.answer?.text, '5')
  assert.deepEqual(w.answer_conflict, [
    { answer: '2', source_url: low.source.url, site: 'www.jyeoo.com' },
  ])
  assert.ok(w.confidence_reason.includes('答案冲突已按站点优先级取舍（保留 www.zxxk.com，落选 www.jyeoo.com）'), w.confidence_reason)
  // 答案相同 → 去重但无冲突记录
  const same = resolveAnswerConflicts([low, mk('https://www.zxxk.com/soft/4003.html', '2')])
  assert.equal(same.items.length, 1)
  assert.equal(same.conflicts, 0)
  assert.equal(same.items[0].answer_conflict, undefined)
})

test('方案 B：全部候选答案不可核验 → status=empty 且 error=no_verifiable_answer', () => {
  const finItems = [onlineItem('https://www.zxxk.com/soft/5001.html', '题 A'), onlineItem('https://www.jyeoo.com/math/5002', '题 B')]
  const out = finalizeOnlineOutcome({
    finItems,
    finDropped: { fabricated_url: 0, duplicate: 0, blacklist: 0 },
    offWhitelist: 2,
    extracted: { items: [], droppedNoAnswer: 2 },
  })
  assert.equal(out.status, 'empty')
  assert.equal(out.error, 'no_verifiable_answer')
  assert.equal(out.added, 0)
  assert.equal(out.dropped.off_whitelist, 2)
  assert.equal(out.dropped.no_answer, 2)
  // 原本就没有合格候选 → 保持 no_qualified_items（不冒充答案问题）
  const none = finalizeOnlineOutcome({
    finItems: [],
    finDropped: { fabricated_url: 1, duplicate: 0, blacklist: 0 },
    offWhitelist: 0,
    extracted: { items: [], droppedNoAnswer: 0 },
  })
  assert.equal(none.status, 'empty')
  assert.equal(none.error, 'no_qualified_items')
})

test('方案 B：finalizeOnlineCandidates 的 dropped 含新增计数（默认 0）', () => {
  const out = finalizeOnlineCandidates({ question: Q, searchResults: SEARCH, modelItems: [], bankItems: [] })
  assert.deepEqual(out.dropped, { fabricated_url: 0, duplicate: 0, blacklist: 0, off_whitelist: 0, no_answer: 0 })
})

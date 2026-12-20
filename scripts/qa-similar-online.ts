/**
 * T4 离线契约验收（不联网、不调模型）：用 fixture 驱动 finalizeOnlineCandidates，
 * 校验「URL 必须在检索结果集内」「置信度封顶 medium」「字段齐全」「固定尾句」等硬约束。
 *
 * 用法：pnpm exec tsx scripts/qa-similar-online.ts
 */
import {
  __resetAnswerPageCache,
  buildOnlineQuery,
  confidenceForOnlineScore,
  extractAnswers,
  finalizeOnlineCandidates,
  finalizeOnlineOutcome,
  resolveAnswerConflicts,
  siteExpr,
  triggerReasons,
  whitelistFilter,
  type OnlineQuestion,
} from '../apps/server/src/modules/similar/online'
import { extractPageText } from '../apps/server/src/modules/similar/websearch-lite'
import type { CallTrace } from '../apps/server/src/gateway'
import type { SimilarItem } from '../apps/server/src/types'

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

const REQUIRED: (keyof SimilarItem)[] = [
  'id',
  'origin',
  'stem',
  'knowledge_points',
  'shared_tags',
  'topic',
  'difficulty',
  'score',
  'confidence',
  'confidence_reason',
  'match_basis',
  'recommend_reason',
  'source',
  'verified',
]

let failed = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) console.log('  ✓', name, detail)
  else {
    failed++
    console.log('  ✗', name, detail)
  }
}

function validateContract(items: SimilarItem[]): string[] {
  const problems: string[] = []
  for (const it of items) {
    const missing = REQUIRED.filter((k) => {
      const v = it[k]
      if (v === undefined) return true
      if (v === null) return !(k === 'topic' || k === 'difficulty')
      return false
    })
    if (missing.length) problems.push(`${it.id} 缺字段 ${missing.join(',')}`)
    if (it.origin !== 'online') problems.push(`${it.id} origin!=online`)
    if (!it.id.startsWith('web:') || it.id.length !== 14) problems.push(`${it.id} id 规则不符`)
    if (it.confidence === 'high') problems.push(`${it.id} 联网项不得为 high`)
    if (!['medium', 'low'].includes(it.confidence)) problems.push(`${it.id} confidence 非法`)
    if (it.verified !== false) problems.push(`${it.id} verified 应为 false`)
    if (it.source.type !== 'web') problems.push(`${it.id} source.type 应为 web`)
    if (!/^https?:\/\//.test(String(it.source.url ?? ''))) problems.push(`${it.id} source.url 非 http(s)`)
    if (!it.source.url || !SEARCH.some((s) => s.url === it.source.url)) problems.push(`${it.id} source.url 不在检索结果集`)
    if (!String(it.confidence_reason).includes('联网补充，未经题库互校')) problems.push(`${it.id} confidence_reason 缺固定尾句`)
    if (!it.source.site || !String(it.confidence_reason).includes(it.source.site)) problems.push(`${it.id} confidence_reason 缺来源域名`)
    if (!it.source.fetched_at) problems.push(`${it.id} 缺 fetched_at`)
  }
  return problems
}

/* 1) 触发判定：6 组合 */
const t = (highConfCount: number, bankItemCount = 4, totalCandidates = 937, limit = 5, top1Score = 0.8) =>
  triggerReasons({ highConfCount, bankItemCount, totalCandidates, limit, top1Score })
check('触发：high_conf_count=0 → 触发', t(0).length >= 1)
check('触发：high_conf_count=1 → 触发', t(1).some((x) => x.includes('high_conf_count=1<3')))
check('触发：high_conf_count=2 → 触发', t(2).length >= 1)
check('触发：high_conf_count=3 → 不触发', t(3).length === 0)
check('触发：C2 候选耗尽且 < limit', triggerReasons({ highConfCount: 3, bankItemCount: 2, totalCandidates: 2, limit: 5, top1Score: 0.9 }).length >= 1)
check('触发：C3 top1 < 0.62 作为独立 reason', t(1, 4, 937, 5, 0.41).some((x) => x.includes('top1_score=0.41<0.62')))

/* 2) 伪造 URL 被丢弃 */
const fab = finalizeOnlineCandidates({
  question: Q,
  searchResults: SEARCH,
  modelItems: [{ url: 'https://fake.example.com/q', stem_summary: '来路不明的题', knowledge_points: ['分类讨论'], relevance: 0.95 }],
  bankItems: [],
})
check('伪造 URL 丢弃并计数 fabricated_url=1', fab.items.length === 0 && fab.dropped.fabricated_url === 1, JSON.stringify(fab.dropped))

/* 3) 合格项契约 */
const ok = finalizeOnlineCandidates({
  question: Q,
  searchResults: SEARCH,
  modelItems: [
    { url: SEARCH[0].url, title: SEARCH[0].title, stem_summary: '求二次函数 f(x)=x^2-2x+3 在 [0,3] 的最小值', knowledge_points: ['分类讨论'], relevance: 0.78, reason: '同知识点' },
  ],
  bankItems: [],
})
const bad1 = validateContract(ok.items)
check('合格项：字段齐全 + 来源标注 + medium 封顶', ok.items.length === 1 && bad1.length === 0, bad1.join('；') || `score=${ok.items[0]?.score} conf=${ok.items[0]?.confidence}`)

/* 4) 置信度封顶规则：满分也不得 high */
check('置信度：score 满分仍为 medium（不得 high）', confidenceForOnlineScore(1) === 'medium' && confidenceForOnlineScore(0.59) === 'low')

/* 5) 检索串 ≤100 字且不含额外字段 */
const qstr = buildOnlineQuery({ stem_plain: Q.stem_plain.repeat(5), knowledge_points: Q.knowledge_points })
check(
  '检索串 ≤160 字、含标签/固定尾巴/site 白名单表达式',
  qstr.length <= 160 && qstr.includes('"一元二次不等式"') && qstr.includes('相似题') && qstr.includes(siteExpr()),
  `len=${qstr.length} site=${siteExpr()}`,
)

/* 6) 契约校验器能抓违规（反向自检） */
const fakeBad: SimilarItem[] = [{ ...ok.items[0], confidence: 'high' } as SimilarItem]
check('契约校验器：confidence=high 会报错', validateContract(fakeBad).some((p) => p.includes('不得为 high')))

/* 7) 黑名单 / 重复计数 */
const dup = finalizeOnlineCandidates({
  question: Q,
  searchResults: [...SEARCH, { title: '登录', url: 'https://passport.zxxk.com/login', snippet: '' }],
  modelItems: [
    { url: 'https://passport.zxxk.com/login', stem_summary: '登录页', knowledge_points: [], relevance: 0.5 },
    { url: SEARCH[1].url, stem_summary: '含参二次函数分类讨论例题', knowledge_points: ['分类讨论'], relevance: 0.7 },
    { url: SEARCH[1].url, stem_summary: '另一个摘要', knowledge_points: [], relevance: 0.6 },
  ],
  bankItems: [],
})
check('黑名单与重复 URL 计数正确', dup.items.length === 1 && dup.dropped.blacklist === 1 && dup.dropped.duplicate === 1, JSON.stringify(dup.dropped))

/* 8) 方案 B：白名单过滤 / 页面文本 / 答案逐字核验 / 冲突取舍（全部离线 fixture） */
console.log('\n[方案 B] site 表达式：', siteExpr())
const wl = whitelistFilter([
  ...SEARCH,
  { title: '百科', url: 'https://baike.baidu.com/item/x', snippet: '' },
  { title: '第三方', url: 'https://example.com/q/1', snippet: '' },
])
check('白名单过滤：保留白名单、丢弃非白名单并计数', wl.kept.length === 2 && wl.offWhitelist === 2, `kept=${wl.kept.length} off_whitelist=${wl.offWhitelist}`)
check('白名单过滤：结果按站点优先级置顶（学科网在组卷网前）', wl.kept[0]?.url === SEARCH[0].url, wl.kept.map((r) => r.url).join(' , '))

const FILLER = '函数与方程的根在给定区间上的分布问题需要结合图象与代数变形进行综合分析'.repeat(22)
const pageHtml = `<html><head><script>var T=1</script><style>.x{color:red}</style></head><body><p>${FILLER}</p><p>解析：由题意可知答案为 x=2。</p><p>${FILLER}</p></body></html>`
const pageText = extractPageText(pageHtml)
check('extractPageText：去脚本样式、无标签残留、长度 ≥800', pageText.length >= 800 && !/<(script|style|p)\b/i.test(pageText), `len=${pageText.length}`)

const mkOnline = (url: string, stem: string, answer?: string): SimilarItem => {
  const site = new URL(url).hostname.toLowerCase()
  return {
    id: 'web:qa' + site.length + '00000',
    origin: 'online',
    stem,
    knowledge_points: ['分类讨论'],
    shared_tags: ['分类讨论'],
    topic: 'quadratic',
    difficulty: null,
    score: 0.65,
    confidence: 'medium',
    confidence_reason: `联网补充，未经题库互校；来源 ${site}`,
    match_basis: [`web:${site}`],
    recommend_reason: `检索到${site}上的相近题`,
    source: { type: 'web', site, title: null, url, fetched_at: '2026-12-20T00:00:00.000Z', snippet: '' },
    verified: false,
    ...(answer
      ? {
          answer: {
            text: answer,
            source_url: url,
            site,
            extracted_at: '2026-12-20T00:00:00.000Z',
            verbatim_verified: true,
            quote: `答案：${answer}`,
          },
        }
      : {}),
  }
}

const trace: CallTrace[] = []
__resetAnswerPageCache()
const extracted = await extractAnswers(
  [mkOnline('https://www.zxxk.com/soft/qa1.html', '题一'), mkOnline('https://www.jyeoo.com/math/qa2', '题二')],
  trace,
  {
    requireAnswer: true,
    now: () => '2026-12-20T00:00:00.000Z',
    fetchPage: async () => ({ ok: true, status: 200, html: pageHtml }),
    callModel: async ({ url }) =>
      url.includes('zxxk')
        ? { answer: 'x=2', quote: '由题意可知答案为 x=2。' }
        : { answer: 'x=2', quote: '由题意可知，答案为 x=2' },
  },
)
check(
  '答案逐字核验：页面原文子串通过，改写 quote 被丢弃并计 no_answer',
  extracted.items.length === 1 && extracted.droppedNoAnswer === 1 && extracted.items[0].answer?.verbatim_verified === true,
  `verified=${extracted.items.length} dropped_no_answer=${extracted.droppedNoAnswer}`,
)
console.log('  · 答案核验 trace：', trace.map((t) => `${t.role}@${t.model}(${t.ms}ms)`).join(' | '))
const a0 = extracted.items[0]?.answer
check(
  '答案字段：source_url=条目 URL、含 site/quote/extracted_at',
  Boolean(a0 && a0.source_url === extracted.items[0].source.url && a0.site === 'www.zxxk.com' && a0.quote.length <= 200 && a0.extracted_at),
  a0 ? `site=${a0.site} quote=${a0.quote}` : '无答案',
)

const conflictOut = resolveAnswerConflicts([
  mkOnline('https://www.jyeoo.com/math/c1', '求最小值', '2'),
  mkOnline('https://www.zxxk.com/soft/c2.html', '求最小值', '5'),
])
check(
  '同题多源答案冲突：保留学科网，落选菁优记入 answer_conflict',
  conflictOut.items.length === 1 &&
    conflictOut.items[0].source.site === 'www.zxxk.com' &&
    conflictOut.items[0].answer_conflict?.[0]?.site === 'www.jyeoo.com' &&
    conflictOut.items[0].confidence_reason.includes('答案冲突已按站点优先级取舍'),
  JSON.stringify(conflictOut.items[0]?.answer_conflict ?? []),
)

const emptyOut = finalizeOnlineOutcome({
  finItems: [mkOnline('https://www.zxxk.com/soft/e1.html', '题三')],
  finDropped: { fabricated_url: 0, duplicate: 0, blacklist: 0 },
  offWhitelist: 1,
  extracted: { items: [], droppedNoAnswer: 1 },
})
check(
  '全部候选不可核验：status=empty、error=no_verifiable_answer、dropped 汇总 off_whitelist/no_answer',
  emptyOut.status === 'empty' && emptyOut.error === 'no_verifiable_answer' && emptyOut.dropped.off_whitelist === 1 && emptyOut.dropped.no_answer === 1,
  JSON.stringify({ status: emptyOut.status, error: emptyOut.error, dropped: emptyOut.dropped }),
)

console.log(`\n${failed === 0 ? '✓ 类似题联网补充契约验收通过' : `✗ 契约验收失败 ${failed} 项`}`)
process.exit(failed === 0 ? 0 : 1)

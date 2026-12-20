/**
 * T4 离线契约验收（不联网、不调模型）：用 fixture 驱动 finalizeOnlineCandidates，
 * 校验「URL 必须在检索结果集内」「置信度封顶 medium」「字段齐全」「固定尾句」等硬约束。
 *
 * 用法：pnpm exec tsx scripts/qa-similar-online.ts
 */
import {
  buildOnlineQuery,
  confidenceForOnlineScore,
  finalizeOnlineCandidates,
  triggerReasons,
  type OnlineQuestion,
} from '../apps/server/src/modules/similar/online'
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
check('检索串 ≤100 字且含标签与固定尾巴', qstr.length <= 100 && qstr.includes('"一元二次不等式"') && qstr.includes('相似题'))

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

console.log(`\n${failed === 0 ? '✓ 类似题联网补充契约验收通过' : `✗ 契约验收失败 ${failed} 项`}`)
process.exit(failed === 0 ? 0 : 1)

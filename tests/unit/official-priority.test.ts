import test from 'node:test'
import assert from 'node:assert/strict'
import { env } from '../../apps/server/src/env'
import { sitesByPriority, siteOfUrl, siteFilterFor, sortHitsByAuthority, AUTHORITATIVE_SITES } from '../../apps/server/src/modules/official/sites'
import { searchForSite } from '../../apps/server/src/modules/official/search'
import { clearOfficialCache, lookupOfficialSolution, type OfficialDeps } from '../../apps/server/src/modules/official/index'
import type { SiteSearchOutcome } from '../../apps/server/src/modules/official/search'

function cand(site: ReturnType<typeof sitesByPriority>[number]) {
  return {
    site: site.id,
    siteName: site.name,
    url: `https://www.${site.hosts[0]}/q/1.html`,
    title: `${site.name} 题目`,
    snippet: '原题及答案',
    priority: site.priority,
  }
}

test('权威题源：10 个指定站点 + 青师帮兼容项，优先级 1..11', () => {
  const expected: [string, string, number][] = [
    ['https://www.zxxk.com/soft/1.html', '学科网', 1],
    ['https://zujuan.xkw.com/1q1.html', '学科网', 1],
    ['https://www.jyeoo.com/math/ques/detail/1', '菁优网', 2],
    ['https://www.zujuan.com/question/1', '组卷网', 3],
    ['https://www.21cnjy.com/H/1/1.shtml', '21世纪教育网', 4],
    ['https://www.ks5u.com/down/1', '高考资源网', 5],
    ['https://www.zhongkao.com/e/1.shtml', '中考网', 6],
    ['https://www.ixueyi.com/1.html', '爱学网', 7],
    ['https://www.jd100.com/1.html', '简单学习网', 8],
    ['https://www.zgkao.com/1.html', 'zgkao', 9],
    ['https://www.gaokzx.com/1.html', 'gaokzx', 10],
    ['https://www.qingshibang.com/t/1', '青师帮', 11],
  ]
  for (const [url, name, priority] of expected) {
    const s = siteOfUrl(url)
    assert.ok(s, url)
    assert.equal(s!.name, name, url)
    assert.equal(s!.priority, priority, url)
  }
  assert.equal(siteOfUrl('https://zhidao.baidu.com/question/1'), null)
  assert.equal(siteOfUrl('https://www.zuoyebang.com/x.html'), null)
  assert.equal(siteOfUrl('not-a-url'), null)
  assert.equal(AUTHORITATIVE_SITES.length, 11)
  assert.deepEqual(sitesByPriority().slice(0, 3).map((s) => s.id), ['zxxk', 'jyeoo', 'zujuan'])
})

test('权威题源：siteFilterFor 只包含当前站点', () => {
  const zxxk = sitesByPriority()[0]
  assert.equal(siteFilterFor(zxxk), '(site:zxxk.com OR site:zujuan.xkw.com)')
  const jyeoo = sitesByPriority().find((s) => s.id === 'jyeoo')!
  assert.equal(siteFilterFor(jyeoo), 'site:jyeoo.com')
})

test('通用检索排序：白名单按优先级置顶，其余保序在后', () => {
  const rows = [
    { url: 'https://zhidao.baidu.com/1', tag: 'a' },
    { url: 'https://www.jyeoo.com/1', tag: 'b' },
    { url: 'https://www.zxxk.com/1', tag: 'c' },
  ]
  const sorted = sortHitsByAuthority(rows)
  assert.deepEqual(sorted.map((r) => r.tag), ['c', 'b', 'a'])
})

test('单站检索：只保留当前站点域名，查询带 site: 限定', async () => {
  const jyeoo = sitesByPriority().find((s) => s.id === 'jyeoo')!
  const queries: string[] = []
  const out = await searchForSite('已知函数 f(x)=x^2+1', jyeoo, [], {
    searchRows: async (q) => {
      queries.push(q)
      return [
        { url: 'https://www.zxxk.com/soft/1.html', title: '学科网', snippet: '' },
        { url: 'https://www.jyeoo.com/math/1', title: '菁优网', snippet: 'ok' },
      ]
    },
  })
  assert.equal(out.outcome, 'candidates')
  assert.equal(out.candidates.length, 1)
  assert.equal(out.candidates[0].siteName, '菁优网')
  assert.ok(queries[0].includes('site:jyeoo.com'))
  assert.ok(!queries[0].includes('zxxk.com'))
})

function stubDeps(over: Partial<OfficialDeps> = {}): OfficialDeps {
  return {
    bypassMode: true,
    sites: () => sitesByPriority(),
    fetchPage: async () => ({ ok: true, status: 200, text: '题面与官方解答'.repeat(60), ms: 1 }),
    extract: async () => ({
      same_question: true,
      answer: 'B',
      method: '直接法',
      nodes: [{ node_id: 'official-1', goal: '得出结论', formula: 'B', depends_on: [], common_errors: ['跳步'] }],
      derivation: [],
      analysis: '由条件可得 B。',
      confidence: 0.92,
      reason: '同题',
    }),
    ...over,
  }
}

test('官方题源：P1 命中即停，不请求后续站点', async () => {
  clearOfficialCache()
  const calls: string[] = []
  const res = await lookupOfficialSolution(
    'P1命中测试：已知集合 A={1,2}，求 A∪B',
    [],
    stubDeps({
      searchForSite: async (_stem, site): Promise<SiteSearchOutcome> => {
        calls.push(site.id)
        if (site.id === 'zxxk') return { site, candidates: [cand(site)], outcome: 'candidates', ms: 1 }
        return { site, candidates: [], outcome: 'no_result', ms: 1, note: '检索无结果' }
      },
    }),
  )
  assert.equal(res.found, true)
  assert.equal(res.site_name, '学科网')
  assert.equal(res.priority, 1)
  assert.deepEqual(calls, ['zxxk'])
  assert.equal(res.solution?.answer, 'B')
  assert.equal(res.analysis, '由条件可得 B。')
  assert.deepEqual(res.sites_tried, ['学科网'])
})

test('官方题源：P1 无结果 → 继续 P2 并命中', async () => {
  clearOfficialCache()
  const calls: string[] = []
  const res = await lookupOfficialSolution(
    'P2命中测试：已知函数 f(x)=2^x，比较大小',
    [],
    stubDeps({
      searchForSite: async (_stem, site): Promise<SiteSearchOutcome> => {
        calls.push(site.id)
        if (site.id === 'jyeoo') return { site, candidates: [cand(site)], outcome: 'candidates', ms: 1 }
        return { site, candidates: [], outcome: 'no_result', ms: 1, note: '检索无结果' }
      },
    }),
  )
  assert.equal(res.found, true)
  assert.equal(res.site_name, '菁优网')
  assert.equal(res.priority, 2)
  assert.deepEqual(calls, ['zxxk', 'jyeoo'])
})

test('官方题源：全 miss 时 notice 动态列出站点与数量，不再硬编码两个站', async () => {
  clearOfficialCache()
  const res = await lookupOfficialSolution(
    '全miss测试：已知向量 a=(1,2)，求 |a|',
    [],
    stubDeps({
      searchForSite: async (_stem, site): Promise<SiteSearchOutcome> => ({
        site,
        candidates: [],
        outcome: 'no_result',
        ms: 1,
        note: '检索无结果',
      }),
    }),
  )
  assert.equal(res.found, false)
  assert.equal(res.answer, null)
  assert.ok(res.notice.includes('已按优先级检索 11/11 个权威题库'))
  assert.ok(res.notice.includes('学科网'))
  assert.ok(res.notice.includes('菁优网'))
  assert.ok(!res.notice.includes('青师帮/学科网'))
  assert.equal(res.sites_tried?.length, 11)
})

test('官方题源：预算耗尽即停，并说明剩余未查站点', async () => {
  clearOfficialCache()
  let t = 0
  const calls: string[] = []
  const res = await lookupOfficialSolution(
    '预算测试：已知 a>0，b>0，求 a+b 的最小值',
    [],
    stubDeps({
      now: () => t,
      budgetMs: 50,
      searchForSite: async (_stem, site): Promise<SiteSearchOutcome> => {
        calls.push(site.id)
        t += 100
        return { site, candidates: [], outcome: 'no_result', ms: 100, note: '检索无结果' }
      },
    }),
  )
  assert.equal(res.found, false)
  assert.deepEqual(calls, ['zxxk'])
  assert.ok(res.notice.includes('剩余 10 个站点未查'))
  assert.ok(res.notice.includes('超出检索预算'))
})

test('官方题源：同一题面命中缓存，不重复检索', async () => {
  clearOfficialCache()
  let searchCalls = 0
  const deps = stubDeps({
    searchForSite: async (_stem, site): Promise<SiteSearchOutcome> => {
      searchCalls++
      if (site.id === 'zxxk') return { site, candidates: [cand(site)], outcome: 'candidates', ms: 1 }
      return { site, candidates: [], outcome: 'no_result', ms: 1 }
    },
  })
  const stem = '缓存测试：求函数 y=x^2-2x 的单调递增区间'
  const first = await lookupOfficialSolution(stem, [], deps)
  const second = await lookupOfficialSolution(stem, [], deps)
  assert.equal(first.found, true)
  assert.equal(second.found, true)
  assert.equal(searchCalls, 1)
})

test('官方题源：配置关闭时 enabled=false，不发起检索', async () => {
  const prev = env.official.enabled
  env.official.enabled = false
  try {
    clearOfficialCache()
    const res = await lookupOfficialSolution('关闭测试：任意题面', [], stubDeps())
    assert.equal(res.enabled, false)
    assert.equal(res.found, false)
  } finally {
    env.official.enabled = prev
  }
})

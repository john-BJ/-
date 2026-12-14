import test from 'node:test'
import assert from 'node:assert/strict'
import { buildLogicalSteps, groupLinesByLogic, markerOf, segmentLogicalSteps } from '../../apps/server/src/modules/steps/segment'
import { auditStudentSteps, ruleAuditStep } from '../../apps/server/src/modules/steps/audit'
import { parseBingHtml, unwrapBingUrl } from '../../apps/server/src/modules/official/search'
import { siteOfUrl } from '../../apps/server/src/modules/official/sites'
import type { ConfirmedStep, SolutionNode, VisionStep } from '../../apps/server/src/types'

function line(idx: number, text: string, latex: string | null = null): VisionStep {
  return { idx, text, latex, bbox: null, readable: true, conf: 0.9, status: 'verified' }
}

test('分步：普通行一行一步', () => {
  const lines = [line(1, '由题意得 x>1', 'x>1'), line(2, '则 f(x) 在 (1,+\\infty) 上递增', 'f(x)\\nearrow'), line(3, '所以最小值是 f(1)=2', 'f(1)=2')]
  const groups = groupLinesByLogic(lines)
  assert.equal(groups.length, 3)
  assert.deepEqual(groups.flat(), [1, 2, 3])
})

test('分步：上一行没写完则与下一行合并', () => {
  const lines = [line(1, '原式 =', '原式 ='), line(2, 'x^{2}+2x+1', 'x^{2}+2x+1'), line(3, '配方得 (x+1)^{2}', '(x+1)^{2}')]
  const groups = groupLinesByLogic(lines)
  assert.deepEqual(groups[0], [1, 2])
  assert.deepEqual(groups[1], [3])
})

test('分步：只有标记的行并入下一行，且标记被记下来', () => {
  const lines = [line(1, '（2）', null), line(2, '当 a>0 时，判别式大于零', 'a>0'), line(3, '② 综上，a 的范围是 (0,1)', 'a\\in(0,1)')]
  const groups = groupLinesByLogic(lines)
  assert.deepEqual(groups[0], [1, 2])
  assert.deepEqual(groups[1], [3])
  const steps = buildLogicalSteps(lines, groups)
  assert.equal(steps.length, 2)
  assert.deepEqual(steps[0].lines, [1, 2])
  assert.equal(steps[1].marker, '②')
  assert.equal(steps.every((s) => s.by === 'rule'), true)
})

test('分步：单步合并行数有上限，不会把整页并成一步', () => {
  const lines = Array.from({ length: 9 }, (_, i) => line(i + 1, '继续变形 =', 'x='))
  const groups = groupLinesByLogic(lines, 3)
  assert.equal(groups.every((g) => g.length <= 3), true)
  assert.deepEqual(groups.flat(), [1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('分步：切片全覆盖、不重不漏', () => {
  const lines = [line(1, '（1）解：', null), line(2, 'f(x)=x^{2}-2x', 'f(x)=x^{2}-2x'), line(3, 'f\'(x)=', 'f\'(x)='), line(4, '2x-2', '2x-2')]
  const steps = segmentLogicalSteps(lines)
  const covered = steps.flatMap((s) => s.lines)
  assert.deepEqual(covered, [1, 2, 3, 4])
  assert.equal(markerOf('（1）解：'), '（1）')
})

test('逐步判分：比较符写反 → 该步有误且标签为符号错误', async () => {
  const nodes: SolutionNode[] = [
    { node_id: 'n1', goal: '求定义域', formula: 'x>1', depends_on: [], common_errors: ['条件遗漏'] },
    { node_id: 'n2', goal: '求最小值', formula: 'f(1)=2', depends_on: ['n1'], common_errors: ['计算失误'] },
  ]
  const steps: ConfirmedStep[] = [
    { idx: 1, text: '定义域 x<1', latex: 'x<1', included: true },
    { idx: 2, text: '最小值 f(1)=2', latex: 'f(1)=2', included: true },
  ]
  const res = await auditStudentSteps({ steps, nodes, ai: false })
  assert.equal(res.first_error_step, 1)
  assert.equal(res.first_error_label, '符号错误')
  assert.equal(res.items[0].verdict, 'wrong')
  assert.equal(res.items[1].verdict, 'correct')
})

test('逐步判分：无对应节点也不硬判错（标待核）', async () => {
  const nodes: SolutionNode[] = [{ node_id: 'n1', goal: '求导', formula: 'f\'(x)=2x-2', depends_on: [], common_errors: ['计算失误'] }]
  const steps: ConfirmedStep[] = [
    { idx: 1, text: '补充说明：原式恒成立', latex: null, included: true },
    { idx: 2, text: '求导得 f\'(x)=2x-2', latex: 'f\'(x)=2x-2', included: true },
  ]
  const res = await auditStudentSteps({ steps, nodes, ai: false })
  assert.equal(res.first_error_step, null)
  assert.equal(res.items[0].verdict, 'partial')
  assert.equal(res.items[0].mode, 'compare')
})

test('逐步判分：单步规则档可离线复现', async () => {
  const node: SolutionNode = { node_id: 'n1', goal: '定区间', formula: 'x<1', depends_on: [], common_errors: ['符号错误'] }
  const bad = await ruleAuditStep({ idx: 3, text: '解得 x>1', latex: 'x>1', included: true }, node)
  assert.equal(bad.verdict, 'wrong')
  assert.equal(bad.label, '符号错误')
})

test('官方题源：只认白名单域名', () => {
  assert.equal(siteOfUrl('https://www.zxxk.com/soft/123.html')?.name, '学科网')
  assert.equal(siteOfUrl('https://zujuan.xkw.com/1q123.html')?.name, '学科网')
  assert.equal(siteOfUrl('https://www.qingshibang.com/t/1')?.name, '青师帮')
  assert.equal(siteOfUrl('https://zhidao.baidu.com/question/1'), null)
})

test('官方题源：Bing 结果页解析与跳转解码', () => {
  const target = 'https://www.zxxk.com/soft/999.html'
  const encoded = `https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}&ntb=1`
  assert.equal(unwrapBingUrl(encoded), target)
  const html = `<li class="b_algo"><h2><a href="${encoded}">函数单调性 - 学科网</a></h2><p class="b_lineclamp2">原题及答案解析</p></li>`
  const rows = parseBingHtml(html)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].url, target)
  assert.equal(rows[0].title, '函数单调性 - 学科网')
})

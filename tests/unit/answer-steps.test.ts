import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReasonOutput } from '../../apps/server/src/gateway/live'
import { normalizeNodes, normalizeStandardSolution } from '../../apps/server/src/modules/steps/normalize'
import { toStandardSolution } from '../../apps/server/src/modules/official/extract'
import { normalizeWrongSteps } from '../../apps/server/src/modules/wrong-steps'
import { groupByStage, orderSteps } from '../../apps/web/src/lib/solution'
import type { SolutionNode } from '../../apps/server/src/types'

function n(id: string, depends: string[] = []): SolutionNode {
  return { node_id: id, goal: `目标 ${id}`, formula: `x=${id}`, depends_on: depends, common_errors: ['跳步'] }
}

test('模块一 1.1：total_steps 与 nodes 长度不符 → 502 MODEL_BAD_OUTPUT', () => {
  const bad = JSON.stringify({
    total_steps: 3,
    method: '比较法',
    answer: 'a<b',
    nodes: [
      { node_id: 'n1', goal: '判底数', formula: 'a>1', depends_on: [], common_errors: ['概念误用'] },
      { node_id: 'n2', goal: '比大小', formula: 'a<b', depends_on: ['n1'], common_errors: ['跳步'] },
    ],
  })
  assert.throws(
    () => parseReasonOutput(bad),
    (e: any) => e?.code === 'MODEL_BAD_OUTPUT' && e?.status === 502,
  )
})

test('模块一 1.1：缺 total_steps 同样按 MODEL_BAD_OUTPUT 拒绝', () => {
  const missing = JSON.stringify({
    method: '比较法',
    answer: 'a<b',
    nodes: [{ node_id: 'n1', goal: '判底数', formula: 'a>1', depends_on: [], common_errors: ['概念误用'] }],
  })
  assert.throws(
    () => parseReasonOutput(missing),
    (e: any) => e?.code === 'MODEL_BAD_OUTPUT',
  )
})

test('模块一 1.1：total_steps 一致时解析 stage / summary（非法 stage 置空，summary ≤30 字）', () => {
  const ok = JSON.stringify({
    total_steps: 3,
    method: '单调性',
    answer: 'a<b',
    nodes: [
      { node_id: 'n1', goal: '判断单调性', stage: '审题', summary: '先看底数是否大于 1', formula: 'a>1', depends_on: [], common_errors: ['概念误用'] },
      { node_id: 'n2', goal: '比较指数', stage: '啊这', summary: '这'.repeat(50), formula: '2^{0.3}<2^{0.5}', depends_on: ['n1'], common_errors: ['跳步'] },
      { node_id: 'n3', goal: '得出结论', stage: '检验', formula: 'a<b', depends_on: ['n2'], common_errors: ['计算失误'] },
    ],
  })
  const out = parseReasonOutput(ok)
  assert.equal(out.solution.total_steps, 3)
  assert.equal(out.solution.nodes.length, 3)
  assert.equal(out.solution.nodes[0].stage, '审题')
  assert.equal(out.solution.nodes[0].summary, '先看底数是否大于 1')
  assert.equal(out.solution.nodes[1].stage, '')
  assert.ok([...(out.solution.nodes[1].summary ?? '')].length <= 30)
  assert.equal(out.solution.nodes[2].stage, '检验')
})

test('模块一 1.4：normalizeNodes() 修复断链的 depends_on 并重排连续 node_id / 对齐 total_steps', () => {
  const res = normalizeNodes(
    [
      n('n1', []),
      n('n2', ['missing-node']),
      n('n3', ['n2', 'ghost']),
    ],
    { total_steps: 5 },
  )
  assert.deepEqual(res.nodes.map((x) => x.node_id), ['n1', 'n2', 'n3'])
  assert.deepEqual(res.nodes[1].depends_on, ['n1'])
  assert.deepEqual(res.nodes[2].depends_on, ['n2'])
  assert.equal(res.total_steps, 3)
  assert.ok(res.warnings.some((w) => w.includes('断链')), res.warnings.join('|'))
  assert.ok(res.warnings.some((w) => w.includes('total_steps')), res.warnings.join('|'))
})

test('模块一 1.4：normalizeNodes() 按 depends_on 拓扑排序并重写依赖引用', () => {
  const res = normalizeNodes([
    { ...n('b', ['a']), goal: '第二步' },
    { ...n('a', []), goal: '第一步' },
    { ...n('c', ['b']), goal: '第三步' },
  ])
  assert.deepEqual(res.nodes.map((x) => x.goal), ['第一步', '第二步', '第三步'])
  assert.deepEqual(res.nodes.map((x) => x.node_id), ['n1', 'n2', 'n3'])
  assert.deepEqual(res.nodes[1].depends_on, ['n1'])
  assert.deepEqual(res.nodes[2].depends_on, ['n2'])
  assert.equal(res.total_steps, 3)
})

test('模块一 1.4：旧题无 total_steps / stage 时兼容（不产生告警，total_steps 补齐）', () => {
  const std = normalizeStandardSolution({
    method: '旧题库解',
    answer: '42',
    nodes: [n('n1'), n('n2', ['n1']), n('n3', ['n2'])],
  })
  assert.ok(std.solution)
  assert.equal(std.solution!.total_steps, 3)
  assert.equal(std.warnings.length, 0)
  assert.equal(std.solution!.nodes.every((x) => x.stage === ''), true)
})

test('模块一 1.2：官方页解析输出补 total_steps（= steps 长度）与 stage（无则置空）', () => {
  const built = toStandardSolution({
    answer: 'B',
    method: '排除法',
    steps: [
      { goal: '读题', formula: 'x>0', stage: '审题', summary: '先看定义域', common_errors: [] },
      { goal: '求解', formula: 'x=1', common_errors: ['计算失误'] },
      { goal: '检验', formula: 'B', stage: '检验', common_errors: [] },
    ],
  })
  assert.ok(built)
  assert.equal(built!.solution.total_steps, 3)
  assert.equal(built!.solution.nodes[0].stage, '审题')
  assert.equal(built!.solution.nodes[1].stage, '')
  assert.equal(built!.solution.nodes[2].stage, '检验')
  // 页面只给答案不给步骤：单节点，total_steps=1，stage 置空
  const single = toStandardSolution({ answer: 'A', steps: [] })
  assert.equal(single!.solution.total_steps, 1)
  assert.equal(single!.solution.nodes[0].stage, '')
})

test('模块一 1.5 展示分组：含 stage 的步骤显示 ≥2 个分组组头且编号连续', () => {
  const ordered = orderSteps([
    { idx: 1, node_id: 'n1', stage: '审题', goal: 'g1', formula: 'f1', depends_on: [] },
    { idx: 2, node_id: 'n2', stage: '审题', goal: 'g2', formula: 'f2', depends_on: ['n1'] },
    { idx: 3, node_id: 'n3', stage: '求解', goal: 'g3', formula: 'f3', depends_on: ['n2'] },
    { idx: 4, node_id: 'n4', stage: '求解', goal: 'g4', formula: 'f4', depends_on: ['n3'] },
    { idx: 5, node_id: 'n5', stage: '检验', goal: 'g5', formula: 'f5', depends_on: ['n4'] },
  ])
  const groups = groupByStage(ordered)
  assert.equal(groups.length, 3)
  assert.deepEqual(groups.map((g) => g.label), ['审题', '求解', '检验'])
  const nos = groups.flatMap((g) => g.items.map((it) => it.no))
  assert.deepEqual(nos, [1, 2, 3, 4, 5])
})

test('模块一 1.5 展示分组：无 stage 的旧题回退单一「解答」组，编号仍连续', () => {
  const legacy = [
    { idx: 1, goal: 'g1', formula: 'f1', depends_on: [] },
    { idx: 2, goal: 'g2', formula: 'f2', depends_on: ['n1'] },
    { idx: 3, goal: 'g3', formula: 'f3', depends_on: ['n2'] },
  ]
  const groups = groupByStage(orderSteps(legacy))
  assert.equal(groups.length, 1)
  assert.equal(groups[0].label, '解答')
  assert.deepEqual(groups[0].items.map((it) => it.no), [1, 2, 3])
})

test('模块一 展示顺序：depends_on 拓扑序优先于原数组顺序', () => {
  const ordered = orderSteps([
    { idx: 2, node_id: 'n2', goal: '后', formula: 'b', depends_on: ['n1'] },
    { idx: 1, node_id: 'n1', goal: '先', formula: 'a', depends_on: [] },
  ])
  assert.deepEqual(ordered.map((s) => s.goal), ['先', '后'])
})

test('模块三 3.2：wrong_steps 去重排序、空数组合法、越界/非法返回错误', () => {
  assert.deepEqual(normalizeWrongSteps([3, 1, 3, 2], 3), { ok: true, wrong_steps: [1, 2, 3] })
  assert.deepEqual(normalizeWrongSteps([], 3), { ok: true, wrong_steps: [] })
  const outRange = normalizeWrongSteps([1, 4], 3)
  assert.equal(outRange.ok, false)
  if (!outRange.ok) assert.equal(outRange.code, 'WRONG_STEP_OUT_OF_RANGE')
  const zero = normalizeWrongSteps([0], 3)
  assert.equal(zero.ok, false)
  const float = normalizeWrongSteps([1.5], 3)
  assert.equal(float.ok, false)
  const str = normalizeWrongSteps(['1'], 3)
  assert.equal(str.ok, false)
  const notArray = normalizeWrongSteps(null, 3)
  assert.equal(notArray.ok, false)
  const noSteps = normalizeWrongSteps([1], 0)
  assert.equal(noSteps.ok, false)
})
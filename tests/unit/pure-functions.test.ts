import test from 'node:test'
import assert from 'node:assert/strict'
import { alignSteps } from '../../apps/server/src/grade/align'
import { similarity } from '../../apps/server/src/lib/similarity'
import { buildDiff } from '../../apps/server/src/merge/diff'
import {
  askCandidates,
  normalizeSlots,
  renderWithFallback,
  validateQuestion,
  MAX_QUESTION_CHARS,
} from '../../apps/server/src/modules/feynman/templates'
import type { ConfirmedStep, OcrFormula, SolutionNode, VisionStep } from '../../apps/server/src/types'

/**
 * 四个纯函数的单测（S2-3）：步骤对齐 / 问句模板 / 相似度 / 双通道合并。
 *
 * 只用内置 node:test（tsx --test），不引入 vitest —— 少一个依赖、少一次 lockfile 变更，
 * CI 里也无需安装浏览器或密钥。
 */

const nodes: SolutionNode[] = [
  { node_id: 'n1', goal: '判断底数范围', formula: 'a>1', depends_on: [], common_errors: ['概念误用'] },
  { node_id: 'n2', goal: '由单调性比较', formula: '2^{0.3}<2^{0.5}', depends_on: ['n1'], common_errors: ['跳步'] },
  { node_id: 'n3', goal: '给出结论', formula: 'a<b', depends_on: ['n2'], common_errors: ['计算失误'] },
]

test('步骤对齐：标准节点与学生的三步一一对应', () => {
  const steps: ConfirmedStep[] = [
    { idx: 1, text: '因为 a>1 所以递增', latex: 'a>1', included: true },
    { idx: 2, text: '指数 0.3 小于 0.5', latex: '2^{0.3}<2^{0.5}', included: true },
    { idx: 3, text: '所以 a 小于 b', latex: 'a<b', included: true },
  ]
  const aligned = alignSteps(nodes, steps)
  assert.equal(aligned.nodeToStep.length, nodes.length)
  assert.deepEqual(aligned.nodeToStep, [0, 1, 2])
  assert.ok(aligned.nodeScore.every((s) => s > 0))
})

test('步骤对齐：学生少写一步时，对应节点标记为未匹配', () => {
  const steps: ConfirmedStep[] = [
    { idx: 1, text: '因为 a>1 所以递增', latex: 'a>1', included: true },
    { idx: 2, text: '所以 a 小于 b', latex: 'a<b', included: true },
  ]
  const aligned = alignSteps(nodes, steps)
  assert.equal(aligned.nodeToStep.filter((v) => v === null).length, 1)
})

test('相似度：同文=1，改数字仍高，换题型明显更低', () => {
  const same = similarity('2^{0.3}<2^{0.5}', '2^{0.3}<2^{0.5}')
  assert.equal(same, 1)
  const near = similarity('2^{0.3}<2^{0.5}', '2^{0.3}<2^{0.6}')
  const far = similarity('2^{0.3}<2^{0.5}', '解方程 x^2-3x+2=0')
  assert.ok(near > 0.6, `near=${near}`)
  assert.ok(near > far, `near=${near} far=${far}`)
})

test('双通道合并：bbox 重叠但公式不一致 → conflict，交给人工裁定', () => {
  const formulas: OcrFormula[] = [
    { id: 'f1', latex: '2^{0.3}<2^{0.5}', bbox: [10, 10, 200, 40], conf: 0.9 },
  ]
  const steps: VisionStep[] = [
    { idx: 1, text: '指数比较', latex: '2^{0.3}>2^{0.5}', bbox: [12, 12, 195, 38], readable: true, conf: 0.8, status: 'verified' },
  ]
  const diff = buildDiff(formulas, steps)
  assert.equal(diff.length, 1)
  assert.equal(diff[0].status, 'conflict')
  assert.equal(diff[0].step, 1)
})

test('双通道合并：没有印刷体坐标时标注 vision_only，不伪造对齐', () => {
  const steps: VisionStep[] = [
    { idx: 1, text: '手写步骤', latex: null, bbox: null, readable: true, conf: 0.7, status: 'verified' },
  ]
  const diff = buildDiff([], steps)
  assert.equal(diff[0].status, 'vision_only')
  assert.equal(diff[0].ocr, null)
})

const slots = normalizeSlots({
  goal: '由单调性比较两个指数的大小（先判底数）',
  formula: '2^{0.3}<2^{0.5}',
  student_action: '直接比较了指数 0.3 和 0.5',
  misconception: '指数函数都递增',
})

test('问句模板：七类错因都走首选模板且不超 60 字', () => {
  const labels = ['概念误用', '条件遗漏', '公式误用', '符号错误', '跳步', '计算失误', '审题偏差'] as const
  for (const label of labels) {
    const rendered = renderWithFallback(askCandidates(label), slots)
    assert.equal(rendered.templateId, askCandidates(label)[0], `${label} 降级到了 ${rendered.templateId}`)
    assert.ok([...rendered.text].length <= MAX_QUESTION_CHARS, `${label} 长度 ${[...rendered.text].length}`)
    assert.ok(validateQuestion(rendered.text, slots).ok, `${label} 未通过校验`)
  }
})

test('问句模板：缺槽位时降级，但绝不返回空问句', () => {
  const rendered = renderWithFallback(askCandidates('概念误用'), normalizeSlots({ goal: '这一步为什么这么做' }))
  assert.ok(rendered.text.length > 0)
  assert.ok([...rendered.text].length <= MAX_QUESTION_CHARS)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { stripMathDelims } from '../../apps/server/src/lib/math-delims'
import { stripMathDelims as stripMathDelimsWeb } from '../../apps/web/src/lib/mixed'
import { isReversedComparison } from '../../apps/server/src/lib/math-direction'
import { auditStudentSteps, ruleAuditStep } from '../../apps/server/src/modules/steps/audit'
import { collectSecondaryErrors } from '../../apps/server/src/grade/service'
import { normalizeStandardSolution } from '../../apps/server/src/modules/steps/normalize'
import { shouldDirectAnswer } from '../../apps/server/src/modules/direct-answer'
import type { ConfirmedStep, SolutionNode } from '../../apps/server/src/types'

/** V0.9.4：逐步判定误判修复、公式定界符清洗、次生错误归一化、带步骤填空走确认 */

test('公式定界符清洗：外层 $ / $$ / \\( \\) / \\[ \\] 全部剥掉且不误删转义', () => {
  for (const fn of [stripMathDelims, stripMathDelimsWeb]) {
    assert.equal(fn('$c<a<b$'), 'c<a<b')
    assert.equal(fn('$$x=1$$'), 'x=1')
    assert.equal(fn('\\(x=1\\)'), 'x=1')
    assert.equal(fn('\\[x=1\\]'), 'x=1')
    assert.equal(fn('  $a=2^{0.3},\\ b=2^{0.5}$  '), 'a=2^{0.3},\\ b=2^{0.5}')
    assert.equal(fn('x=1'), 'x=1')
    assert.equal(fn(''), '')
    assert.equal(fn('\\$5'), '\\$5')
    assert.equal(fn('$x=1$ 或 $x=2$'), 'x=1 或 x=2')
  }
})

test('公式定界符清洗：normalizeStandardSolution 入库前去掉 answer 与节点 formula 的 $', () => {
  const res = normalizeStandardSolution({
    method: '模型独立解答',
    answer: '$c<a<b$',
    nodes: [
      { node_id: 'n1', goal: '比较', formula: '$2^{0.3}<2^{0.5}$', depends_on: [], common_errors: ['符号错误'] },
      { node_id: 'n2', goal: '结论', formula: '$$b>a>c$$', depends_on: ['n1'], common_errors: ['符号错误'] },
    ],
  })
  assert.equal(res.solution?.answer, 'c<a<b')
  assert.equal(res.solution?.nodes[0].formula, '2^{0.3}<2^{0.5}')
  assert.equal(res.solution?.nodes[1].formula, 'b>a>c')
})

test('比较方向：只有同一组对象、方向真的写反才判 true', () => {
  assert.equal(isReversedComparison('2^{0.3}>2^{0.5}', '2^{0.3}<2^{0.5}'), true)
  assert.equal(isReversedComparison('a>b', 'a<b'), true)
  assert.equal(isReversedComparison('b<a', 'a<b'), true)
  assert.equal(isReversedComparison('x<1', 'x>1'), true)
  // 只是等价写法（顺序不同），不是写反
  assert.equal(isReversedComparison('b>a', 'a<b'), false)
  assert.equal(isReversedComparison('1<x', 'x>1'), false)
  assert.equal(isReversedComparison('b<a', 'a>b'), false)
  // 比较符序列不同但对象不同 / 链长不同：不得直接判符号错误
  assert.equal(isReversedComparison('0.5^{0.3}<1\\Rightarrow c<1', 'c=0.5^{0.3}<0.5^{0}=1'), false)
  assert.equal(isReversedComparison('\\lg 25+\\lg 4=2', '\\lg 25+\\lg 4=\\lg(25\\times 4)=\\lg 100=2'), false)
  assert.equal(isReversedComparison('a>1,\\ b<1', 'a=\\log_{2}3>\\log_{2}2=1'), false)
  assert.equal(isReversedComparison('x<-3 \\text{ 或 } x>3', '-3<x<3'), false)
  // 推导中间结论写反也能识别（样本 1 第 1 步）
  assert.equal(isReversedComparison('0.3<0.5\\Rightarrow 2^{0.3}>2^{0.5}', '2^{0.3}<2^{0.5}'), true)
})

test('逐步判分：成立步骤不再因比较符序列不同被判有误（全对样本不再误报）', async () => {
  const nodes: SolutionNode[] = [
    { node_id: 'n1', goal: '合并对数', formula: String.raw`\lg 25+\lg 4=\lg(25\times 4)=\lg 100=2`, depends_on: [], common_errors: ['公式误用', '计算失误'] },
    { node_id: 'n2', goal: '化简第二项', formula: String.raw`2^{\log_{2}3}=3`, depends_on: [], common_errors: ['概念误用', '公式误用'] },
    { node_id: 'n3', goal: '求和', formula: String.raw`2+3=5`, depends_on: ['n1', 'n2'], common_errors: ['计算失误'] },
  ]
  const steps: ConfirmedStep[] = [
    { idx: 1, text: 'lg25+lg4=lg100=2', latex: String.raw`\lg 25+\lg 4=2`, included: true },
    { idx: 2, text: '2^{log₂3}=3', latex: String.raw`2^{\log_{2}3}=3`, included: true },
    { idx: 3, text: '原式=2+3=5', latex: '5', included: true },
  ]
  const res = await auditStudentSteps({ steps, nodes, ai: false })
  assert.equal(res.items.some((i) => i.verdict === 'wrong'), false, JSON.stringify(res.items))
  assert.equal(res.first_error_step, null)
  assert.equal(res.first_error_label, null)
})

test('逐步判分：样本 1 第 1 步方向真的写反 → 符号错误；第 2 步成立不判错', async () => {
  const nodes: SolutionNode[] = [
    { node_id: 'n1', goal: '比较 a、b', formula: String.raw`2^{0.3}<2^{0.5}`, depends_on: [], common_errors: ['概念误用', '符号错误'] },
    { node_id: 'n2', goal: '定位 c', formula: String.raw`c=0.5^{0.3}<0.5^{0}=1`, depends_on: ['n1'], common_errors: ['概念误用', '公式误用'] },
  ]
  const steps: ConfirmedStep[] = [
    { idx: 1, text: '因为 0.3<0.5，所以 2^{0.3}>2^{0.5}，即 a>b', latex: String.raw`0.3<0.5\Rightarrow 2^{0.3}>2^{0.5}`, included: true },
    { idx: 2, text: '又 0.5^{0.3}<1，所以 c<1', latex: String.raw`0.5^{0.3}<1\Rightarrow c<1`, included: true },
  ]
  const res = await auditStudentSteps({ steps, nodes, ai: false })
  assert.equal(res.first_error_step, 1)
  assert.equal(res.first_error_label, '符号错误')
  assert.equal(res.items[0].verdict, 'wrong')
  assert.notEqual(res.items[1].verdict, 'wrong')
})

test('逐步判分：单步规则与比较方向一致', async () => {
  const node: SolutionNode = { node_id: 'n1', goal: '定区间', formula: 'x<1', depends_on: [], common_errors: ['符号错误'] }
  const bad = await ruleAuditStep({ idx: 1, text: '解得 x>1', latex: 'x>1', included: true }, node)
  assert.equal(bad.verdict, 'wrong')
  assert.equal(bad.label, '符号错误')
  const ok = await ruleAuditStep({ idx: 1, text: '解得 1>x', latex: '1>x', included: true }, node)
  assert.notEqual(ok.verdict, 'wrong')
})

test('次生错误：排除首错步及之前、去重（优先带标签）、按步号升序、丢弃空步号', () => {
  const sec = collectSecondaryErrors(
    1,
    [],
    [
      { stepIdx: 1, verdict: 'wrong', common_errors: ['概念误用'] },
      { stepIdx: 3, verdict: 'wrong', common_errors: ['跳步'] },
      { stepIdx: 2, verdict: 'wrong', common_errors: [] },
      { stepIdx: 3, verdict: 'wrong', common_errors: ['概念误用'] },
      { stepIdx: 2, verdict: 'partial', common_errors: ['条件遗漏'] },
      { stepIdx: null, verdict: 'wrong', common_errors: ['跳步'] },
    ],
    0,
  )
  assert.deepEqual(sec, [
    { step: 2, label: '条件遗漏' },
    { step: 3, label: '跳步' },
  ])
})

test('次生错误：审计已有后续错步时按其结果，且同样去重排序', () => {
  const sec = collectSecondaryErrors(
    2,
    [
      { step: 4, verdict: 'wrong', label: '公式误用' },
      { step: 3, verdict: 'wrong', label: '跳步' },
      { step: 4, verdict: 'wrong', label: null },
      { step: 2, verdict: 'wrong', label: '符号错误' },
    ],
    [],
    0,
  )
  assert.deepEqual(sec, [
    { step: 3, label: '跳步' },
    { step: 4, label: '公式误用' },
  ])
})

test('选择题/填空题：只有没有手写步骤才直接出答案', () => {
  const step = { idx: 1, text: 'x', latex: 'x=0', bbox: null, readable: true, conf: 0.9, status: 'verified' as const }
  assert.equal(shouldDirectAnswer({ question_type: 'fill_blank', steps: [] }), true)
  assert.equal(shouldDirectAnswer({ question_type: 'fill_blank', steps: [step] }), false)
  assert.equal(shouldDirectAnswer({ question_type: 'single_choice', steps: [step] }), false)
  assert.equal(shouldDirectAnswer({ question_type: 'solution', steps: [step] }), false)
  assert.equal(shouldDirectAnswer({ question_type: 'unknown', steps: [] }), false)
})

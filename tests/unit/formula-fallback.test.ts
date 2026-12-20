import test from 'node:test'
import assert from 'node:assert/strict'
import { humanizeLatex, splitMixed } from '../../apps/web/src/lib/mixed'
import { buildLogicalSteps } from '../../apps/server/src/modules/steps/segment'
import type { VisionStep } from '../../apps/server/src/types'

/** V0.9.0：公式降级可读化 + 确认页步骤文本清洗 */

test('公式降级：常见命令转可读符号，不裸露反斜杠', () => {
  assert.equal(humanizeLatex('m^{2}-16\\ge0'), 'm²-16≥0')
  assert.equal(humanizeLatex('\\Delta=(m-2)^{2}-4(m-5)'), 'Δ=(m-2)²-4(m-5)')
  assert.equal(humanizeLatex('x_{1}+x_{2}=-\\frac{b}{a}'), 'x₁+x₂=-(b)/(a)')
  assert.equal(humanizeLatex('\\sqrt{16}=4'), '√(16)=4')
  assert.equal(humanizeLatex('\\text{判别式}' + '\\ge 0'), '判别式≥ 0')
  assert.equal(humanizeLatex('\\left(x+1\\right)^{2}'), '(x+1)²')
})

test('公式降级：未闭合公式也能降级为可读文本，不抛错', () => {
  const out = humanizeLatex('\\frac{m-2}{\\sqrt{m^{2}-16\\ge')
  assert.ok(out.length > 0)
  assert.equal(out.includes('\\'), false, `不应残留反斜杠：${out}`)
})

test('公式降级：空输入返回空串', () => {
  assert.equal(humanizeLatex(''), '')
  assert.equal(humanizeLatex('   '), '')
})

test('混排切分：中文与行内公式仍按原口径切开', () => {
  const parts = splitMixed('由 Δ≥0 得 m≤-5 或 m≥1')
  assert.equal(parts.some((p) => p.kind === 'text' && p.value.includes('由')), true)
  assert.equal(parts.some((p) => p.kind === 'math' && p.value.includes('Δ≥0')), true)
})

test('步骤清洗：纯公式行只并入 latex，不重复混入 text', () => {
  const lines: VisionStep[] = [
    { idx: 1, text: '由判别式大于等于零得', latex: '\\Delta\\ge0', bbox: null, readable: true, conf: 0.9, status: 'verified' },
    { idx: 2, text: 'm^{2}-4m+4+4m-20\\ge0', latex: 'm^{2}-4m+4+4m-20\\ge0', bbox: null, readable: true, conf: 0.9, status: 'verified' },
  ]
  const steps = buildLogicalSteps(lines, [[1, 2]])
  assert.equal(steps.length, 1)
  assert.equal(steps[0].text, '由判别式大于等于零得')
  assert.equal(steps[0].latex, '\\Delta\\ge0\\\\m^{2}-4m+4+4m-20\\ge0')
})

test('步骤清洗：纯公式行且没有 latex 时不丢文本', () => {
  const lines: VisionStep[] = [
    { idx: 1, text: 'm>-5', latex: null, bbox: null, readable: true, conf: 0.8, status: 'verified' },
  ]
  const steps = buildLogicalSteps(lines, [[1]])
  assert.equal(steps[0].text, 'm>-5')
  assert.equal(steps[0].latex, null)
})

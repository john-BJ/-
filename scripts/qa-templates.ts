/**
 * 费曼首问模板验收（S2-2）：七类错因都必须走"首选模板"，且问句 ≤60 字。
 *
 * 背景：改造前 A3 三槽模板固定文案 + 槽位上限相加必然超 60 字，校验失败后静默降级到 A1，
 * 于是「公式误用 / 符号错误 / 跳步」被问成「你按什么错误想法做的」。
 * 这里用同一份真实槽位逐类渲染，断言"首选模板就是最终模板"。
 *
 * 运行：pnpm run test:templates
 */
import { askCandidates, normalizeSlots, renderWithFallback, validateQuestion, MAX_QUESTION_CHARS } from '../apps/server/src/modules/feynman/templates'
import { ERROR_LABELS } from '../apps/server/src/types'

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass++
    console.log('  ✓', name)
  } else {
    fail++
    console.log('  ✗', name, detail)
  }
}

const slots = normalizeSlots({
  goal: '由单调性比较两个指数的大小（先判底数）',
  formula: '2^{0.3}<2^{0.5}',
  student_action: '直接比较了指数 0.3 和 0.5',
  expected_action: '先说明底数大于 1 才递增',
  misconception: '指数函数都递增',
  mutation_from: '底数 2',
  mutation_to: '底数 0.5',
  answer: 'a<b',
})

console.log('== 七类错因：首选模板必须生效 ==')
for (const label of ERROR_LABELS) {
  const preferred = askCandidates(label as never)[0]
  const rendered = renderWithFallback(askCandidates(label as never), slots)
  const validation = validateQuestion(rendered.text, slots)
  const length = [...rendered.text].length
  check(
    `${label} → ${preferred}`,
    rendered.templateId === preferred,
    `实际 ${rendered.templateId}${rendered.reasons.length ? `（${rendered.reasons.join('；')}）` : ''}`,
  )
  check(`  ${label} 问句 ≤${MAX_QUESTION_CHARS} 字`, length <= MAX_QUESTION_CHARS, `实际 ${length}`)
  check(`  ${label} 通过槽位校验`, validation.ok, validation.reasons.join('；'))
}

console.log('\n== 槽位极端值：仍不越界 ==')
const longSlots = normalizeSlots({
  goal: '利用函数单调性并结合端点取值把两个指数的大小关系比较出来',
  formula: '2^{0.3}',
  student_action: '直接把指数当成可以随便比较的数字',
  misconception: '指数函数都是递增的',
})
const longRendered = renderWithFallback(askCandidates('公式误用'), longSlots)
check('超长槽位仍 ≤60 字', [...longRendered.text].length <= MAX_QUESTION_CHARS, String([...longRendered.text].length))
check('超长槽位仍走首选模板', longRendered.templateId === askCandidates('公式误用')[0], longRendered.templateId)

console.log(`\n${fail === 0 ? '全部通过' : '存在失败'}：${pass} 通过 / ${fail} 失败`)
if (fail) process.exit(1)

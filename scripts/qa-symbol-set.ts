/**
 * 符号方向验证集（S3-1）：8 道「比较符写反」的题，要求首错步命中且标签为「符号错误」。
 *
 * 为什么全是方向型：`judgeNodes` 的 rule 档用 cmpSeq 严格比对比较符方向，
 * 这条路径不依赖模型、不依赖 SymPy，能在任何机器上稳定复现；
 * 丢负号/套错公式等错型需要 verify 档（模型）或 SymPy，放进人工/联网用例，不在这里做 CI 断言。
 *
 * 运行：pnpm run test:symbols
 */
import fs from 'node:fs'
import path from 'node:path'
import { gradeConfirmed } from '../apps/server/src/grade/service'
import type { ConfirmedSolution, SolutionNode } from '../apps/server/src/types'

interface CaseFile {
  id: string
  name: string
  stem: string
  nodes: SolutionNode[]
  steps: { idx: number; text: string; latex: string | null; included: boolean }[]
  answer: string
  method: string
  expect: { first_error_step: number; label: string }
}

const cases = JSON.parse(fs.readFileSync(path.resolve('assets/qa-symbol-set/cases.json'), 'utf8')) as CaseFile[]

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

let hit = 0
for (const item of cases) {
  const confirmed: ConfirmedSolution = {
    confirm_id: `cfm_${item.id}`,
    task_id: `task_${item.id}`,
    confirmed_at: new Date().toISOString(),
    version: 1,
    steps: item.steps,
    student_note: '',
    edits: [],
    excluded_marks: [],
    confirmed_by: 'u_symbol',
    stem: item.stem,
  }
  const result = await gradeConfirmed({
    confirmed,
    grade_task_id: `task_${item.id}`,
    nodes: item.nodes,
    answer: item.answer,
    method: item.method,
    question_id: null,
    source_type: 'model_solution',
    notice: null,
    trace: [],
    oracle: null,
    origSteps: undefined,
    stem: item.stem,
  })

  const stepOk = result.error_localization.first_error_step === item.expect.first_error_step
  const labelOk = result.error_localization.primary_label === item.expect.label
  if (stepOk && labelOk) hit++
  check(
    `${item.id} ${item.name}`,
    stepOk && labelOk,
    `首错步 ${result.error_localization.first_error_step}（期望 ${item.expect.first_error_step}）· 标签 ${
      result.error_localization.primary_label
    }（期望 ${item.expect.label}）`,
  )
}

console.log(`\n命中 ${hit}/${cases.length}（通过线 ≥6）`)
if (hit < 6) {
  console.log(`✗ 未达到通过线：${pass} 通过 / ${fail} 失败`)
  process.exit(1)
}
console.log(`✓ 验证集通过：${pass} 通过 / ${fail} 失败`)

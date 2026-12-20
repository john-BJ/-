import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 必须在动态导入 env 之前设置：隔离数据目录 + mock 模式（不发任何外网/模型请求）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cuoti-multi-'))
process.env.DATA_DIR = tmpDir
process.env.PROVIDER_MODE = 'mock'

const { parseVisionOutput } = await import('../../apps/server/src/gateway/live')
const { repo } = await import('../../apps/server/src/store/db')
const { allQuestions } = await import('../../apps/server/src/bank/questions')
const { resolveDirectAnswer } = await import('../../apps/server/src/modules/direct-answer')

test('多题解析：旧结构（stem_text + steps）自动包装为长度 1 的单题', () => {
  const out = parseVisionOutput(
    JSON.stringify({
      stem_text: '已知 a=2，求 a^2',
      steps: [{ idx: 1, text: 'a^2=4', latex: 'a^2=4', bbox: [1, 2, 3, 4], readable: true, conf: 0.9 }],
      removed_marks: [],
    }),
  )
  assert.equal(out.questions?.length, 1)
  const q = out.questions![0]
  assert.equal(q.sub_id, 'q1')
  assert.equal(q.idx, 1)
  assert.equal(q.question_type, 'unknown')
  assert.equal(q.stem_text, '已知 a=2，求 a^2')
  assert.equal(q.steps.length, 1)
  assert.equal(out.stem_text, '已知 a=2，求 a^2')
  assert.equal(out.steps.length, 1)
})

test('多题解析：questions[] 按阅读顺序切分，题型/选项/步骤各自归属', () => {
  const out = parseVisionOutput(
    JSON.stringify({
      questions: [
        {
          idx: 1,
          bbox: [10, 20, 500, 120],
          stem_text: '下列函数中为奇函数的是（　　）',
          question_type: 'single_choice',
          options: [
            { key: 'A', text: 'y=x^2' },
            { key: 'B', text: 'y=x^3' },
            { key: 'C', text: 'y=|x|' },
            { key: 'D', text: 'y=2^x' },
          ],
          steps: [],
          removed_marks: [],
        },
        {
          idx: 2,
          bbox: [10, 150, 500, 80],
          stem_text: '若 f(x)=x+1，则 f(2)=____',
          question_type: 'fill_blank',
          steps: [],
          removed_marks: [],
        },
        {
          idx: 3,
          bbox: [10, 240, 500, 300],
          stem_text: '解不等式 x^2-3x+2<0',
          question_type: 'solution',
          steps: [
            { idx: 1, text: '(x-1)(x-2)<0', latex: '(x-1)(x-2)<0', bbox: [20, 300, 200, 40], readable: true, conf: 0.9 },
            { idx: 2, text: '1<x<2', latex: '1<x<2', bbox: [20, 350, 200, 40], readable: true, conf: 0.85 },
          ],
          removed_marks: [{ idx: 1, reason: 'crossed_out', text: 'x>2', bbox: [20, 400, 100, 30] }],
        },
      ],
    }),
  )
  assert.equal(out.questions?.length, 3)
  const [q1, q2, q3] = out.questions!
  assert.deepEqual(out.questions!.map((q) => q.sub_id), ['q1', 'q2', 'q3'])
  assert.deepEqual(out.questions!.map((q) => q.idx), [1, 2, 3])
  assert.equal(q1.question_type, 'single_choice')
  assert.equal(q1.options?.length, 4)
  assert.equal(q1.options?.[1].key, 'B')
  assert.equal(q2.question_type, 'fill_blank')
  assert.equal(q3.question_type, 'solution')
  assert.equal(q3.steps.length, 2)
  assert.equal(q3.removed_marks.length, 1)
  assert.deepEqual(q1.bbox, [10, 20, 500, 120])
  // 多题时顶层 steps 不混入某一题的步骤
  assert.equal(out.steps.length, 0)
})

test('多题解析：非法题型 / 选项不足的选择题降级为 unknown（按解答题走完整链路）', () => {
  const out = parseVisionOutput(
    JSON.stringify({
      questions: [
        { idx: 1, stem_text: '题型非法', question_type: 'essay', steps: [] },
        { idx: 2, stem_text: '选项不足的选择题', question_type: 'single_choice', options: [{ key: 'A', text: '唯一' }], steps: [] },
        { idx: 3, stem_text: '题型缺失', steps: [] },
      ],
    }),
  )
  assert.deepEqual(out.questions!.map((q) => q.question_type), ['unknown', 'unknown', 'unknown'])
  // 降级为 unknown 后不再按选择题直接出答案，但原始选项仍保留供确认页参考
  assert.equal(out.questions![1].options?.length, 1)
})

test('多题解析：既无 questions 也无 steps 时抛 MODEL_BAD_OUTPUT', () => {
  assert.throws(() => parseVisionOutput(JSON.stringify({ foo: 1 })), /MODEL_BAD_OUTPUT|JSON|缺少/)
})

function seedRecognition() {
  const choice = allQuestions().find((q) => q.question_id === 'M-BRG-002')!
  const solution = allQuestions().find((q) => q.question_type === 'solution')!
  const rec: any = {
    task_id: 'rec_test_multi',
    image_id: 'img_test',
    owner_id: 'u_test',
    sample_id: null,
    created_at: new Date().toISOString(),
    image_uri: '/api/images/img_test',
    channel_ocr: { stem: [], formulas: [], layout: { regions: [] } },
    channel_vision: { steps: [], removed_marks: [] },
    diff: [],
    questions: [
      {
        sub_id: 'q1',
        idx: 1,
        bbox: null,
        stem_text: choice.stem_plain,
        question_type: 'single_choice',
        options: choice.options ?? [{ key: 'A', text: 'A' }, { key: 'B', text: 'B' }],
        steps: [],
        removed_marks: [],
      },
      {
        sub_id: 'q2',
        idx: 2,
        bbox: null,
        stem_text: solution.stem_plain,
        question_type: 'solution',
        steps: [{ idx: 1, text: 'step', latex: null, bbox: null, readable: true, conf: 0.9, status: 'verified' }],
        removed_marks: [],
        logical_steps: [],
        diff: [],
      },
    ],
    meta: {
      provider_mode: 'mock',
      ocr_conf_avg: 0,
      vision_conf_avg: 0.9,
      low_confidence: false,
      warnings: [],
      model_trace: [],
      oracle: null,
    },
  }
  repo.insertRecognition(rec)
  return { choice, solution }
}

test('直接答案解析：题库精确命中 → 返回答案+解析，响应不含 nodes/steps 等过程字段', async () => {
  const { choice } = seedRecognition()
  const res = await resolveDirectAnswer({ taskId: 'rec_test_multi', subId: 'q1', ownerId: 'u_test' })
  assert.equal(res.sub_id, 'q1')
  assert.equal(res.question_type, 'single_choice')
  assert.equal(res.answer, choice.standard_solution.answer)
  assert.ok(res.analysis && res.analysis.length > 0, '题库有 analysis 时应直接带出')
  assert.equal(res.source.type, 'bank')
  for (const forbidden of ['nodes', 'skeleton', 'derivation', 'steps', 'solution', 'standard_solution']) {
    assert.equal(forbidden in (res as any), false, `响应不应包含 ${forbidden}`)
  }
})

test('直接答案解析：重复请求幂等，不重复写记录', async () => {
  const a = await resolveDirectAnswer({ taskId: 'rec_test_multi', subId: 'q1', ownerId: 'u_test' })
  const b = await resolveDirectAnswer({ taskId: 'rec_test_multi', subId: 'q1', ownerId: 'u_test' })
  assert.equal(a.created_at, b.created_at)
  assert.equal(a.answer, b.answer)
})

test('直接答案解析：非本人 / 非直接输出题型被拒绝', async () => {
  await assert.rejects(
    () => resolveDirectAnswer({ taskId: 'rec_test_multi', subId: 'q1', ownerId: 'other_user' }),
    /识别结果不存在/,
  )
  await assert.rejects(
    () => resolveDirectAnswer({ taskId: 'rec_test_multi', subId: 'q2', ownerId: 'u_test' }),
    /不是选择题\/填空题/,
  )
})

test('直接答案解析：存储落盘后可读回，字段白名单与响应一致', () => {
  const row = repo.getDirectAnswer('rec_test_multi', 'q1')
  assert.ok(row)
  assert.equal(row!.owner_id, 'u_test')
  assert.equal(row!.answer, allQuestions().find((q) => q.question_id === 'M-BRG-002')!.standard_solution.answer)
})

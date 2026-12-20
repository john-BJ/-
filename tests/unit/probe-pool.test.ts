import test from 'node:test'
import assert from 'node:assert/strict'
import { pickPoolTopUp, templatePoolProbes } from '../../apps/server/src/modules/feynman/pool'
import type { FeynmanProbePoolRec } from '../../apps/server/src/store/db'

function poolRec(i: number, probe_type: string, probe_text: string): FeynmanProbePoolRec {
  return {
    pool_id: `fpp_${i}`,
    owner_id: 'u1',
    recognition_task_id: 'tsk_1',
    stem_hash: 'h1',
    question_id: null,
    probe_text,
    target_error: '概念误用',
    key_idea: '关键思路',
    difficulty: 2,
    probe_type,
    source: 'template',
    created_at: '2026-12-19T00:00:00.000Z',
  }
}

test('题目级模板探针：≥2 条、≤60 字、第一人称、含本题 verbatim', () => {
  const rows = templatePoolProbes({ knowledgePoints: ['正弦定理'] })
  assert.ok(rows.length >= 2, `应至少 2 条，实际 ${rows.length}`)
  assert.ok(rows.length <= 3)
  for (const r of rows) {
    assert.ok(r.probe_text.includes('我'), `缺第一人称：${r.probe_text}`)
    assert.ok([...r.probe_text].length <= 60, `超 60 字：${r.probe_text}`)
    assert.ok(r.probe_text.includes('正弦定理'), `缺少 verbiage 取数：${r.probe_text}`)
    assert.ok(r.probe_text.includes('？') || r.probe_text.includes('?') || r.probe_text.includes('吗') || r.probe_text.includes('行吗'))
    assert.ok(['counterexample', 'boundary', 'causality', 'transfer'].includes(r.probe_type))
  }
  // 三条互不重复
  assert.equal(new Set(rows.map((r) => r.probe_text)).size, rows.length)
})

test('题目级模板探针：无知识点与题面时不生成泛化追问（宁缺不泛）', () => {
  assert.deepEqual(templatePoolProbes({ knowledgePoints: [] }), [])
  assert.deepEqual(templatePoolProbes({ knowledgePoints: [], stem: '   ' }), [])
})

test('题目级模板探针：只有题面时用题面片段作为具体锚点，且不含泛化套话', () => {
  const stem = '已知函数 f(x)=x^2-2x+3，求在区间 [0,3] 上的最大值与最小值'
  const rows = templatePoolProbes({ knowledgePoints: [], stem })
  assert.ok(rows.length >= 2, `应至少 2 条，实际 ${rows.length}`)
  assert.ok(rows.length <= 3)
  const anchor = [...stem.replace(/\s+/g, '').replace(/[，。；：、,.!?！？（）()【】\[\]]/g, '')].slice(0, 18).join('')
  for (const r of rows) {
    assert.ok(r.probe_text.includes(anchor), `缺少本题锚点「${anchor}」：${r.probe_text}`)
    assert.ok([...r.probe_text].length <= 60, `超 60 字：${r.probe_text}`)
    assert.ok(!/这道题的关键一步|直接代公式就行|题里的条件|换一个数/.test(r.probe_text), `出现泛化套话：${r.probe_text}`)
  }
})

test('批改补足：已有 1 条时最多补到 3 条，且优先不同类型', () => {
  const existing = [{ probe_text: '旧问题一', probe_type: 'causality' }]
  const pool = [
    poolRec(1, 'causality', '同类型问题'),
    poolRec(2, 'transfer', '不同类型问题'),
    poolRec(3, 'boundary', '另一个不同类型'),
    poolRec(4, 'counterexample', '第四条不该被选中'),
  ]
  const picked = pickPoolTopUp(existing, pool, 3)
  assert.equal(picked.length, 2)
  assert.deepEqual(picked.map((p) => p.probe_type), ['transfer', 'boundary'])
})

test('批改补足：probe_text 去重（trim 后相同视为重复）', () => {
  const existing = [{ probe_text: '旧问题一', probe_type: 'causality' }]
  const pool = [
    poolRec(1, 'transfer', ' 旧问题一 '),
    poolRec(2, 'boundary', '新问题'),
  ]
  const picked = pickPoolTopUp(existing, pool, 3)
  assert.equal(picked.length, 1)
  assert.equal(picked[0].probe_text, '新问题')
})

test('批改补足：已满 3 条不补；池为空不补', () => {
  const existing = [
    { probe_text: 'a1', probe_type: 'causality' },
    { probe_text: 'a2', probe_type: 'boundary' },
    { probe_text: 'a3', probe_type: 'transfer' },
  ]
  assert.equal(pickPoolTopUp(existing, [poolRec(1, 'counterexample', 'xx')], 3).length, 0)
  assert.equal(pickPoolTopUp([{ probe_text: 'only', probe_type: 'causality' }], [], 3).length, 0)
})

test('批改补足：空探针文本不入选', () => {
  const picked = pickPoolTopUp([], [poolRec(1, 'causality', '   '), poolRec(2, 'boundary', '有效问题')], 3)
  assert.deepEqual(picked.map((p) => p.pool_id), ['fpp_2'])
})

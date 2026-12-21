import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decideDual,
  fingerprintPass,
  mergeDualCandidates,
  vectorPass,
  type FPick,
  type VPick,
} from '../../apps/server/src/locate/dual'

/** V0.9.5：双路检索互校纯函数判定矩阵 */

test('阈值：F_PASS 高相似或（≥0.62 且与第二名拉开 margin）', () => {
  assert.equal(fingerprintPass(0.86, 0.8, 0.85, 0.08), true)
  assert.equal(fingerprintPass(0.7, 0.5, 0.85, 0.08), true)
  assert.equal(fingerprintPass(0.7, 0.66, 0.85, 0.08), false)
  assert.equal(fingerprintPass(null, null), false)
})

test('阈值：V_PASS 需过阈值且与第二名拉开 margin；单候选边际记 1', () => {
  assert.equal(vectorPass(0.81, 0.7, 0.8, 0.03), true)
  assert.equal(vectorPass(0.9, 0.89, 0.8, 0.03), false)
  assert.equal(vectorPass(0.8, null, 0.8, 0.03), true)
  assert.equal(vectorPass(0.79, null, 0.8, 0.03), false)
})

test('候选合并排序：agreed 优先 → 双路都有分 → score 降序 → 指纹分 → source/question_id', () => {
  const f: FPick[] = [
    { source: 'self_built_bank', question_id: 'B', score: 0.9, stem_excerpt: 'B' },
    { source: 'self_built_bank', question_id: 'A', score: 0.8, stem_excerpt: 'A' },
    { source: 'user_pool', question_id: 'C', score: 0.8, stem_excerpt: 'C' },
  ]
  const v: VPick[] = [
    { source: 'self_built_bank', question_id: 'A', score: 0.9, stem_excerpt: 'A' },
    { source: 'user_pool', question_id: 'D', score: 0.95, stem_excerpt: 'D' },
  ]
  const out = mergeDualCandidates(f, v, 10)
  // A 两路都有（agreed），应排第一；B/C 仅 F 路；D 仅 V 路
  assert.equal(out[0].question_id, 'A')
  assert.equal(out[0].agreed, true)
  assert.equal(out[0].fingerprint_score, 0.8)
  assert.equal(out[0].vector_score, 0.9)
  assert.equal(out[0].score, 0.85)
  // 仅一路的按分数降序：D(0.95) 应在 B(0.9) 前
  assert.deepEqual(
    out.slice(1, 4).map((c) => `${c.source}:${c.question_id}`),
    ['user_pool:D', 'self_built_bank:B', 'user_pool:C'],
  )
})

test('稳定排序：同分时按 source / question_id 字典序', () => {
  const f: FPick[] = [
    { source: 'user_pool', question_id: 'Z1', score: 0.7 },
    { source: 'self_built_bank', question_id: 'Q2', score: 0.7 },
    { source: 'self_built_bank', question_id: 'Q1', score: 0.7 },
  ]
  const out = mergeDualCandidates(f, [], 3)
  assert.deepEqual(
    out.map((c) => `${c.source}:${c.question_id}`),
    ['self_built_bank:Q1', 'self_built_bank:Q2', 'user_pool:Z1'],
  )
})

test('双路一致且都过阈值 → dual_confirmed，score 取 F Top1', () => {
  const f: FPick[] = [{ source: 'self_built_bank', question_id: 'Q1', score: 0.9 }]
  const v: VPick[] = [{ source: 'self_built_bank', question_id: 'Q1', score: 0.93 }]
  const r = decideDual({ fingerprint: f, vector: v, vectorAvailable: true })
  assert.equal(r.decision, 'dual_confirmed')
  assert.equal(r.hit, true)
  assert.equal(r.matched_by, 'dual')
  assert.equal(r.channels.agree, true)
  assert.equal(r.scores.fingerprint_top1, 0.9)
  assert.equal(r.scores.vector_top1, 0.93)
  assert.equal(r.candidates[0].agreed, true)
  assert.equal(r.candidates[0].vector_score, 0.93)
})

test('两路首选不同 → needs_review，候选 Top3 供人工裁定', () => {
  const f: FPick[] = [
    { source: 'self_built_bank', question_id: 'Q1', score: 0.9 },
    { source: 'self_built_bank', question_id: 'Q2', score: 0.7 },
  ]
  const v: VPick[] = [
    { source: 'self_built_bank', question_id: 'Q2', score: 0.95 },
    { source: 'self_built_bank', question_id: 'Q1', score: 0.6 },
  ]
  const r = decideDual({ fingerprint: f, vector: v, vectorAvailable: true })
  assert.equal(r.decision, 'needs_review')
  assert.equal(r.hit, false)
  assert.equal(r.matched_by, 'none')
  assert.ok(r.candidates.length <= 3)
  assert.equal(r.candidates.length, 2)
  assert.equal(r.channels.agree, false)
  assert.ok(r.candidates.every((c) => c.fingerprint_score != null && c.vector_score != null))
})

test('仅 F 路命中 / 仅 V 路命中 → needs_review（不自动采用）', () => {
  const onlyF = decideDual({
    fingerprint: [
      { source: 'self_built_bank', question_id: 'Q1', score: 0.9 },
      { source: 'self_built_bank', question_id: 'Q2', score: 0.5 },
    ],
    vector: [
      { source: 'self_built_bank', question_id: 'Q9', score: 0.5 },
      { source: 'self_built_bank', question_id: 'Q1', score: 0.2 },
    ],
    vectorAvailable: true,
  })
  assert.equal(onlyF.decision, 'needs_review')
  assert.equal(onlyF.hit, false)

  const onlyV = decideDual({
    fingerprint: [
      { source: 'self_built_bank', question_id: 'Q9', score: 0.5 },
      { source: 'self_built_bank', question_id: 'Q1', score: 0.2 },
    ],
    vector: [
      { source: 'self_built_bank', question_id: 'Q1', score: 0.95 },
      { source: 'self_built_bank', question_id: 'Q2', score: 0.6 },
    ],
    vectorAvailable: true,
  })
  assert.equal(onlyV.decision, 'needs_review')
  assert.equal(onlyV.channels.fingerprint.pass, false)
  assert.equal(onlyV.channels.vector.pass, true)
})

test('两路都不过阈值 → miss', () => {
  const r = decideDual({
    fingerprint: [
      { source: 'self_built_bank', question_id: 'Q1', score: 0.5 },
      { source: 'self_built_bank', question_id: 'Q2', score: 0.45 },
    ],
    vector: [
      { source: 'self_built_bank', question_id: 'Q3', score: 0.4 },
      { source: 'self_built_bank', question_id: 'Q4', score: 0.3 },
    ],
    vectorAvailable: true,
  })
  assert.equal(r.decision, 'miss')
  assert.equal(r.hit, false)
  assert.equal(r.matched_by, 'none')
})

test('V 路不可用 → degraded_single：F 过阈值则 fingerprint 命中，候选 vector_score 全 null', () => {
  const hit = decideDual({
    fingerprint: [
      { source: 'self_built_bank', question_id: 'Q1', score: 0.9 },
      { source: 'self_built_bank', question_id: 'Q2', score: 0.5 },
    ],
    vector: [],
    vectorAvailable: false,
    vectorUnavailableReason: '未配置嵌入密钥',
  })
  assert.equal(hit.decision, 'degraded_single')
  assert.equal(hit.hit, true)
  assert.equal(hit.matched_by, 'fingerprint')
  assert.equal(hit.channels.vector.available, false)
  assert.ok(hit.candidates.every((c) => c.vector_score === null && c.agreed === false))
  assert.match(hit.reason, /未配置嵌入密钥/)

  const miss = decideDual({
    fingerprint: [{ source: 'self_built_bank', question_id: 'Q1', score: 0.4 }],
    vector: [],
    vectorAvailable: false,
    vectorUnavailableReason: '向量索引构建中',
  })
  assert.equal(miss.decision, 'degraded_single')
  assert.equal(miss.hit, false)
  assert.equal(miss.matched_by, 'none')
  assert.match(miss.reason, /向量索引构建中/)
})

test('单候选 V 路边际记 1：可过阈值', () => {
  const r = decideDual({
    fingerprint: [{ source: 'self_built_bank', question_id: 'Q1', score: 0.9 }],
    vector: [{ source: 'self_built_bank', question_id: 'Q1', score: 0.8 }],
    vectorAvailable: true,
    vectorThreshold: 0.8,
    vectorMargin: 0.03,
  })
  assert.equal(r.channels.vector.margin, 1)
  assert.equal(r.decision, 'dual_confirmed')
})

test('同题干不同题池（source 不同）不算一致 → needs_review', () => {
  const r = decideDual({
    fingerprint: [
      { source: 'self_built_bank', question_id: 'SAME-STEM', score: 0.95 },
      { source: 'self_built_bank', question_id: 'OTHER', score: 0.5 },
    ],
    vector: [
      { source: 'user_pool', question_id: 'SAME-STEM', score: 0.95 },
      { source: 'self_built_bank', question_id: 'OTHER', score: 0.5 },
    ],
    vectorAvailable: true,
  })
  assert.equal(r.channels.agree, false)
  assert.equal(r.decision, 'needs_review')
})

test('合并候选展示固定前 N 条（默认 3）且 excerpt 保留', () => {
  const f: FPick[] = Array.from({ length: 6 }, (_, i) => ({
    source: 'self_built_bank' as const,
    question_id: `Q${i + 1}`,
    score: 0.9 - i * 0.05,
    stem_excerpt: `题干 ${i + 1}`,
  }))
  const r = decideDual({ fingerprint: f, vector: [], vectorAvailable: false })
  assert.equal(r.candidates.length, 3)
  assert.equal(r.candidates[0].stem_excerpt, '题干 1')
})

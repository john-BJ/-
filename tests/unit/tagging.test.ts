import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadTagDict, normalizeKnowledgeTags, resolveKnowledgeTags, tagDictFile, tagNormKey } from '../../apps/server/src/modules/knowledge/tagging'
import { getTagging, startTagging, __resetTaggingCache } from '../../apps/server/src/modules/knowledge/prefetch'

test('受控词表：规模 ≤ 300 且数学题库标签 100% 可映射（别名合并）', () => {
  const { tags, lookup } = loadTagDict()
  assert.ok(tags.length > 0, '词表应为空文件缺失')
  assert.ok(tags.length <= 300, `canonical=${tags.length} 超过 300`)
  const bankFile = path.resolve(process.cwd(), 'assets/bank/questions.json')
  const raw = JSON.parse(fs.readFileSync(bankFile, 'utf8'))
  const qs = Array.isArray(raw) ? raw : raw.questions
  let total = 0
  for (const q of qs.filter((x: any) => x.subject === 'math' || !x.subject)) {
    for (const k of q.knowledge_points ?? []) {
      total++
      const hit = lookup.get(k) ?? lookup.get(tagNormKey(k))
      assert.ok(hit, `未映射标签：${k}`)
    }
  }
  assert.ok(total >= 1001, '数学题库标签总数应 ≥ 1001')
})

test('归一化：别名与归一化键都映射到规范名，并去重保序', () => {
  const { tags } = loadTagDict()
  const withAlias = tags.find((t) => t.aliases.length > 0)
  assert.ok(withAlias, '应存在带别名的标签')
  const r = normalizeKnowledgeTags([withAlias!.name, withAlias!.aliases[0], withAlias!.name])
  assert.deepEqual(r.canonical, [withAlias!.name])
  assert.equal(r.ids[0], withAlias!.id)
})

test('归一化：词表外标签进 unknown 并丢弃', () => {
  const r = normalizeKnowledgeTags(['这不是一个真实存在的标签XYZ', '正弦定理'])
  assert.equal(r.unknown.length, 1)
  assert.ok(r.canonical.includes('正弦定理'))
  assert.ok(!r.canonical.includes('这不是一个真实存在的标签XYZ'))
})

test('归一化：最多保留 5 个，空输入返回空', () => {
  const { tags } = loadTagDict()
  const names = tags.slice(0, 9).map((t) => t.name)
  assert.equal(normalizeKnowledgeTags(names).canonical.length, 5)
  const empty = normalizeKnowledgeTags([])
  assert.deepEqual(empty.canonical, [])
  assert.deepEqual(empty.unknown, [])
})

test('归一化：非字符串/空串输入被安全忽略', () => {
  const r = normalizeKnowledgeTags(['', '   ', null as unknown as string, undefined as unknown as string])
  assert.deepEqual(r.canonical, [])
})

test('词表文件路径指向 assets/bank/knowledge-tags.json 且存在', () => {
  const file = tagDictFile()
  assert.ok(fs.existsSync(file), `${file} 不存在`)
})

test('resolveKnowledgeTags：空题面直接 failed，不编造', async () => {
  const r = await resolveKnowledgeTags('   ')
  assert.equal(r.state, 'failed')
  assert.equal(r.knowledge_points.length, 0)
  assert.equal(r.source, 'none')
})

test('resolveKnowledgeTags：题库 exact 命中走 bank_exact（不调模型）', async () => {
  const bankFile = path.resolve(process.cwd(), 'assets/bank/questions.json')
  const raw = JSON.parse(fs.readFileSync(bankFile, 'utf8'))
  const qs = Array.isArray(raw) ? raw : raw.questions
  const q = qs[0]
  const r = await resolveKnowledgeTags(q.stem_plain)
  assert.equal(r.state, 'ready')
  assert.equal(r.source, 'bank_exact')
  assert.ok(r.knowledge_points.length >= 1 && r.knowledge_points.length <= 5)
  assert.equal(r.confidence, 1)
  const r2 = await resolveKnowledgeTags(q.stem_plain, [])
  assert.ok(r2.knowledge_points.length >= 1)
})

test('识别期后台打标：startTagging 返回 running 快照，完成后 getTagging 变 ready', async () => {
  __resetTaggingCache()
  const bankFile = path.resolve(process.cwd(), 'assets/bank/questions.json')
  const raw = JSON.parse(fs.readFileSync(bankFile, 'utf8'))
  const qs = Array.isArray(raw) ? raw : raw.questions
  const snap = startTagging('tsk_tag_test', qs[0].stem_plain)
  assert.equal(snap.state, 'running')
  assert.equal(getTagging('tsk_tag_test')?.state, 'running')
  // 等待后台 promise 落地（exact 命中不调模型，应很快）
  for (let i = 0; i < 40; i++) {
    const cur = getTagging('tsk_tag_test')
    if (cur && cur.state !== 'running') break
    await new Promise((r) => setTimeout(r, 25))
  }
  const done = getTagging('tsk_tag_test')
  assert.equal(done?.state, 'ready')
  assert.ok(done!.knowledge_points.length >= 1)
  assert.equal(getTagging('tsk_unknown'), null)
})

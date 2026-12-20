/**
 * 生成受控知识标签词表 assets/bank/knowledge-tags.json（T1）。
 *
 * 规则（确定性、可重复运行）：
 *  1) 归一化键：NFKC → 去空白 → 去括号注记 → 去前缀（利用/通过/借助/运用/应用/用）→ 去「的」/「问题」/「法」后缀；
 *  2) 按出现次数取前 TOP_N 个键为受控标签，展示名取该键下最高频的原始写法；
 *  3) 其余标签：若受控标签名是其子串（或反之，长度≥3）→ 归入该标签（aliases）；
 *  4) 仍无法归入的 → 归入所属专题的「XX综合」兜底标签（aliases）。
 *
 * 受控词表仅由数学题库生成（`subject === 'math'`）；物理题库知识点体系独立，不混入数学词表。
 * 用法：node scripts/build-tag-dict.mjs [--check]
 *   --check 只打印统计并校验阈值（canonical ≤ 300、映射率 100%、单词条占比 ≤ 15%），不写文件。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BANK = path.join(ROOT, 'assets', 'bank', 'questions.json')
const OUT = path.join(ROOT, 'assets', 'bank', 'knowledge-tags.json')
const TOP_N = 140
const MAX_CANONICAL = 300
const MAX_SINGLETON_RATIO = 0.15

const TOPIC_ZH = {
  bridging: '衔接基础',
  exponential: '指数函数',
  logic: '常用逻辑用语',
  set: '集合',
  'function-concept': '函数概念',
  'mean-inequality': '基本不等式',
  monotonicity: '函数单调性',
  parity: '函数奇偶性',
  'power-function': '幂函数',
  quadratic: '二次函数与不等式',
  'function-range': '函数值域',
  logarithm: '对数函数',
  complex: '复数',
  'solid-geometry': '立体几何',
  triangle: '解三角形',
  vector: '平面向量',
}

export function normKey(raw) {
  let s = String(raw ?? '').normalize('NFKC').replace(/\s+/g, '')
  s = s.replace(/（/g, '(').replace(/）/g, ')')
  s = s.replace(/\([^()]*\)$/g, '')
  s = s.replace(/^(利用|通过|借助|运用|应用|用)/, '')
  s = s.replace(/的/g, '')
  s = s.replace(/问题$/, '')
  s = s.replace(/法$/, '')
  return s
}

function loadBank() {
  const raw = JSON.parse(fs.readFileSync(BANK, 'utf8'))
  return Array.isArray(raw) ? raw : raw.questions
}

export function buildDictionary(questions) {
  const freq = new Map() // raw tag -> count
  const tagTopics = new Map() // raw tag -> topic counts
  for (const q of questions) {
    const kps = Array.isArray(q.knowledge_points) ? q.knowledge_points : []
    for (const k of kps) {
      const t = String(k ?? '').trim()
      if (!t) continue
      freq.set(t, (freq.get(t) ?? 0) + 1)
      if (!tagTopics.has(t)) tagTopics.set(t, new Map())
      const m = tagTopics.get(t)
      m.set(q.topic, (m.get(q.topic) ?? 0) + 1)
    }
  }
  const topicOfTag = (t) => {
    const m = tagTopics.get(t)
    if (!m) return 'other'
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]
  }

  // 1) 按归一化键分桶
  const byKey = new Map() // key -> { rawNames: Map<name,count>, count }
  for (const [t, c] of freq) {
    const key = normKey(t)
    if (!key) continue
    if (!byKey.has(key)) byKey.set(key, { rawNames: new Map(), count: 0 })
    const row = byKey.get(key)
    row.rawNames.set(t, c)
    row.count += c
  }
  const keys = Array.from(byKey.entries()).sort(
    (a, b) => b[1].count - a[1].count || a[0].length - b[0].length || a[0].localeCompare(b[0]),
  )

  const canonical = [] // { name, topic, aliases:Set, count }
  const keyToCanon = new Map()
  for (const [key, row] of keys.slice(0, TOP_N)) {
    const name = Array.from(row.rawNames.entries()).sort(
      (a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]),
    )[0][0]
    const c = { name, topic: topicOfTag(name), aliases: new Set(), count: row.count }
    canonical.push(c)
    keyToCanon.set(key, c)
  }

  // 2) 其余键：子串匹配到已选受控标签
  const leftovers = []
  for (const [key, row] of keys.slice(TOP_N)) {
    let hit = null
    let hitLen = 0
    for (const c of canonical) {
      const cn = normKey(c.name)
      if (cn.length < 2) continue
      if (key.includes(cn) || (cn.includes(key) && key.length >= 3)) {
        if (cn.length > hitLen) {
          hit = c
          hitLen = cn.length
        }
      }
    }
    if (hit) {
      keyToCanon.set(key, hit)
      hit.aliases.add(Array.from(row.rawNames.keys())[0])
    } else {
      leftovers.push([key, row])
    }
  }

  // 3) 兜底：按专题聚类为「XX综合」受控标签
  const bucketByTopic = new Map()
  for (const [key, row] of leftovers) {
    const anyRaw = Array.from(row.rawNames.keys())[0]
    const topic = topicOfTag(anyRaw)
    const zh = TOPIC_ZH[topic] ?? '综合'
    const bname = `${zh}综合`
    let c = bucketByTopic.get(bname)
    if (!c) {
      c = { name: bname, topic, aliases: new Set(), count: 0 }
      bucketByTopic.set(bname, c)
      canonical.push(c)
    }
    c.count += row.count
    for (const raw of row.rawNames.keys()) {
      if (raw !== bname) c.aliases.add(raw)
      keyToCanon.set(key, c)
    }
  }

  // 4) 组装：受控标签 + 别名（未作为 name 的原始写法全部进 aliases）
  canonical.forEach((c, i) => {
    c.id = `kp-${String(i + 1).padStart(3, '0')}`
  })
  const nameToCanon = new Map(canonical.map((c) => [c.name, c]))
  for (const [t] of freq) {
    const key = normKey(t)
    const c = keyToCanon.get(key)
    if (!c) continue
    if (t !== c.name && !nameToCanon.has(t)) c.aliases.add(t)
  }
  for (const c of canonical) c.aliases.delete(c.name)

  // 统计：映射后的单词条占比
  const mappedCount = new Map(canonical.map((c) => [c.name, 0]))
  let mapped = 0
  for (const q of questions) {
    for (const raw of q.knowledge_points ?? []) {
      const c = keyToCanon.get(normKey(String(raw).trim()))
      if (c) {
        mapped++
        mappedCount.set(c.name, mappedCount.get(c.name) ?? 0)
      }
    }
  }
  const totalTags = questions.reduce((a, q) => a + (q.knowledge_points?.length ?? 0), 0)
  const singletons = Array.from(mappedCount.values()).filter((v) => v === 1).length
  const tags = canonical
    .map((c) => ({
      id: c.id,
      name: c.name,
      aliases: Array.from(c.aliases).sort((a, b) => a.localeCompare(b, 'zh-CN')),
      topic: c.topic,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))

  return {
    dict: { version: '1.0', generated_at: new Date().toISOString(), source: 'assets/bank/questions.json', top_n: TOP_N, tags },
    stats: {
      raw_tags: freq.size,
      canonical_count: tags.length,
      alias_total: tags.reduce((a, t) => a + t.aliases.length, 0),
      mapped_ratio: Number((mapped / Math.max(1, totalTags)).toFixed(4)),
      unmapped: totalTags - mapped,
      singletons,
      singleton_ratio: Number((singletons / Math.max(1, tags.length)).toFixed(4)),
    },
  }
}

function main() {
  const checkOnly = process.argv.includes('--check')
  // 物理题库（subject=physics）知识点不参与数学受控词表；未写 subject 的旧数据按 math 处理
  const questions = loadBank().filter((q) => q.subject === 'math' || !q.subject)
  const { dict, stats } = buildDictionary(questions)
  const problems = []
  if (stats.canonical_count > MAX_CANONICAL) problems.push(`canonical_count=${stats.canonical_count} > ${MAX_CANONICAL}`)
  if (stats.mapped_ratio !== 1) problems.push(`mapped_ratio=${stats.mapped_ratio} < 1`)
  if (stats.singleton_ratio > MAX_SINGLETON_RATIO) problems.push(`singleton_ratio=${stats.singleton_ratio} > ${MAX_SINGLETON_RATIO}`)
  if (!checkOnly) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true })
    fs.writeFileSync(OUT, JSON.stringify(dict, null, 2) + '\n')
  }
  console.log(JSON.stringify({ checkOnly, out: path.relative(ROOT, OUT), ...stats, ok: problems.length === 0, problems }, null, 2))
  if (problems.length) process.exitCode = 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()

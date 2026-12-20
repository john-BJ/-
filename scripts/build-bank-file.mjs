#!/usr/bin/env node
/**
 * 把「赵礼显讲义题库」15 个专题文件合并为站点题库文件（BANK_FILE）。
 *
 * 用法：
 *   node scripts/build-bank-file.mjs [--src D:\题库\题库数据] [--out data/bank] [--figures]
 *
 * 只做「可审计的字段映射」，不改题干、答案、解析内容：
 *   1. error_labels / nodes[].common_errors：英文七类 → 站点 ErrorLabel 中文七类，原值另存 *_raw
 *   2. figures[].url：figures/xxx.png → /figures/xxx.png，并把图片复制到 <out>/figures
 *   3. tags：去空格、空格转 '-'，其余保留（中文标签不做翻译）
 *   4. 顶层按 question_id 升序；保留 schema_version=1.2
 * 产出：<out>/questions.json、<out>/build-report.json
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const SRC = path.resolve(arg('src', process.env.BANK_SOURCE_DIR || 'D:\\题库\\题库数据'))
const OUT = path.resolve(arg('out', path.join(process.cwd(), 'data', 'bank')))
const COPY_FIGURES = !args.includes('--no-figures')

const TOPICS = [
  'bridging', 'set', 'logic', 'quadratic', 'mean-inequality', 'function-concept',
  'function-range', 'monotonicity', 'parity', 'power-function', 'exponential',
  'logarithm', 'complex', 'vector', 'triangle', 'solid-geometry',
]
const LABEL_MAP = {
  concept_misuse: '概念误用',
  condition_omission: '条件遗漏',
  formula_misuse: '公式误用',
  sign_error: '符号错误',
  step_skip: '跳步',
  calculation_error: '计算失误',
  reading_error: '审题偏差',
}
/**
 * ID 正则：规范 §3.2 写作 ^[A-Z]{2,6}-...$，但其自身示例 "M-TOP-001" 与题库全部
 * 761 题的首段都是单字母 M。按示例与既有数据放宽首段为 1–6 位（已在交付说明列为偏差）。
 */
const ID_RE = /^[A-Z]{1,6}-[A-Z0-9]{2,8}-\d{3}$/

const warnings = []
const errors = []

function warn(code, qid, message) {
  warnings.push({ code, question_id: qid, message })
}

function mapLabels(list, qid, what) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const raw of list) {
    const zh = LABEL_MAP[raw] ?? (Object.values(LABEL_MAP).includes(raw) ? raw : null)
    if (!zh) {
      warn('W-LABEL-UNKNOWN', qid, `${what} 含未识别错因 ${raw}，已丢弃`)
      continue
    }
    if (!out.includes(zh)) out.push(zh)
  }
  return out
}

function fixTags(tags, qid) {
  if (!Array.isArray(tags)) return []
  const out = []
  for (const t of tags) {
    const cleaned = String(t).trim().replace(/\s+/g, '-')
    if (!cleaned) continue
    if (cleaned !== t) warn('W-TAG-STYLE', qid, `标签 "${t}" 已规范为 "${cleaned}"`)
    if (!out.includes(cleaned)) out.push(cleaned)
  }
  return out
}

function contentHash(q) {  const norm = (s) => String(s ?? '').replace(/\s+/g, '')
  const nodes = (q.standard_solution?.nodes ?? []).map((n) => norm(n.formula)).join('|')
  return crypto
    .createHash('sha256')
    .update([norm(q.stem_plain), norm(q.answer), norm(q.standard_solution?.method), nodes].join('|'))
    .digest('hex')
}

/** 供导入服务复用的哈希口径（保持一致） */
export { contentHash }

async function main() {
  await fsp.mkdir(OUT, { recursive: true })
  const files = (await fsp.readdir(SRC)).filter((f) => /^math-.+-001\.json$/.test(f)).sort()
  if (!files.length) throw new Error(`源目录没有专题文件：${SRC}`)

  const items = []
  const seen = new Map()
  const figFiles = new Set()

  for (const file of files) {
    const raw = JSON.parse(await fsp.readFile(path.join(SRC, file), 'utf8'))
    if (!Array.isArray(raw)) throw new Error(`${file} 顶层不是数组`)
    for (const q of raw) {
      const qid = String(q.question_id ?? '').trim().toUpperCase()
      if (!qid) { errors.push({ code: 'E-MISSING-ID', question_id: null, message: `${file} 有题缺 question_id` }); continue }
      if (!ID_RE.test(qid)) errors.push({ code: 'E-BAD-ID', question_id: qid, message: `${qid} 不符合 ID 正则` })
      if (seen.has(qid)) { errors.push({ code: 'E-DUP-ID', question_id: qid, message: `${qid} 在 ${file} 与 ${seen.get(qid)} 重复` }); continue }
      seen.set(qid, file)
      if (!TOPICS.includes(q.topic)) errors.push({ code: 'E-TOPIC', question_id: qid, message: `topic=${q.topic} 不在枚举` })

      const out = { ...q, question_id: qid }

      /**
       * stem_plain：题干纯文本（不含 $ 与 Markdown），与 `hint`（解题思路）分工。
       * 2026-12 起两者已拆分：stem_plain 只放题干转写，思路文本存 hint。
       * 这里仅兜底——若 stem_plain 仍为空或含 $，按 stem 去 $ 派生并告警。
       */
      const plainBad = !q.stem_plain || String(q.stem_plain).includes('$')
      if (plainBad) {
        out.stem_plain = String(q.stem ?? '')
          .replace(/\$/g, '')
          .replace(/\*\*|__/g, '')
          .replace(/`/g, '')
        warn('W-PLAIN-DERIVED', qid, 'stem_plain 含 $ 或为空，已按 stem 派生纯文本')
      }

      if (!out.hint || !String(out.hint).trim()) {
        warn('W-HINT-MISSING', qid, 'hint（解题思路）为空')
      }

      const labelsRaw = q.error_labels
      out.error_labels = mapLabels(q.error_labels, qid, 'error_labels')
      if (labelsRaw && JSON.stringify(labelsRaw) !== JSON.stringify(out.error_labels)) out.error_labels_raw = labelsRaw

      out.standard_solution = { ...q.standard_solution }
      out.standard_solution.nodes = (q.standard_solution?.nodes ?? []).map((n) => {
        const node = { ...n }
        const rawErr = n.common_errors
        node.common_errors = mapLabels(n.common_errors, qid, `${n.node_id}.common_errors`)
        if (rawErr && JSON.stringify(rawErr) !== JSON.stringify(node.common_errors)) node.common_errors_raw = rawErr
        return node
      })

      out.tags = fixTags(q.tags, qid)

      out.figures = (q.figures ?? []).map((f) => {
        let url = String(f.url ?? '')
        const base = url.split('/').pop()
        if (url.startsWith('figures/')) url = '/' + url
        else if (!url.startsWith('/') && !/^https?:/.test(url)) url = '/figures/' + base
        if (base) figFiles.add(base)
        return { ...f, url }
      })

      if (!out.schema_version) out.schema_version = '1.2'
      if (out.schema_version !== '1.2') errors.push({ code: 'E-SCHEMA-VERSION', question_id: qid, message: `schema_version=${out.schema_version}` })
      if (out.subject !== 'math') errors.push({ code: 'E-SUBJECT', question_id: qid, message: `subject=${out.subject}` })
      if (!out.chapter) errors.push({ code: 'E-CHAPTER', question_id: qid, message: 'chapter 为空' })
      if (!Array.isArray(out.knowledge_points) || !out.knowledge_points.length) errors.push({ code: 'E-KP', question_id: qid, message: 'knowledge_points 为空' })
      if (!out.answer) errors.push({ code: 'E-ANSWER', question_id: qid, message: 'answer 为空' })
      if (!out.analysis || out.analysis.length < 30) errors.push({ code: 'E-ANALYSIS', question_id: qid, message: 'analysis 缺失或过短' })
      if (!out.full_derivation || out.full_derivation.length < 3) errors.push({ code: 'E-DERIVATION', question_id: qid, message: 'full_derivation 少于 3 段' })
      if (String(out.stem ?? '').includes('如图') && !out.figures.length) errors.push({ code: 'E-FIGURE', question_id: qid, message: '题干含“如图”但无题图' })
      if (out.standard_solution?.answer !== out.answer) errors.push({ code: 'E-SOLUTION', question_id: qid, message: 'standard_solution.answer 与顶层层不一致' })

      items.push(out)
    }
  }

  items.sort((a, b) => (a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0))

  // 内容重复（同 stem_plain+answer 视为疑似重复，不合并）
  const byHash = new Map()
  for (const q of items) {
    const h = contentHash(q)
    q._content_hash = h
    if (byHash.has(h)) {
      warn('W-DUP-CONTENT', q.question_id, `与 ${byHash.get(h)} 内容指纹相同`)
    } else byHash.set(h, q.question_id)
  }

  // 输出前去掉内部字段（_content_hash 在导入服务里重算）
  const payload = items.map(({ _content_hash, ...rest }) => rest)
  const json = JSON.stringify(payload, null, 2) + '\n'
  const target = path.join(OUT, 'questions.json')
  await fsp.writeFile(target + '.tmp', json, 'utf8')
  await fsp.rename(target + '.tmp', target)

  let copied = 0
  if (COPY_FIGURES && figFiles.size) {
    await fsp.mkdir(path.join(OUT, 'figures'), { recursive: true })
    for (const name of figFiles) {
      const from = path.join(SRC, 'figures', name)
      if (!fs.existsSync(from)) { warn('W-FIGURE-MISSING', null, `题图缺失 ${name}`); continue }
      await fsp.copyFile(from, path.join(OUT, 'figures', name))
      copied++
    }
  }

  const counts = {
    total: payload.length,
    by_topic: Object.fromEntries(TOPICS.map((t) => [t, payload.filter((q) => q.topic === t).length])),
    by_difficulty: payload.reduce((acc, q) => ((acc[q.difficulty] = (acc[q.difficulty] ?? 0) + 1), acc), {}),
    by_type: payload.reduce((acc, q) => ((acc[q.question_type ?? 'unknown'] = (acc[q.question_type ?? 'unknown'] ?? 0) + 1), acc), {}),
    figures: payload.reduce((n, q) => n + (q.figures?.length ?? 0), 0),
  }
  const report = {
    built_at: new Date().toISOString(),
    source_dir: SRC,
    output: target,
    bytes: Buffer.byteLength(json),
    sha256: crypto.createHash('sha256').update(json).digest('hex'),
    source_files: files,
    counts,
    figures_copied: copied,
    errors,
    warnings,
  }
  await fsp.writeFile(path.join(OUT, 'build-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')

  console.log(`[bank] ${payload.length} 题 → ${target} (${(report.bytes / 1024 / 1024).toFixed(2)} MB)`)
  console.log('[bank] topic:', JSON.stringify(counts.by_topic))
  console.log('[bank] 难度:', JSON.stringify(counts.by_difficulty), '题型:', JSON.stringify(counts.by_type))
  console.log(`[bank] 题图 ${counts.figures} 处 / 复制 ${copied} 张；E=${errors.length} W=${warnings.length}`)
  if (errors.length) {
    for (const e of errors.slice(0, 20)) console.error('  E', e.code, e.question_id, e.message)
    process.exitCode = 1
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

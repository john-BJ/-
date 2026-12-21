/**
 * V0.9.4 回归：逐步判定误判修复 / 公式定界符 / 带步骤填空走确认 / 次生错误归一 / 内部文案清理 / PDF 能力
 *
 * 独立启动一个 mock 实例（端口 8894，临时 DATA_DIR），不依赖外部服务或真实模型：
 *  1) 种子题：填空题 + 2 步手写过程（样本 3 内容）→ 不得直答；确认 → 批改 → 首错步 1、概念误用、答案 (1,3)
 *  2) 样本 1/2/5/8 全流程 → 校验首错步/主标签（全对样本不再误报、第 2 步不再被误判符号错误）
 *  3) 样本 1 识别 meta.warnings 不含 OCR 技术告警；/api/pdf-capability 返回格式
 *  4) 源码扫描：用户界面不再出现「接口桩 / 下一迭代 / 联调 / 本机未装 Chrome/Edge / model_solution」等文案
 *
 * 运行：node scripts/qa-v094.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = process.cwd()
const dataDir = path.join(root, '.tmp-v094-qa')
fs.rmSync(dataDir, { recursive: true, force: true })
fs.mkdirSync(dataDir, { recursive: true })

const step = (idx, text, latex) => ({ idx, text, latex, bbox: null, readable: true, conf: 0.9, status: 'verified' })
const recS3 = {
  task_id: 'rec_v094_s3',
  image_id: 'img_seed_s3',
  owner_id: 'u_demo',
  sample_id: null,
  created_at: new Date().toISOString(),
  image_uri: '/api/images/img_seed_s3',
  channel_ocr: { stem: [], formulas: [], layout: { regions: [] } },
  channel_vision: {
    steps: [step(1, '令 x=0，得 y=a^{-1}+2', 'x=0\\Rightarrow y=a^{-1}+2'), step(2, '所以定点为 (0,3)', '(0,3)')],
    removed_marks: [],
    logical_steps: [],
  },
  diff: [],
  questions: [
    {
      sub_id: 'q1',
      idx: 1,
      bbox: null,
      stem_text: '函数 y=a^{x-1}+2（a>0，a≠1）的图象恒过定点 ______。',
      question_type: 'fill_blank',
      steps: [step(1, '令 x=0，得 y=a^{-1}+2', 'x=0\\Rightarrow y=a^{-1}+2'), step(2, '所以定点为 (0,3)', '(0,3)')],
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
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ version: 1, recognitions: [recS3] }))

const port = 8894
const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], {
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    PROVIDER_MODE: 'mock',
    JWT_SECRET: 'test-secret-v094',
    OFFICIAL_SOLUTION: '0',
    STEP_AUDIT_AI: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLogs = ''
child.stdout.on('data', (d) => (serverLogs += d))
child.stderr.on('data', (d) => (serverLogs += d))

const base = `http://127.0.0.1:${port}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`)
      if (r.ok) return true
    } catch {}
    await sleep(400)
  }
  return false
}

const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra })
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? ' · ' + extra : ''}`)
}
let token = ''
async function j(p, init = {}, auth = true) {
  const headers = {
    ...(init.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
    ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
  }
  const res = await fetch(`${base}/api${p}`, { ...init, headers })
  let data = null
  try {
    data = await res.json()
  } catch {}
  return { status: res.status, data }
}
async function poll(taskId) {
  for (let i = 0; i < 120; i++) {
    const r = await j(`/tasks/${taskId}`)
    if (r.data?.status === 'succeeded' || r.data?.status === 'failed') return r.data
    await sleep(250)
  }
  return null
}
async function runSample(sampleId, file) {
  const buf = await fs.promises.readFile(`apps/server/public/samples/${file}`)
  const form = new FormData()
  form.append('sample_id', sampleId)
  form.append('phash', 'qa-v094-' + sampleId)
  form.append('file', new Blob([buf], { type: 'image/png' }), file)
  const up = await j('/uploads', { method: 'POST', body: form })
  if (up.status !== 200) throw new Error(`upload ${up.status} ${JSON.stringify(up.data)}`)
  const t = await j('/recognize', { method: 'POST', body: JSON.stringify({ image_id: up.data.image_id }) })
  const done = await poll(t.data.task_id)
  if (done?.status !== 'succeeded') throw new Error(`recognize failed: ${JSON.stringify(done?.error)}`)
  const rec = (await j(`/recognitions/${t.data.task_id}`)).data
  const steps = rec.channel_vision.steps.map((s, i) => ({ idx: i + 1, text: s.text, latex: s.latex, included: true }))
  const conflicts = rec.diff.filter((d) => d.status === 'conflict').map((d) => d.step)
  const cfm = await j('/solutions/confirm', {
    method: 'POST',
    body: JSON.stringify({ task_id: t.data.task_id, steps, student_note: 'qa-v094', edits: [], resolved_conflicts: conflicts }),
  })
  if (cfm.status !== 200) throw new Error(`confirm ${cfm.status} ${JSON.stringify(cfm.data)}`)
  const g = await j('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: cfm.data.confirm_id }) })
  const gd = await poll(g.data.task_id)
  if (gd?.status !== 'succeeded') throw new Error(`grade failed: ${JSON.stringify(gd?.error)}`)
  const grade = (await j(`/gradings/${g.data.task_id}`)).data
  return { rec, grade }
}

try {
  const up = await waitUp()
  check('mock 实例启动', up)
  if (!up) throw new Error('server not up')

  const login = await j('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'demo123', password: 'demo1234' }) }, false)
  check('演示账号登录', login.status === 200)
  token = login.data?.access_token

  /* ---------- T2：带手写步骤的填空题 ---------- */
  const direct = await j('/direct-answers', { method: 'POST', body: JSON.stringify({ task_id: 'rec_v094_s3', sub_id: 'q1' }) })
  check('T2 带步骤填空题不走直接答案（400 NOT_DIRECT_TYPE）', direct.status === 400 && direct.data?.error?.code === 'NOT_DIRECT_TYPE', `${direct.status} ${direct.data?.error?.code}`)

  const cfm = await j('/solutions/confirm', {
    method: 'POST',
    body: JSON.stringify({
      task_id: 'rec_v094_s3',
      sub_id: 'q1',
      steps: recS3.questions[0].steps.map((s) => ({ ...s, included: true })),
      student_note: 'qa-v094',
      edits: [],
      resolved_conflicts: [],
    }),
  })
  check('T2 带步骤填空题允许进入回显确认', cfm.status === 200 && Boolean(cfm.data?.confirm_id), `${cfm.status}`)
  if (cfm.status === 200) {
    const g = await j('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: cfm.data.confirm_id }) })
    const gd = await poll(g.data.task_id)
    check('T2 批改任务成功', gd?.status === 'succeeded', gd?.error?.message ?? '')
    const grade = (await j(`/gradings/${g.data.task_id}`)).data
    check('T2 答案 (1,3)', String(grade?.answer_latex ?? '').replace(/\s/g, '') === '(1,3)', String(grade?.answer_latex))
    check('T2 首错步 = 第 1 步', grade?.error_localization?.first_error_step === 1, String(grade?.error_localization?.first_error_step))
    check('T2 主标签 = 概念误用', grade?.error_localization?.primary_label === '概念误用', String(grade?.error_localization?.primary_label))
    check('T2 带公式无「公式格式有误」风险（answer 不含 $）', !String(grade?.answer_latex ?? '').includes('$'))
  }

  /* ---------- T0/T3：样本判定 ---------- */
  const s1 = await runSample('s1', 's1-exp-compare.png')
  check('T0 样本1 首错步=1', s1.grade.error_localization.first_error_step === 1, String(s1.grade.error_localization.first_error_step))
  check('T0 样本1 主标签=符号错误', s1.grade.error_localization.primary_label === '符号错误', String(s1.grade.error_localization.primary_label))
  const s1Items = s1.grade.meta.step_judgement ?? []
  check('T0 样本1 第 2 步成立（不判有误）', s1Items.find((i) => i.step === 2)?.verdict !== 'wrong', JSON.stringify(s1Items.find((i) => i.step === 2)))
  check(
    'T3 样本1 次生错误不含首错步且按步号升序去重',
    (() => {
      const arr = s1.grade.secondary_errors ?? []
      const steps = arr.map((x) => x.step)
      return steps.every((n) => n > 1) && steps.every((n, i) => i === 0 || n > steps[i - 1]) && new Set(steps).size === steps.length
    })(),
    JSON.stringify(s1.grade.secondary_errors),
  )

  const s5 = await runSample('s5', 's5-log-eval.png')
  check('T0 全对样本5 overall=correct', s5.grade.overall === 'correct', String(s5.grade.overall))
  check('T0 全对样本5 不报首错步/错因', s5.grade.error_localization.first_error_step == null && s5.grade.error_localization.primary_label == null, JSON.stringify({ step: s5.grade.error_localization.first_error_step, label: s5.grade.error_localization.primary_label }))
  check('T0 全对样本5 无次生错误', (s5.grade.secondary_errors ?? []).length === 0, JSON.stringify(s5.grade.secondary_errors))
  check('T0 全对样本5 步骤无「有误」', !(s5.grade.meta.step_judgement ?? []).some((i) => i.verdict === 'wrong'), JSON.stringify(s5.grade.meta.step_judgement))

  const s2 = await runSample('s2', 's2-exp-equation.png')
  check('T0 样本2 首错步=2', s2.grade.error_localization.first_error_step === 2, String(s2.grade.error_localization.first_error_step))
  check('T0 样本2 主标签为跳步/条件遗漏（非符号错误）', ['跳步', '条件遗漏'].includes(s2.grade.error_localization.primary_label), String(s2.grade.error_localization.primary_label))
  check('T0 样本2 第 3 步不判有误', (s2.grade.meta.step_judgement ?? []).find((i) => i.step === 3)?.verdict !== 'wrong', JSON.stringify((s2.grade.meta.step_judgement ?? []).find((i) => i.step === 3)))

  const s8 = await runSample('s8', 's8-log-compare.png')
  check('T0 样本8 第 1 步不判有误', (s8.grade.meta.step_judgement ?? []).find((i) => i.step === 1)?.verdict !== 'wrong', JSON.stringify((s8.grade.meta.step_judgement ?? []).find((i) => i.step === 1)))
  check('T0 样本8 主标签为审题/概念类（非符号错误）', ['审题偏差', '概念误用'].includes(s8.grade.error_localization.primary_label), String(s8.grade.error_localization.primary_label))
  check('T1 样本8 答案 a>b>c 不带 $ 定界符', String(s8.grade.answer_latex).trim() === 'a>b>c' && !String(s8.grade.answer_latex).includes('$'), String(s8.grade.answer_latex))

  /* ---------- T4：确认页不再出现 OCR 技术告警 ---------- */
  const recWarnings = [...(s1.rec.meta?.warnings ?? []), ...(s5.rec.meta?.warnings ?? [])]
  check(
    'T4 确认页告警不含 OCR 版面/占位置信度技术文案',
    !recWarnings.some((w) => /版面坐标|占位值|印刷体通道未返回|双通道互校已降级/.test(String(w))),
    JSON.stringify(recWarnings),
  )

  /* ---------- T6：PDF 能力接口 ---------- */
  const cap = await j('/pdf-capability')
  check('T6 /api/pdf-capability 返回导出格式', cap.status === 200 && ['pdf', 'html'].includes(cap.data?.format), JSON.stringify(cap.data))

  /* ---------- T5：用户界面文案扫描 ---------- */
  const uiFiles = [
    'apps/web/src/pages/GradeView.tsx',
    'apps/web/src/pages/LedgerDetailView.tsx',
    'apps/web/src/pages/LedgerView.tsx',
    'apps/web/src/pages/MultiResultView.tsx',
    'apps/web/src/pages/ConfirmView.tsx',
    'apps/web/src/pages/FeynmanView.tsx',
    'apps/web/src/pages/RecognizeView.tsx',
    'apps/server/src/locate/service.ts',
  ]
  const banned = /接口桩|下一迭代|联调|本机未装 Chrome|服务端未装渲染器|来源：model_solution/
  const hits = []
  for (const f of uiFiles) {
    const src = fs.readFileSync(path.join(root, f), 'utf8')
    // 只检查字符串/JSX 文本中的用户可见内容：直接对整文件匹配，注释若命中也会暴露（便于清理）
    const m = src.match(banned)
    if (m) hits.push(`${f}: ${m[0]}`)
  }
  // locate/service.ts 的注释里有「下一迭代」字样属开发注释，单独允许；只校验 dual.reason 不再含禁词
  const filteredHits = hits.filter((h) => !h.startsWith('apps/server/src/locate/service.ts'))
  const locateSrc = fs.readFileSync(path.join(root, 'apps/server/src/locate/service.ts'), 'utf8')
  const locateLine = locateSrc.split('\n').find((l) => l.includes('reason:')) ?? ''
  check(
    'T5 用户可见文案不含内部/占位用语',
    filteredHits.length === 0 && !/接口桩|下一迭代|联调/.test(locateLine),
    `${filteredHits.join('; ')} ${locateLine.trim()}`,
  )
} catch (e) {
  console.error('ERR', e)
  check('脚本无异常', false, String(e))
} finally {
  child.kill()
  await sleep(300)
  try {
    fs.rmSync(dataDir, { recursive: true, force: true })
  } catch {}
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) {
  if (serverLogs) console.log('--- server logs tail ---\n' + serverLogs.slice(-1200))
  process.exit(1)
}

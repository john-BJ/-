/**
 * 模块三集成验证：错误步骤标记（mock 实例）
 * 用法：node scripts/qa-wrong-steps.mjs
 *
 * 覆盖：
 * 1) PATCH /api/gradings/:task_id/wrong-steps 去重排序、空数组清空、非法序号 400；
 * 2) 标记前后 /api/gradings/:id 的 result 逐字段一致（判分不受影响）；
 * 3) 多题子题各自独立（q1 / q2 的 wrong_steps 互不串）；
 * 4) 重启服务后 GET /api/ledger/:id 仍返回 wrong_steps（持久化）；
 * 5) 存在 wrong_steps 时开启费曼追问不报错（Q1：被标步骤作为追问靶点）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = process.cwd()
const dataDir = path.join(root, '.tmp-wrong-steps')
fs.rmSync(dataDir, { recursive: true, force: true })
fs.mkdirSync(dataDir, { recursive: true })

const bankRaw = JSON.parse(fs.readFileSync('assets/bank/questions.json', 'utf8'))
const items = Array.isArray(bankRaw) ? bankRaw : bankRaw.items
const byId = (id) => items.find((q) => q.question_id === id)
const mk = (id, sub) => {
  const q = byId(id)
  return {
    sub_id: sub,
    idx: Number(sub.slice(1)),
    bbox: null,
    stem_text: q.stem_plain,
    question_type: 'solution',
    options: q.options,
    steps: [],
    removed_marks: [],
    logical_steps: [],
    diff: [],
  }
}
const rec = {
  task_id: 'rec_seed_wrong',
  image_id: 'img_seed',
  owner_id: 'u_demo',
  sample_id: null,
  created_at: new Date().toISOString(),
  image_uri: '/api/images/img_seed',
  channel_ocr: { stem: [], formulas: [], layout: { regions: [] } },
  channel_vision: { steps: [], removed_marks: [], logical_steps: [] },
  diff: [],
  questions: [mk('M-BRG-001', 'q1'), mk('M-BRG-003', 'q2')],
  meta: { provider_mode: 'mock', ocr_conf_avg: 0, vision_conf_avg: 0.9, low_confidence: false, warnings: [], model_trace: [], oracle: null },
}
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ version: 1, recognitions: [rec] }))

const port = 8899
const base = `http://127.0.0.1:${port}`
let logs = ''
let child = null

function startServer() {
  logs = ''
  child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, PROVIDER_MODE: 'mock', JWT_SECRET: 'test-secret', OFFICIAL_SOLUTION: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => (logs += d))
  child.stderr.on('data', (d) => (logs += d))
}

function stopServer() {
  return new Promise((resolve) => {
    if (!child) return resolve()
    const c = child
    child = null
    c.once('exit', () => resolve())
    try {
      c.kill()
    } catch {
      resolve()
    }
    setTimeout(resolve, 3000)
  })
}

const wait = async () => {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`)
      if (r.ok) return true
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  return false
}

const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`)
}

let token = ''
const j = async (p, init = {}, auth = true) => {
  const headers = {
    ...(init.body ? { 'content-type': 'application/json' } : {}),
    ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
  }
  const res = await fetch(`${base}/api${p}`, { ...init, headers })
  let data = null
  try {
    data = await res.json()
  } catch {
    /* empty */
  }
  return { status: res.status, data }
}

const waitTask = async (id) => {
  for (let i = 0; i < 100; i++) {
    const t = await j(`/tasks/${id}`)
    if (t.data?.status === 'succeeded' || t.data?.status === 'failed') return t.data
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

const stripDynamic = (o) => {
  const { wrong_steps, student_free_note, ...rest } = o ?? {}
  return JSON.stringify(rest)
}

let gradeTaskA = ''
let gradeTaskB = ''
let totalA = 0

try {
  startServer()
  check('server up', await wait())

  const login = await j(
    '/auth/login',
    { method: 'POST', body: JSON.stringify({ email: 'demo@cuoti.local', password: 'demo1234', consent: { terms_version: 'v1', accepted: true } }) },
    false,
  )
  check('login', login.status === 200, String(login.status))
  token = login.data?.access_token

  const confirmAndGrade = async (subId, steps) => {
    const cfm = await j('/solutions/confirm', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_wrong', sub_id: subId, steps, student_note: '' }) })
    check(`confirm ${subId}`, cfm.status === 200, `${cfm.status} ${cfm.data?.error?.code ?? ''}`)
    const g = await j('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: cfm.data.confirm_id }) })
    check(`grade ${subId} 接受`, g.status === 200 && Boolean(g.data?.task_id), `${g.status} ${g.data?.error?.code ?? ''}`)
    const done = await waitTask(g.data.task_id)
    check(`grade ${subId} 任务成功`, done?.status === 'succeeded', done?.error?.message ?? '')
    return g.data.task_id
  }

  gradeTaskA = await confirmAndGrade('q1', [
    { idx: 1, text: 'x1+x2=-2, x1x2=-5', latex: 'x_1+x_2=-2', included: true },
    { idx: 2, text: 'x1^2+x2^2=14', latex: 'x_1^2+x_2^2=14', included: true },
  ])
  gradeTaskB = await confirmAndGrade('q2', [
    { idx: 1, text: 'x+1/x=3', latex: 'x+\\frac{1}{x}=3', included: true },
    { idx: 2, text: 'x^3+1/x^3=18', latex: 'x^3+\\frac{1}{x^3}=18', included: true },
  ])

  const before = await j(`/gradings/${gradeTaskA}`)
  check('gradings 初始 wrong_steps=[]', Array.isArray(before.data?.wrong_steps) && before.data.wrong_steps.length === 0, JSON.stringify(before.data?.wrong_steps))
  totalA = before.data?.total_steps ?? before.data?.skeleton?.length ?? 0
  check('gradings 带 total_steps/skeleton/stage 字段', totalA >= 2 && before.data?.skeleton?.length === totalA, `total=${totalA}`)

  // 去重排序
  const mark = await j(`/gradings/${gradeTaskA}/wrong-steps`, { method: 'PATCH', body: JSON.stringify({ wrong_steps: [totalA, 1, 1] }) })
  check('PATCH 去重并升序', mark.status === 200 && JSON.stringify(mark.data?.wrong_steps) === JSON.stringify([1, totalA]), `${mark.status} ${JSON.stringify(mark.data?.wrong_steps)}`)

  const after = await j(`/gradings/${gradeTaskA}`)
  check('标记后 wrong_steps 已更新', JSON.stringify(after.data?.wrong_steps) === JSON.stringify([1, totalA]), JSON.stringify(after.data?.wrong_steps))
  check('标记前后 result 逐字段一致（判分不受影响）', stripDynamic(before.data) === stripDynamic(after.data))

  // 非法序号 400
  for (const [name, body] of [
    ['越界', { wrong_steps: [totalA + 1] }],
    ['零/负数', { wrong_steps: [0] }],
    ['非整数', { wrong_steps: [1.5] }],
    ['非数字', { wrong_steps: ['1'] }],
    ['非数组', { wrong_steps: '1' }],
    ['缺字段', {}],
  ]) {
    const bad = await j(`/gradings/${gradeTaskA}/wrong-steps`, { method: 'PATCH', body: JSON.stringify(body) })
    check(`非法序号返回 400（${name}）`, bad.status === 400 && Boolean(bad.data?.error?.code), `${bad.status} ${bad.data?.error?.code ?? ''}`)
  }

  const cleared = await j(`/gradings/${gradeTaskA}/wrong-steps`, { method: 'PATCH', body: JSON.stringify({ wrong_steps: [] }) })
  check('空数组清空合法', cleared.status === 200 && JSON.stringify(cleared.data?.wrong_steps) === '[]', `${cleared.status}`)
  const afterClear = await j(`/gradings/${gradeTaskA}`)
  check('清空后 wrong_steps=[] 且 result 不变', JSON.stringify(afterClear.data?.wrong_steps) === '[]' && stripDynamic(before.data) === stripDynamic(afterClear.data))

  // 多题子题各自独立
  const markB = await j(`/gradings/${gradeTaskB}/wrong-steps`, { method: 'PATCH', body: JSON.stringify({ wrong_steps: [1] }) })
  check('子题 q2 标记 [1]', markB.status === 200 && JSON.stringify(markB.data?.wrong_steps) === '[1]')
  const markA = await j(`/gradings/${gradeTaskA}/wrong-steps`, { method: 'PATCH', body: JSON.stringify({ wrong_steps: [1, totalA] }) })
  check('子题 q1 标记 [1,total] 不受 q2 影响', markA.status === 200 && JSON.stringify(markA.data?.wrong_steps) === JSON.stringify([1, totalA]))
  const checkA = await j(`/gradings/${gradeTaskA}`)
  const checkB = await j(`/gradings/${gradeTaskB}`)
  check('多题隔离：q1 仍为 [1,total]', JSON.stringify(checkA.data?.wrong_steps) === JSON.stringify([1, totalA]))
  check('多题隔离：q2 仍为 [1]', JSON.stringify(checkB.data?.wrong_steps) === '[1]')

  // Q1：存在 wrong_steps 时开启费曼追问不报错
  const fey = await j('/feynman/start', { method: 'POST', body: JSON.stringify({ grade_task_id: gradeTaskA }) })
  check('存在 wrong_steps 时费曼开启正常', fey.status === 200 && Boolean(fey.data?.session?.session_id), `${fey.status} ${fey.data?.error?.code ?? ''}`)

  // 重启服务验证持久化
  await stopServer()
  try {
    fs.rmSync(path.join(dataDir, '.instance.lock'), { force: true })
  } catch {
    /* ignore */
  }
  await new Promise((r) => setTimeout(r, 300))
  startServer()
  check('server restarted', await wait())
  token = ''
  const login2 = await j(
    '/auth/login',
    { method: 'POST', body: JSON.stringify({ email: 'demo@cuoti.local', password: 'demo1234', consent: { terms_version: 'v1', accepted: true } }) },
    false,
  )
  check('relogin', login2.status === 200, String(login2.status))
  token = login2.data?.access_token

  const ledgerA = await j(`/ledger/${gradeTaskA}`)
  check('重启后 /api/ledger/:id 返回 wrong_steps', ledgerA.status === 200 && JSON.stringify(ledgerA.data?.wrong_steps) === JSON.stringify([1, totalA]), `${ledgerA.status} ${JSON.stringify(ledgerA.data?.wrong_steps)}`)
  check('重启后 grading.result 仍与标记前一致', stripDynamic(ledgerA.data?.grading) === stripDynamic(before.data))
  const ledgerB = await j(`/ledger/${gradeTaskB}`)
  check('重启后子题 q2 wrong_steps 独立保持 [1]', JSON.stringify(ledgerB.data?.wrong_steps) === '[1]')
  const recA = await j(`/records/${gradeTaskA}`)
  check('重启后 /api/records/:id 也带 wrong_steps', JSON.stringify(recA.data?.wrong_steps) === JSON.stringify([1, totalA]))
} catch (e) {
  console.error('ERR', e)
  check('脚本执行未抛异常', false, String(e))
} finally {
  await stopServer()
  try {
    fs.rmSync(dataDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) console.log('SERVER LOG TAIL:\n', logs.slice(-2000))
process.exit(failed.length ? 1 : 0)
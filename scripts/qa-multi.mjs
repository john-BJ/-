import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = process.cwd()
const dataDir = path.join(root, '.tmp-multi')
fs.rmSync(dataDir, { recursive: true, force: true })
fs.mkdirSync(dataDir, { recursive: true })

const bankRaw = JSON.parse(fs.readFileSync('assets/bank/questions.json', 'utf8'))
const items = Array.isArray(bankRaw) ? bankRaw : bankRaw.items
const byId = (id) => items.find((q) => q.question_id === id)
const mk = (id, sub, type, steps = []) => {
  const q = byId(id)
  return {
    sub_id: sub, idx: Number(sub.slice(1)), bbox: null, stem_text: q.stem_plain,
    question_type: type, options: q.options, steps, removed_marks: [], logical_steps: [], diff: [],
  }
}
const step = (idx, text, latex) => ({ idx, text, latex, bbox: null, readable: true, conf: 0.9, status: 'verified' })
const rec = {
  task_id: 'rec_seed_multi', image_id: 'img_seed', owner_id: 'u_demo', sample_id: null,
  created_at: new Date().toISOString(), image_uri: '/api/images/img_seed',
  channel_ocr: { stem: [], formulas: [], layout: { regions: [] } },
  channel_vision: { steps: [], removed_marks: [], logical_steps: [] },
  diff: [],
  questions: [
    mk('M-BRG-002', 'q1', 'single_choice'),
    mk('M-BRG-007', 'q2', 'fill_blank'),
    mk('M-BRG-001', 'q3', 'solution', [step(1, 'x1+x2=-2, x1x2=-5', 'x_1+x_2=-2'), step(2, 'x1^2+x2^2=14', 'x_1^2+x_2^2=14')]),
    mk('M-BRG-003', 'q4', 'solution', [step(1, 'x+1/x=3', 'x+\\frac{1}{x}=3'), step(2, 'x^3+1/x^3=18', 'x^3+\\frac{1}{x^3}=18')]),
  ],
  meta: { provider_mode: 'mock', ocr_conf_avg: 0, vision_conf_avg: 0.9, low_confidence: false, warnings: [], model_trace: [], oracle: null },
}
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({ version: 1, recognitions: [rec] }))

const port = 8898
const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], {
  env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, PROVIDER_MODE: 'mock', JWT_SECRET: 'test-secret', OFFICIAL_SOLUTION: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let logs = ''
child.stdout.on('data', (d) => (logs += d))
child.stderr.on('data', (d) => (logs += d))

const base = `http://127.0.0.1:${port}`
const wait = async () => {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return true } catch {}
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}
const results = []
const check = (name, ok, extra = '') => { results.push({ name, ok, extra }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`) }
let token = ''
const j = async (p, init = {}, auth = true) => {
  const headers = { ...(init.body ? { 'content-type': 'application/json' } : {}), ...(auth && token ? { authorization: `Bearer ${token}` } : {}) }
  const res = await fetch(`${base}/api${p}`, { ...init, headers })
  let data = null
  try { data = await res.json() } catch {}
  return { status: res.status, data }
}

try {
  const up = await wait()
  check('server up', up)
  const login = await j('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'demo@cuoti.local', password: 'demo1234', consent: { terms_version: 'v1', accepted: true } }) }, false)
  check('login', login.status === 200, String(login.status))
  token = login.data?.access_token

  // direct answers q1 choice / q2 fill
  for (const [sub, id] of [['q1', 'M-BRG-002'], ['q2', 'M-BRG-007']]) {
    const r = await j('/direct-answers', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: sub }) })
    const q = byId(id)
    check(`direct ${sub} 200`, r.status === 200, String(r.status))
    check(`direct ${sub} answer`, r.data?.answer === q.standard_solution.answer, `${r.data?.answer}`)
    check(`direct ${sub} analysis`, typeof r.data?.analysis === 'string' && r.data.analysis.length > 0)
    check(`direct ${sub} 无过程字段`, !['nodes', 'skeleton', 'derivation', 'steps', 'standard_solution'].some((k) => k in (r.data || {})))
  }
  // repeat idempotent
  const r2 = await j('/direct-answers', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: 'q1' }) })
  check('direct 幂等', r2.status === 200 && r2.data?.answer === 'A')

  // direct on solution q3 -> 400
  const bad = await j('/direct-answers', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: 'q3' }) })
  check('direct 拒绝解答题 400', bad.status === 400 && bad.data?.error?.code === 'NOT_DIRECT_TYPE', `${bad.status} ${bad.data?.code}`)

  // confirm direct type -> 400
  const cBad = await j('/solutions/confirm', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: 'q1', steps: [{ idx: 1, text: 'x', latex: null, included: true }] }) })
  check('confirm 拒绝选择题 400', cBad.status === 400 && cBad.data?.error?.code === 'NOT_SOLUTION_TYPE', `${cBad.status} ${cBad.data?.code}`)

  // confirm q3, then q4: version isolation
  const c3 = await j('/solutions/confirm', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: 'q3', steps: [{ idx: 1, text: 'x1+x2=-2, x1x2=-5', latex: 'x_1+x_2=-2', included: true }, { idx: 2, text: 'x1^2+x2^2=14', latex: 'x_1^2+x_2^2=14', included: true }], student_note: '' }) })
  check('confirm q3', c3.status === 200 && c3.data?.sub_id === 'q3' && c3.data?.version === 1, `${c3.status} ${JSON.stringify(c3.data).slice(0, 120)}`)
  const c4 = await j('/solutions/confirm', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: 'q4', steps: [{ idx: 1, text: 'x+1/x=3', latex: 'x+\\frac{1}{x}=3', included: true }, { idx: 2, text: 'x^3+1/x^3=18', latex: 'x^3+\\frac{1}{x^3}=18', included: true }], student_note: '' }) })
  check('confirm q4 独立 version=1', c4.status === 200 && c4.data?.sub_id === 'q4' && c4.data?.version === 1, `${c4.status} ${JSON.stringify(c4.data).slice(0, 120)}`)

  const g3 = await j('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: c3.data.confirm_id }) })
  check('grade q3 不被 q4 覆盖（无 STALE_CONFIRM）', g3.status === 200 && Boolean(g3.data?.task_id), `${g3.status} ${g3.data?.error?.code || ''}`)
  const g4 = await j('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: c4.data.confirm_id }) })
  check('grade q4', g4.status === 200 && Boolean(g4.data?.task_id), `${g4.status} ${g4.data?.code || ''}`)

  // wait tasks
  const waitTask = async (id) => {
    for (let i = 0; i < 80; i++) {
      const t = await j(`/tasks/${id}`)
      if (t.data?.status === 'succeeded' || t.data?.status === 'failed') return t.data
      await new Promise((r) => setTimeout(r, 300))
    }
    return null
  }
  const t3 = await waitTask(g3.data.task_id)
  const t4 = await waitTask(g4.data.task_id)
  check('grade q3 task succeeded', t3?.status === 'succeeded', t3?.error?.message || '')
  check('grade q4 task succeeded', t4?.status === 'succeeded', t4?.error?.message || '')

  // confirm q3 again -> version 2 for q3 only
  const c3b = await j('/solutions/confirm', { method: 'POST', body: JSON.stringify({ task_id: 'rec_seed_multi', sub_id: 'q3', steps: [{ idx: 1, text: 'x1+x2=-2, x1x2=-5', latex: 'x_1+x_2=-2', included: true }], student_note: '' }) })
  check('confirm q3 第二版 version=2', c3b.status === 200 && c3b.data?.version === 2, `${c3b.status} v=${c3b.data?.version}`)
  const stale = await j('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: c3.data.confirm_id }) })
  check('旧版本 q3 确认 409 STALE_CONFIRM', stale.status === 409 && stale.data?.error?.code === 'STALE_CONFIRM', `${stale.status} ${stale.data?.code}`)
} catch (e) {
  console.error('ERR', e)
} finally {
  child.kill()
  try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch {}
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length) { console.log('SERVER LOG TAIL:/n', logs.slice(-1500)) }
process.exit(failed.length ? 1 : 0)

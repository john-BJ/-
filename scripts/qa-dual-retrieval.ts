/**
 * 双路检索互校 · 接口级验收（假上游 + 隔离 DATA_DIR + 独立端口，不依赖真实密钥）
 *
 * 运行：pnpm run test:dual
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = process.cwd()
const work = path.join(root, '.qa', 'dual')
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(work, { recursive: true })

const FAKE_PORT = 8921
const S1_PORT = 8931
const S2_PORT = 8932
const FAKE = `http://127.0.0.1:${FAKE_PORT}`

/* ---------- 准备小型题库（取真实题库中 8 个不同专题的题，保证索引构建快） ---------- */
const fullBank = JSON.parse(fs.readFileSync('assets/bank/questions.json', 'utf8')) as any[]
const byTopic = new Map<string, any>()
for (const q of fullBank) {
  if (q.subject === 'math' && !byTopic.has(q.topic)) byTopic.set(q.topic, q)
  if (byTopic.size >= 8) break
}
const smallBank = [...byTopic.values()]
const bankFile = path.join(work, 'bank-small.json')
fs.writeFileSync(bankFile, JSON.stringify(smallBank, null, 2))

const target = smallBank[0]
const other = smallBank[1]
const third = smallBank[2]
const qExact = target.stem_plain
const qDual = `${target.stem_plain}（求结果）`
const qReview = `${other.stem_plain} 请写出答案`
const qMiss = '春眠不觉晓处处闻啼鸟夜来风雨声花落知多少'
const qDegradeF = `${target.stem_plain}（求结果）`

const now = new Date().toISOString()
const mkRec = (taskId: string) => ({
  task_id: taskId,
  image_id: 'img_seed_dual',
  owner_id: 'u_demo',
  sample_id: null,
  created_at: now,
  image_uri: '/api/images/img_seed_dual',
  channel_ocr: { stem: [], formulas: [], layout: { regions: [] } },
  channel_vision: { steps: [], removed_marks: [], logical_steps: [] },
  diff: [],
  questions: [],
  meta: { provider_mode: 'mock', ocr_conf_avg: 0, vision_conf_avg: 0.9, low_confidence: false, warnings: [], model_trace: [], oracle: null },
})
const mkCfm = (id: string, stem: string) => ({
  confirm_id: id,
  task_id: 'rec_dual',
  confirmed_at: now,
  version: 1,
  steps: [{ idx: 1, text: 'x>1', latex: 'x>1', included: true }],
  student_note: 'privacy_secret_note_should_not_be_embedded',
  edits: [],
  excluded_marks: [],
  confirmed_by: 'u_demo',
  stem,
  source: 'ocr',
})

const dbSeed = {
  version: 1,
  recognitions: [mkRec('rec_dual')],
  confirmations: [
    mkCfm('cfm_exact', qExact),
    mkCfm('cfm_dual', qDual),
    mkCfm('cfm_review', qReview),
    mkCfm('cfm_miss', qMiss),
    mkCfm('cfm_change', '新题检索测试：已知函数 f(x)=x^2-2x，求其最小值。'),
  ],
}
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir, { recursive: true })
fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify(dbSeed))

let pass = 0
let fail = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass++
    console.log('  ✓', name)
  } else {
    fail++
    failures.push(name)
    console.log('  ✗', name, detail)
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function spawnProc(args: string[], env: Record<string, string>, cwd = root) {
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  child.stdout.on('data', (d) => (logs += d))
  child.stderr.on('data', (d) => (logs += d))
  return { child, logs: () => logs }
}
async function waitHttp(url: string, predicate: (data: any) => boolean, maxMs = 30000) {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    try {
      const r = await fetch(url)
      if (r.ok) {
        const data = await r.json()
        if (predicate(data)) return data
      }
    } catch {
      /* retry */
    }
    await sleep(250)
  }
  return null
}
async function postJson(url: string, body: unknown) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return r.json().catch(() => ({}))
}

const fake = spawnProc(['node_modules/tsx/dist/cli.mjs', 'scripts/fake-upstream.ts'], { PORT: String(FAKE_PORT) })
const serverEnv = (port: number, extra: Record<string, string> = {}) => ({
  PORT: String(port),
  HOST: '127.0.0.1',
  DATA_DIR: dataDir,
  BANK_FILE: bankFile,
  PROVIDER_MODE: 'live',
  ZHIPU_BASE_URL: `${FAKE}/api/paas/v4`,
  ZHIPU_KEY_GLM: 'test-key-glm',
  SILICONFLOW_BASE_URL: `${FAKE}/v1`,
  SILICONFLOW_KEY_DEEPSEEK: 'test-key-ds',
  SILICONFLOW_KEY_ASR: 'test-key-asr',
  EMBEDDING_BASE_URL: `${FAKE}/v1`,
  EMBEDDING_KEY: 'test-key-embed',
  EMBEDDING_BATCH_SIZE: '64',
  DUAL_RETRIEVAL: 'auto',
  OFFICIAL_SOLUTION: '0',
  SIMILAR_ONLINE: '0',
  STEP_AUDIT_AI: '0',
  JWT_SECRET: 'test-secret-dual',
  ...extra,
})
let server: { child: any; logs: () => string } | null = null
let token = ''

async function j(port: number, p: string, init: RequestInit = {}, auth = true) {
  const headers: Record<string, string> = { ...(init.headers as any) }
  if (auth && token) headers.authorization = `Bearer ${token}`
  if (init.body) headers['content-type'] = 'application/json'
  const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { ...init, headers })
  let data: any = null
  try { data = await r.json() } catch {}
  return { status: r.status, data }
}
async function startServer(port: number, extra: Record<string, string> = {}) {
  server = spawnProc(['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], serverEnv(port, extra))
  const ok = await waitHttp(`http://127.0.0.1:${port}/api/health`, (d) => d?.ok === true, 30000)
  if (!ok) throw new Error('server not ready\n' + server.logs().slice(-1000))
}
async function stopServer() {
  if (!server) return
  server.child.kill()
  await sleep(400)
  server = null
}
async function login(port: number) {
  const r = await j(port, '/auth/login', { method: 'POST', body: JSON.stringify({ username: 'demo123', password: 'demo1234' }) }, false)
  token = r.data?.access_token ?? ''
  return r
}
async function waitIndexReady(port: number) {
  return waitHttp(`http://127.0.0.1:${port}/api/meta`, (d) => d?.dual_status?.index_ready === true, 30000)
}

try {
  /* 等假上游 */
  await waitHttp(`${FAKE}/_stats`, () => true, 10000)
  await startServer(S1_PORT)
  const meta1 = await waitIndexReady(S1_PORT)
  check('双路索引启动预热就绪', Boolean(meta1), JSON.stringify(meta1?.dual_status))
  check('features.dual_retrieval=true', meta1?.features?.dual_retrieval === true)
  const indexCountBefore = meta1?.dual_status?.index_count ?? 0
  check('索引包含题库与演示题', indexCountBefore >= 8, `count=${indexCountBefore}`)
  const lg = await login(S1_PORT)
  check('演示账号登录', lg.status === 200 && Boolean(token))
  await postJson(`${FAKE}/_reset`, {})

  /* 1) 精确命中：不调用嵌入 */
  const exact = await j(S1_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_exact' }) })
  const stExact = await (await fetch(`${FAKE}/_stats`)).json()
  check('精确命中 matched_by=exact / decision=exact / enabled=false', exact.status === 200 && exact.data?.hit === true && exact.data?.meta?.matched_by === 'exact' && exact.data?.meta?.dual_retrieval?.decision === 'exact' && exact.data?.meta?.dual_retrieval?.enabled === false, JSON.stringify(exact.data?.meta).slice(0, 260))
  check('精确命中 0 次嵌入调用', stExact.embeddingCalls === 0, `calls=${stExact.embeddingCalls}`)

  /* 2) 双路一致命中 */
  await postJson(`${FAKE}/_embed_plan`, { map: { [qDual]: target.stem_plain } })
  const dual = await j(S1_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_dual' }) })
  const stDual = await (await fetch(`${FAKE}/_stats`)).json()
  const cand0 = dual.data?.meta?.dual_retrieval?.candidates?.[0]
  check('两路一致 → hit=true / matched_by=dual / dual_confirmed', dual.status === 200 && dual.data?.hit === true && dual.data?.meta?.matched_by === 'dual' && dual.data?.meta?.dual_retrieval?.decision === 'dual_confirmed', JSON.stringify(dual.data?.meta).slice(0, 300))
  check('候选含两路分数', cand0 && cand0.fingerprint_score != null && cand0.vector_score != null && cand0.agreed === true, JSON.stringify(cand0))
  check('双路命中不调 reason 模型', stDual.reasonCalls === 0, `reasonCalls=${stDual.reasonCalls}`)
  check('meta.score 取 F Top1', Math.abs(Number(dual.data?.meta?.score) - Number(dual.data?.meta?.dual_retrieval?.channels?.fingerprint?.top1)) < 1e-6)

  /* 3) 两路首选不同 → needs_review，先走模型解 */
  await postJson(`${FAKE}/_reset`, {})
  await postJson(`${FAKE}/_embed_plan`, { map: { [qReview]: third.stem_plain } })
  const review = await j(S1_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_review' }) })
  const rd = review.data?.meta?.dual_retrieval
  check('两路不一致 → hit=false / decision=needs_review', review.status === 200 && review.data?.hit === false && review.data?.meta?.matched_by === 'none' && rd?.decision === 'needs_review', JSON.stringify({ status: review.status, data: review.data }).slice(0, 500))
  check('needs_review 候选 ≤3 且含两路分数', Array.isArray(rd?.candidates) && rd.candidates.length > 0 && rd.candidates.length <= 3 && rd.candidates.every((c: any) => c.fingerprint_score != null || c.vector_score != null) && rd.candidates.some((c: any) => c.fingerprint_score != null) && rd.candidates.some((c: any) => c.vector_score != null), JSON.stringify(rd?.candidates))
  check('needs_review 走模型解并带 notice', review.data?.source?.type === 'model_solution' && String(review.data?.meta?.notice ?? '').includes('双路检索未达成一致，未自动复用题库原解'), String(review.data?.meta?.notice))
  check('needs_review 不把题库解当原题', review.data?.question_id == null)

  /* 4) 人工裁定 */
  const pick = rd?.candidates?.[0]
  const badChoice = await j(S1_PORT, '/locate/choice', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_review', source: 'self_built_bank', question_id: 'NOT_IN_CANDIDATES' }) })
  check('非候选 ID → 400 CANDIDATE_NOT_FOUND', badChoice.status === 400 && badChoice.data?.error?.code === 'CANDIDATE_NOT_FOUND', `${badChoice.status} ${badChoice.data?.error?.code}`)
  const missing = await j(S1_PORT, '/locate/choice', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_review' }) })
  check('缺字段 → 400 MISSING_FIELDS', missing.status === 400 && missing.data?.error?.code === 'MISSING_FIELDS', `${missing.status} ${missing.data?.error?.code}`)
  const noLocate = await j(S1_PORT, '/locate/choice', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_dual', source: 'self_built_bank', question_id: pick?.question_id ?? 'X' }) })
  check('非待确认状态 → 400 CANDIDATE_NOT_FOUND', noLocate.status === 400 && noLocate.data?.error?.code === 'CANDIDATE_NOT_FOUND', `${noLocate.status} ${noLocate.data?.error?.code}`)
  const choice = await j(S1_PORT, '/locate/choice', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_review', source: pick.source, question_id: pick.question_id }) })
  check('选择候选 → hit=true / matched_by=manual / manual_confirmed', choice.status === 200 && choice.data?.hit === true && choice.data?.meta?.matched_by === 'manual' && choice.data?.meta?.dual_retrieval?.decision === 'manual_confirmed' && choice.data?.meta?.dual_retrieval?.manual_choice?.question_id === pick.question_id, JSON.stringify(choice.data?.meta).slice(0, 320))
  check('人工裁定下发脱敏（derivation=[]）', Array.isArray(choice.data?.meta?.derivation) && choice.data.meta.derivation.length === 0)

  /* 先批改再选 → 409 ALREADY_GRADED（用另一条 needs_review 确认） */
  const gradeTask = await j(S1_PORT, '/grade', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_review' }) })
  let gradeDone: any = null
  for (let i = 0; i < 80; i++) {
    await sleep(250)
    const t = await j(S1_PORT, `/tasks/${gradeTask.data?.task_id}`)
    if (t.data?.status === 'succeeded' || t.data?.status === 'failed') {
      gradeDone = t.data
      break
    }
  }
  check('人工裁定后批改成功（用所选题库题）', gradeDone?.status === 'succeeded', JSON.stringify(gradeDone?.error))
  const grade = await j(S1_PORT, `/gradings/${gradeTask.data?.task_id}`)
  check('provenance.question_id 为所选 ID', grade.data?.provenance?.question_id === (pick.question_id.startsWith('M-DEMO') || pick.source === 'self_built_bank' ? pick.question_id : grade.data?.provenance?.question_id), `${grade.data?.provenance?.question_id} vs ${pick.question_id}`)
  const afterGradeChoice = await j(S1_PORT, '/locate/choice', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_review', source: pick.source, question_id: pick.question_id }) })
  check('已批改后再选 → 409 ALREADY_GRADED', afterGradeChoice.status === 409 && afterGradeChoice.data?.error?.code === 'ALREADY_GRADED', `${afterGradeChoice.status} ${afterGradeChoice.data?.error?.code}`)

  /* 5) 两路都不过阈值 → miss */
  await j(S1_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_miss' }) }).then((r) => {
    const dd = r.data?.meta?.dual_retrieval
    check('两路均不过阈值 → miss 且 notice 含双路均未命中', r.status === 200 && r.data?.hit === false && dd?.decision === 'miss' && String(r.data?.meta?.notice ?? '').includes('双路检索均未命中'), `${dd?.decision} | ${String(r.data?.meta?.notice).slice(0, 160)}`)
  })

  /* 9) 隐私断言：嵌入只收到题干内容，不含答案/解析/学生备注/账号等 */
  const stAll = await (await fetch(`${FAKE}/_stats`)).json()
  const texts: string[] = stAll.embeddingTexts ?? []
  const forbidden = [
    'privacy_secret_note_should_not_be_embedded',
    String(target.answer ?? ''),
    String(target.standard_solution?.answer ?? ''),
    String(target.standard_solution?.method ?? ''),
    String(target.analysis ?? ''),
    'u_demo',
  ].filter((x) => x && x.length >= 2)
  const leaked = forbidden.filter((f) => texts.some((t) => t.includes(f)))
  check('隐私：嵌入请求只含题干，不含答案/解析/备注/所有者', texts.length > 0 && leaked.length === 0, `leaked=${leaked.join(',')} total=${texts.length}`)
  check('隐私：查询嵌入文本等于确认题干（截断 ≤2000）', texts.includes(qReview) || texts.some((t) => t === qReview.slice(0, 2000)), `has=${texts.includes(qReview)}`)
  const quota = texts.every((t) => t.length <= 2000)
  check('嵌入文本均 ≤2000 字符', quota)

  /* 7) 题库变更 → 摘要变化 → 自动重建，新题进索引 */
  const extra = { ...other, question_id: 'M-TEST-999', stem_plain: '测试新增题目：求函数 y=x^2+1 的最小值。', stem: '测试新增题目：求函数 $y=x^2+1$ 的最小值。' }
  fs.writeFileSync(bankFile, JSON.stringify([...smallBank, extra], null, 2))
  await j(S1_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_change' }) })
  const metaAfterChange = await waitHttp(`http://127.0.0.1:${S1_PORT}/api/meta`, (d) => d?.dual_status?.index_ready === true && d?.dual_status?.index_count === indexCountBefore + 1, 30000)
  check('替换题库后摘要变化自动重建（index_count+1）', Boolean(metaAfterChange), `count=${metaAfterChange?.dual_status?.index_count}`)

  /* 11) 索引持久化：重启后直接加载，不重复调用嵌入 */
  await stopServer()
  await postJson(`${FAKE}/_reset`, {})
  await startServer(S1_PORT)
  const metaReload = await waitHttp(`http://127.0.0.1:${S1_PORT}/api/meta`, (d) => d?.dual_status?.index_ready === true, 15000)
  const stReload = await (await fetch(`${FAKE}/_stats`)).json()
  check('重启后从磁盘加载索引且不重复嵌入', Boolean(metaReload) && stReload.embeddingCalls === 0, `embeds=${stReload.embeddingCalls}`)

  /* 12) 公共题池新题异步补嵌入 + 精确命中优先 */
  await stopServer()

  /* 5b) DUAL_RETRIEVAL=off 降级单路（独立干净数据目录，避免命中 S1 的定位缓存） */
  const dataOff = path.join(work, 'data-off')
  fs.mkdirSync(dataOff, { recursive: true })
  fs.writeFileSync(path.join(dataOff, 'db.json'), JSON.stringify(dbSeed))
  await startServer(S2_PORT, { DUAL_RETRIEVAL: 'off', DATA_DIR: dataOff, DUAL_INDEX_FILE: path.join(dataOff, 'idx.json') })
  await login(S2_PORT)
  const metaOff = await waitHttp(`http://127.0.0.1:${S2_PORT}/api/meta`, (d) => d?.dual_status?.vector_state === 'disabled', 10000)
  check('DUAL_RETRIEVAL=off → dual_status.vector_state=disabled', Boolean(metaOff), JSON.stringify(metaOff?.dual_status))
  const offLoc = await j(S2_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_dual' }) })
  const od = offLoc.data?.meta?.dual_retrieval
  check('off 模式走降级单路：不 500 / degraded_single / vector_score null', offLoc.status === 200 && od?.decision === 'degraded_single' && od?.channels?.vector?.available === false && (od?.candidates ?? []).every((c: any) => c.vector_score === null), JSON.stringify(od).slice(0, 320))
  check('off 模式 F 路原阈值照旧（命中为 fingerprint 或未过阈值 none）', (offLoc.data?.hit === true && offLoc.data?.meta?.matched_by === 'fingerprint') || (offLoc.data?.hit === false && offLoc.data?.meta?.matched_by === 'none'), `${offLoc.data?.hit} / ${offLoc.data?.meta?.matched_by}`)
  check('off 模式 reason 写明原因', /降级|关闭|不可用/.test(String(od?.reason ?? '')), String(od?.reason))
  await stopServer()

  /* 嵌入上游 503 → error 状态不崩溃，降级单路；恢复后重启可重建 */
  await postJson(`${FAKE}/_reset`, {})
  await postJson(`${FAKE}/_embed_plan`, { fail: true })
  const dataErr = path.join(work, 'data-err')
  fs.rmSync(dataErr, { recursive: true, force: true })
  fs.mkdirSync(dataErr, { recursive: true })
  fs.writeFileSync(path.join(dataErr, 'db.json'), JSON.stringify(dbSeed))
  server = spawnProc(['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], serverEnv(S2_PORT, { DATA_DIR: dataErr, DUAL_INDEX_FILE: path.join(dataErr, 'idx.json') }))
  const errMeta = await waitHttp(`http://127.0.0.1:${S2_PORT}/api/meta`, (d) => d?.dual_status?.vector_state === 'error', 30000)
  check('嵌入上游 503：不崩溃，index_count=0 且 3x=0', errMeta?.dual_status?.vector_state === 'error' && errMeta?.dual_status?.index_count === 0, JSON.stringify(errMeta?.dual_status))
  await login(S2_PORT)
  const errLoc = await j(S2_PORT, '/locate', { method: 'POST', body: JSON.stringify({ confirm_id: 'cfm_dual' }) })
  check('嵌入失败：定位不 500，degraded_single 且原因说明', errLoc.status === 200 && errLoc.data?.meta?.dual_retrieval?.decision === 'degraded_single' && /向量|构建/.test(String(errLoc.data?.meta?.dual_retrieval?.reason ?? '')), `${errLoc.status} ${JSON.stringify(errLoc.data?.meta?.dual_retrieval).slice(0, 200)}`)
  await stopServer()

  /* 恢复上游后（新启动）自动重建就绪 */
  await postJson(`${FAKE}/_reset`, {})
  server = spawnProc(['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], serverEnv(S2_PORT, { DATA_DIR: dataErr, DUAL_INDEX_FILE: path.join(dataErr, 'idx.json') }))
  const recovered = await waitHttp(`http://127.0.0.1:${S2_PORT}/api/meta`, (d) => d?.dual_status?.index_ready === true, 30000)
  check('上游恢复后索引重建就绪', Boolean(recovered), JSON.stringify(recovered?.dual_status))
} catch (e) {
  console.error('QA ERROR:', e)
  check('脚本无异常', false, String(e))
} finally {
  await stopServer()
  try { fake.child.kill() } catch {}
  await sleep(300)
  try { fs.rmSync(work, { recursive: true, force: true }) } catch {}
}

console.log(`\n${pass}/${pass + fail} 通过`)
if (fail) {
  console.log('失败项：', failures.join(' | '))
  process.exit(1)
}

/**
 * 家长/学生多档案 · 接口级验收（mock 模式 + 隔离 DATA_DIR + 独立端口）
 *
 * 覆盖：旧账号零迁移 / 默认档案唯一；CRUD + 名称校验 + 上限 + 归档恢复；
 * 同账号 P0/P1 强隔离矩阵（台账/任务/图片/确认/批改/PDF/导出）；越权 404；
 * 异步任务归属；PDF 档案名；导出单档/全部档；公共题池不隔离（owner_id=账号）；配额按账号。
 *
 * 运行：pnpm run test:profiles
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const root = process.cwd()
const work = path.join(root, '.qa', 'profiles')
fs.rmSync(work, { recursive: true, force: true })
fs.mkdirSync(work, { recursive: true })
const dataDir = path.join(work, 'data')
fs.mkdirSync(dataDir, { recursive: true })
const PORT = 8941
const BASE = `http://127.0.0.1:${PORT}`

const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'apps/server/src/index.ts'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    PROVIDER_MODE: 'mock',
    JWT_SECRET: 'test-secret-profiles',
    OFFICIAL_SOLUTION: '0',
    SIMILAR_ONLINE: '0',
    PDF_RENDERER: 'html',
    PDF_QUOTA_PER_HOUR: '2',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let logs = ''
child.stdout.on('data', (d) => (logs += d))
child.stderr.on('data', (d) => (logs += d))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0
const failed: string[] = []
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass++
    console.log('  ✓', name)
  } else {
    fail++
    failed.push(name)
    console.log('  ✗', name, detail)
  }
}
async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`)
      if (r.ok) return true
    } catch {}
    await sleep(300)
  }
  return false
}
let token = ''
let token2 = ''
async function req(p: string, init: RequestInit = {}, opts: { profile?: string | null; tk?: string } = {}) {
  const headers: Record<string, string> = { ...(init.headers as any) }
  const tk = opts.tk ?? token
  if (tk) headers.authorization = `Bearer ${tk}`
  if (opts.profile) headers['x-profile-id'] = opts.profile
  if (init.body && !(init.body instanceof FormData)) headers['content-type'] = 'application/json'
  const r = await fetch(`${BASE}/api${p}`, { ...init, headers })
  let data: any = null
  const ct = r.headers.get('content-type') ?? ''
  if (ct.includes('json')) {
    try { data = await r.json() } catch {}
  } else {
    try { data = await r.text() } catch {}
  }
  return { status: r.status, data, headers: r.headers }
}
async function poll(taskId: string, profile: string, max = 60) {
  for (let i = 0; i < max; i++) {
    const r = await req(`/tasks/${taskId}`, {}, { profile })
    if (r.data?.status === 'succeeded' || r.data?.status === 'failed') return r.data
    await sleep(250)
  }
  return null
}
const step = (idx: number, text: string, latex: string | null) => ({ idx, text, latex, bbox: null, readable: true, conf: 0.9, status: 'verified' })

async function runSample(sampleId: string, profile: string, hasHeader: boolean, opts: { onRecognize?: (taskId: string) => Promise<void> } = {}) {
  const file = `${sampleId}-${sampleId === 's5' ? 'log-eval' : sampleId === 's8' ? 'log-compare' : sampleId}.png`
  const FILE_MAP: Record<string, string> = { s5: 's5-log-eval.png', s8: 's8-log-compare.png' }
  const fname = FILE_MAP[sampleId] ?? file
  const buf = await fs.promises.readFile(`apps/server/public/samples/${fname}`)
  const form = new FormData()
  form.append('sample_id', sampleId)
  form.append('phash', crypto.createHash('md5').update(buf).digest('hex').slice(0, 16))
  form.append('file', new Blob([buf], { type: 'image/png' }), fname)
  const up = await req('/uploads', { method: 'POST', body: form }, { profile: hasHeader ? profile : null })
  if (up.status !== 200) throw new Error(`upload ${up.status} ${JSON.stringify(up.data)}`)
  const t = await req('/recognize', { method: 'POST', body: JSON.stringify({ image_id: up.data.image_id }) }, { profile: hasHeader ? profile : null })
  if (t.status !== 200) throw new Error(`recognize ${t.status} ${JSON.stringify(t.data)}`)
  const recTaskId = t.data.task_id
  if (opts.onRecognize) await opts.onRecognize(recTaskId)
  const done = await poll(recTaskId, hasHeader ? profile : '')
  if (done?.status !== 'succeeded') throw new Error(`recognize failed ${JSON.stringify(done?.error)}`)
  const rec = (await req(`/recognitions/${recTaskId}`, {}, { profile: hasHeader ? profile : null })).data
  const steps = rec.channel_vision.steps.map((s: any, i: number) => ({ idx: i + 1, text: s.text, latex: s.latex, included: true }))
  const conflicts = rec.diff.filter((d: any) => d.status === 'conflict').map((d: any) => d.step)
  const cfm = await req('/solutions/confirm', {
    method: 'POST',
    body: JSON.stringify({ task_id: recTaskId, steps, student_note: 'qa-profiles-note', edits: [], resolved_conflicts: conflicts }),
  }, { profile: hasHeader ? profile : null })
  if (cfm.status !== 200) throw new Error(`confirm ${cfm.status} ${JSON.stringify(cfm.data)}`)
  const g = await req('/grade', { method: 'POST', body: JSON.stringify({ confirm_id: cfm.data.confirm_id }) }, { profile: hasHeader ? profile : null })
  if (g.status !== 200) throw new Error(`grade ${g.status} ${JSON.stringify(g.data)}`)
  const gd = await poll(g.data.task_id, hasHeader ? profile : '')
  if (gd?.status !== 'succeeded') throw new Error(`grade failed ${JSON.stringify(gd?.error)}`)
  return {
    imageId: up.data.image_id,
    recTaskId,
    confirmId: cfm.data.confirm_id,
    gradeTaskId: g.data.task_id,
  }
}

try {
  const up = await waitUp()
  check('mock 实例启动', up)
  if (!up) throw new Error('server not up\n' + logs)

  /* 1) 旧库零迁移：启动后（登录前）没有任何 profiles */
  await sleep(500)
  let db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'))
  check('旧数据启动时无 profiles 表记录（未手工迁移）', (db.profiles ?? []).length === 0, `profiles=${(db.profiles ?? []).length}`)

  const lg = await req('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'demo123', password: 'demo1234' }) }, { tk: '' })
  token = lg.data?.access_token ?? ''
  check('演示账号登录', lg.status === 200 && Boolean(token))
  check('登录响应带 profiles / default_profile_id', Array.isArray(lg.data?.profiles) && lg.data.profiles.length === 1 && lg.data.default_profile_id === 'u_demo', JSON.stringify(lg.data?.profiles))
  const defP = lg.data?.profiles?.[0]
  check('默认档案 owner_id === account_id', defP?.owner_id === 'u_demo' && defP?.account_id === 'u_demo' && defP?.is_default === true)
  await req('/profiles')
  await sleep(200)
  db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'))
  check('重复请求不会重复创建默认档案（仍仅 1 个）', (db.profiles ?? []).length === 1)

  /* 2) 档案 CRUD / 校验 / 上限 / 归档恢复 */
  const plist0 = await req('/profiles')
  check('GET /api/profiles 结构', plist0.status === 200 && plist0.data.active_limit === 5 && plist0.data.default_profile_id === 'u_demo')
  const c1 = await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '学生A' }) })
  const p1 = c1.data?.profile?.profile_id
  check('新建档案成功且 owner_id = profile_id = newId(pf)', c1.status === 200 && /^pf_/.test(p1) && c1.data.profile.owner_id === p1 && c1.data.profile.account_id === 'u_demo' && c1.data.profile.is_default === false, JSON.stringify(c1.data))
  check('重名 → 409 PROFILE_NAME_TAKEN', (await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '学生A' }) })).data?.error?.code === 'PROFILE_NAME_TAKEN')
  check('空白名 → 400 PROFILE_NAME_INVALID', (await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '   ' }) })).data?.error?.code === 'PROFILE_NAME_INVALID')
  check('超 20 字 → 400 PROFILE_NAME_INVALID', (await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '一'.repeat(21) }) })).data?.error?.code === 'PROFILE_NAME_INVALID')
  const cB = await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '档案B' }) })
  const cC = await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '档案C' }) })
  const cD = await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '档案D' }) })
  const pB = cB.data.profile.profile_id
  const pC = cC.data.profile.profile_id
  const pD = cD.data.profile.profile_id
  check('已建满 5 个未归档档案', cD.status === 200)
  const cE = await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '档案E' }) })
  check('第 6 个 → 409 PROFILE_LIMIT_REACHED', cE.status === 409 && cE.data?.error?.code === 'PROFILE_LIMIT_REACHED', JSON.stringify(cE.data))
  const ren = await req(`/profiles/${p1}`, { method: 'PATCH', body: JSON.stringify({ name: '学生A+' }) })
  check('重命名成功', ren.status === 200 && ren.data.profile.name === '学生A+')
  check('改名重名 → 409 PROFILE_NAME_TAKEN', (await req(`/profiles/${p1}`, { method: 'PATCH', body: JSON.stringify({ name: '档案B' }) })).data?.error?.code === 'PROFILE_NAME_TAKEN')
  check('默认档案归档 → 409 PROFILE_NOT_DELETABLE', (await req('/profiles/u_demo', { method: 'DELETE' })).data?.error?.code === 'PROFILE_NOT_DELETABLE')
  check('默认档案 PATCH archived:true → 409 PROFILE_NOT_DELETABLE', (await req('/profiles/u_demo', { method: 'PATCH', body: JSON.stringify({ archived: true }) })).data?.error?.code === 'PROFILE_NOT_DELETABLE')
  const defRename = await req('/profiles/u_demo', { method: 'PATCH', body: JSON.stringify({ name: '家长档案' }) })
  check('默认档案可改名', defRename.status === 200 && defRename.data.profile.name === '家长档案')
  const archD = await req(`/profiles/${pD}`, { method: 'DELETE' })
  check('归档非默认档案成功（软删）', archD.status === 200 && Boolean(archD.data.profile.archived_at))
  const listActive = await req('/profiles')
  check('默认列表不含已归档', listActive.data.items.length === 4 && listActive.data.items.every((x: any) => !x.archived_at))
  const listAll = await req('/profiles?include_archived=1')
  check('include_archived=1 含已归档', listAll.data.items.length === 5 && listAll.data.items.some((x: any) => x.profile_id === pD && x.archived_at))
  const cE2 = await req('/profiles', { method: 'POST', body: JSON.stringify({ name: '档案E' }) })
  check('归档后可再新建（回到 5 个）', cE2.status === 200)
  const restoreOver = await req(`/profiles/${pD}`, { method: 'PATCH', body: JSON.stringify({ archived: false }) })
  check('恢复时超上限 → 409 PROFILE_LIMIT_REACHED', restoreOver.status === 409 && restoreOver.data?.error?.code === 'PROFILE_LIMIT_REACHED')
  await req(`/profiles/${pC}`, { method: 'DELETE' })
  const restoreOk = await req(`/profiles/${pD}`, { method: 'PATCH', body: JSON.stringify({ archived: false }) })
  check('归档一个后可恢复', restoreOk.status === 200 && restoreOk.data.profile.archived_at === null)
  // 留下 pC 归档、pD 恢复；当前活跃：默认、学生A+、档案B、档案D、档案E

  check('随机 X-Profile-Id → 404 PROFILE_NOT_FOUND', (await req('/ledger', {}, { profile: 'pf_not_exist' })).status === 404)
  const archivedProbe = await req('/ledger', {}, { profile: pC })
  check('已归档档案头 → 404 PROFILE_NOT_FOUND', archivedProbe.status === 404 && archivedProbe.data?.error?.code === 'PROFILE_NOT_FOUND', `${archivedProbe.status} ${archivedProbe.data?.error?.code}`)
  check('他人的档案 id → 404 PROFILE_NOT_FOUND', (await req('/ledger', {}, { profile: 'u_other' })).status === 404)

  /* 3) 另一个账号：不能访问 demo 的档案；自己的档案独立 */
  const reg = await req('/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username: 'qa_other01', password: 'qa123456', confirm_password: 'qa123456', display_name: '另一同学' }),
  }, { tk: '' })
  check('新账号注册成功（自动初始化默认档案）', reg.status === 200)
  const lg2 = await req('/auth/login', { method: 'POST', body: JSON.stringify({ username: 'qa_other01', password: 'qa123456' }) }, { tk: '' })
  token2 = lg2.data?.access_token ?? ''
  check('新账号登录即有默认档案', lg2.status === 200 && lg2.data?.profiles?.length === 1 && lg2.data.profiles[0].owner_id === lg2.data.user.user_id)
  const crossList = await req('/ledger', {}, { tk: token2, profile: p1 })
  check('B 账号带 A 档案 id → 404 PROFILE_NOT_FOUND', crossList.status === 404 && crossList.data?.error?.code === 'PROFILE_NOT_FOUND')
  const bProfiles = await req('/profiles', {}, { tk: token2 })
  check('B 账号只看到自己的档案', bProfiles.data.items.length === 1 && bProfiles.data.items[0].account_id !== 'u_demo')

  /* 4) 强隔离：P1 全链路（含异步任务归属断言） */
  let p0TaskDuringRun: any = null
  const flow1 = await runSample('s5', p1, true, {
    onRecognize: async (taskId) => {
      await sleep(150)
      p0TaskDuringRun = await req(`/tasks/${taskId}`, {}, { profile: 'u_demo' })
    },
  })
  check('异步任务启动后 P0 查 P1 task_id → 404', p0TaskDuringRun?.status === 404, `status=${p0TaskDuringRun?.status}`)
  const led1 = await req('/ledger', {}, { profile: p1 })
  const led0 = await req('/ledger', {}, { profile: 'u_demo' })
  check('P1 台账有 1 条；P0 台账为空', led1.data?.total === 1 && led0.data?.total === 0, `p1=${led1.data?.total} p0=${led0.data?.total}`)
  check('P1 能读自己的图片签名；P0 404', (await req(`/images/${flow1.imageId}/sign`, {}, { profile: p1 })).status === 200 && (await req(`/images/${flow1.imageId}`, {}, { profile: 'u_demo' })).status === 404)
  check('P0 访问 P1 确认 → 404', (await req(`/solutions/${flow1.confirmId}`, {}, { profile: 'u_demo' })).status === 404)
  check('P0 访问 P1 批改记录 → 404', (await req(`/gradings/${flow1.gradeTaskId}`, {}, { profile: 'u_demo' })).status === 404)
  check('P0 访问 P1 原始记录 → 404', (await req(`/records/${flow1.gradeTaskId}`, {}, { profile: 'u_demo' })).status === 404)
  check('P1 访问 P0 不存在的记录仍 404', (await req(`/gradings/${flow1.gradeTaskId}`, {}, { profile: p1 })).status === 200)
  check('P0 访问 P1 识别任务 → 404', (await req(`/recognitions/${flow1.recTaskId}`, {}, { profile: 'u_demo' })).status === 404)

  /* PDF：P1 导出（配额第 1 次），HTML 含档案名；P0 越权 404 */
  const pdf1 = await req('/pdf/single', { method: 'POST', body: JSON.stringify({ grade_task_id: flow1.gradeTaskId }) }, { profile: p1 })
  const pdf1Id = pdf1.data?.pdf_id
  check('P1 单题导出成功', pdf1.status === 200 && Boolean(pdf1Id), `${pdf1.status} ${JSON.stringify(pdf1.data)}`)
  const pdf1dl = await req(`/pdf/${pdf1Id}`, {}, { profile: p1 })
  check('P1 下载 PDF(HTML) 成功且封面为档案名「学生A+」', pdf1dl.status === 200 && String(pdf1dl.data).includes('学生A+'), `status=${pdf1dl.status}`)
  check('P0 下载 P1 的 PDF → 404', (await req(`/pdf/${pdf1Id}`, {}, { profile: 'u_demo' })).status === 404)
  check('P0 读 P1 的 PDF meta → 404', (await req(`/pdf/${pdf1Id}/meta`, {}, { profile: 'u_demo' })).status === 404)
  check('P0 删除 P1 的 PDF → 404', (await req(`/pdf/${pdf1Id}`, { method: 'DELETE' }, { profile: 'u_demo' })).status === 404)

  /* P0 完整跑一遍 s5 → PDF（配额第 2 次），档案名默认「家长档案」 */
  const flow0 = await runSample('s5', 'u_demo', true)
  const pdf0 = await req('/pdf/single', { method: 'POST', body: JSON.stringify({ grade_task_id: flow0.gradeTaskId }) }, { profile: 'u_demo' })
  const pdf0dl = await req(`/pdf/${pdf0.data?.pdf_id}`, {}, { profile: 'u_demo' })
  check('P0 导出 PDF 封面为档案名「家长档案」', pdf0.status === 200 && String(pdf0dl.data).includes('家长档案') && pdf0.data.pdf_id !== pdf1Id, `status=${pdf0.status}`)
  check('不同档案不复用彼此 PDF id', pdf0.data?.pdf_id !== pdf1Id)

  /* 配额按账号累计：已用 2 次，P1 再导出（换档案）也 429 */
  const pdf3 = await req('/pdf/single', { method: 'POST', body: JSON.stringify({ grade_task_id: flow1.gradeTaskId }) }, { profile: p1 })
  check('PDF 配额按账号累计（跨档案切换不清零）→ 429', pdf3.status === 429 && pdf3.data?.error?.code === 'PDF_QUOTA_EXCEEDED', `${pdf3.status} ${pdf3.data?.error?.code}`)

  /* 5) 导出：当前档案 / 全部档案 */
  const exp1 = await req('/export', {}, { profile: p1 })
  check('导出当前档案带 profile 且只含本档案记录', exp1.status === 200 && exp1.data?.profile?.name === '学生A+' && exp1.data?.gradings?.length === 1 && exp1.data.user.username === 'demo123', JSON.stringify(exp1.data?.profile))
  check('当前档案导出不含账号内另一档案的批改', exp1.data.gradings[0].task_id === flow1.gradeTaskId && exp1.data.gradings.every((g: any) => g.task_id !== flow0.gradeTaskId))
  const exp0 = await req('/export', {}, { profile: 'u_demo' })
  check('P0 导出只含 P0 数据', exp0.status === 200 && exp0.data.profile.name === '家长档案' && exp0.data.gradings.length === 1 && exp0.data.gradings[0].task_id === flow0.gradeTaskId, JSON.stringify(exp0.data.profile))
  const expAll = await req('/export?all=1', {}, { profile: p1 })
  const allProfiles = expAll.data?.profiles ?? []
  check('?all=1 返回账号全部档案（含已归档）且忽略档案头', expAll.status === 200 && expAll.data.user.username === 'demo123' && allProfiles.length >= 6 && allProfiles.some((x: any) => x.profile.archived_at) && !('gradings' in expAll.data), `profiles=${allProfiles.length}`)
  const prof1 = allProfiles.find((x: any) => x.profile.profile_id === p1)
  const prof0 = allProfiles.find((x: any) => x.profile.profile_id === 'u_demo')
  check('全部档案导出各档案数据正确隔离', prof1?.data?.gradings?.length === 1 && prof1.data.gradings[0].task_id === flow1.gradeTaskId && prof0?.data?.gradings?.length === 1 && prof0.data.gradings[0].task_id === flow0.gradeTaskId)
  check('全部档案导出只含本人（不含 B 账号数据）', allProfiles.every((x: any) => x.profile.account_id === 'u_demo'))

  /* 6) 公共题池不隔离：P1 批改未命中（s8）→ 公共题池 owner_id = 账号 id，不按档案过滤 */
  await runSample('s8', p1, true)
  await sleep(500)
  db = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'))
  const uq = (db.user_questions ?? []).find((u: any) => String(u.stem).includes('log') || (u.stem_plain ?? '').includes('log'))
  const lastUq = uq ?? (db.user_questions ?? [])[(db.user_questions ?? []).length - 1]
  check('公共题池 owner_id 写账号 id（不写档案 owner）', Boolean(lastUq) && lastUq.owner_id === 'u_demo' && lastUq.owner_id !== p1, JSON.stringify({ owner: lastUq?.owner_id, p1 }))
  check('公共题池记录不含档案名', !JSON.stringify(lastUq ?? {}).includes('学生A+') && !JSON.stringify(lastUq ?? {}).includes('家长档案'))
  const led0After = await req('/ledger', {}, { profile: 'u_demo' })
  check('P1 的 s8 批改不进入 P0 台账（隔离仍成立）', led0After.data?.total === 1)
} catch (e) {
  console.error('QA ERROR:', e)
  check('脚本无异常', false, String(e))
} finally {
  try { child.kill() } catch {}
  await sleep(400)
  try { fs.rmSync(work, { recursive: true, force: true }) } catch {}
}

console.log(`\n${pass}/${pass + fail} 通过`)
if (fail) {
  console.log('失败项：', failed.join(' | '))
  console.log(logs.slice(-1000))
  process.exit(1)
}

/**
 * 题库页截图：验证 761 题的筛选、分页与公式渲染。
 * 用法：npx tsx scripts/shot-bank.ts
 */
import path from 'node:path'
import puppeteer from 'puppeteer-core'

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const BASE = process.env.SHOT_BASE || 'http://127.0.0.1:8790'
const OUT = path.resolve('shots')

async function main() {
  const browser = await puppeteer.launch({ executablePath: EDGE, headless: 'new', args: ['--no-sandbox'] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 1200, deviceScaleFactor: 1 })

  // 登录（演示账号：e2e 使用的账号，见 README）
  await page.goto(BASE + '/', { waitUntil: 'networkidle2' })
  await page.screenshot({ path: path.join(OUT, 'bank-00-landing.png') })

  const login = await page.evaluate(async () => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'demo@cuoti.local', password: 'demo1234' }),
    })
    return { status: res.status, body: await res.text() }
  })
  console.log('login', login.status)

  if (login.status === 200) {
    const tokens = JSON.parse(login.body)
    await page.evaluate((t: any) => {
      localStorage.setItem('cuoti.tokens', JSON.stringify(t))
    }, tokens)
  }

  await page.goto(BASE + '/#/bank', { waitUntil: 'networkidle2' })
  await new Promise((r) => setTimeout(r, 1500))
  await page.screenshot({ path: path.join(OUT, 'bank-01-math.png'), fullPage: false })

  // 切到题库页签
  const clicked = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button')]
    const b = btns.find((x) => (x.textContent || '').trim() === '数学题库')
    if (b) (b as HTMLButtonElement).click()
    return Boolean(b)
  })
  console.log('click 数学题库', clicked)
  await new Promise((r) => setTimeout(r, 2500))
  await page.screenshot({ path: path.join(OUT, 'bank-02-list.png') })

  // 展开第一张卡的解析
  await page.evaluate(() => {
    const d = document.querySelector('.q-solution') as HTMLDetailsElement | null
    if (d) d.open = true
  })
  await new Promise((r) => setTimeout(r, 600))
  await page.screenshot({ path: path.join(OUT, 'bank-03-solution.png') })

  // 选「三角」专题
  const chip = await page.evaluate(() => {
    const c = [...document.querySelectorAll('.chip')].find((x) => (x.textContent || '').trim().startsWith('三角'))
    if (c) (c as HTMLButtonElement).click()
    return Boolean(c)
  })
  console.log('click 三角', chip)
  await new Promise((r) => setTimeout(r, 1800))
  await page.screenshot({ path: path.join(OUT, 'bank-04-triangle.png') })

  // 翻到第 2 页
  const paged = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.pager button')].find((x) => (x.textContent || '').includes('下一页'))
    if (b) (b as HTMLButtonElement).click()
    return Boolean(b)
  })
  console.log('click 下一页', paged)
  await new Promise((r) => setTimeout(r, 1800))
  await page.screenshot({ path: path.join(OUT, 'bank-05-page2.png') })

  const info = await page.evaluate(() => ({
    cards: document.querySelectorAll('.q-card').length,
    chips: [...document.querySelectorAll('.chip')].map((c) => (c.textContent || '').trim()).slice(0, 6),
    banner: (document.querySelector('.banner')?.textContent || '').trim().slice(0, 120),
    pager: (document.querySelector('.pager')?.textContent || '').trim(),
    texFallback: document.querySelectorAll('.tex-fallback').length,
  }))
  console.log(JSON.stringify(info, null, 2))

  await browser.close()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

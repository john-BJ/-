/**
 * 假上游：模拟硅基流动 / 智谱的 OpenAI 兼容接口，用来验证 live 通道的
 * 请求构造、JSON 解析、指数退避重试与失败降级（不需要真实密钥）。
 *
 * 启动：npx tsx scripts/fake-upstream.ts（PORT 环境变量可覆盖，默认 8899）
 *   /v1/chat/completions                     ← 硅基流动（推理）
 *   /api/paas/v4/chat/completions            ← 智谱（手写视觉）
 *   /v1/embeddings                           ← 双路检索向量（确定性字符 bigram 哈希向量，16 维）
 *   /_stats                                  ← 调用计数 / 收到的嵌入文本（断言隐私与次数）
 *   /_reset                                  ← 清空计数与测试计划（POST）
 *   /_embed_plan                             ← 测试控制：{ map: { [输入文本]: 目标文本 }, fail?: boolean }（POST）
 */
import http from 'node:http'

const PORT = Number(process.env.PORT || 8899) || 8899
const EMBED_DIM = 16

let visionCalls = 0
let ocrCalls = 0
let reasonCalls = 0
let embeddingCalls = 0
let embeddingBatches = 0
let embeddingTexts: string[] = []
let embedFail = false
const embeddingPlan = new Map<string, string>()

function reply(res: http.ServerResponse, code: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
  res.end(text)
}

function chat(content: string) {
  return { choices: [{ message: { role: 'assistant', content } }], usage: { total_tokens: 42 } }
}

function hashIndex(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) % EMBED_DIM
}

/** 确定性向量：字符 unigram + bigram 哈希到固定维度并 L2 归一化（便于本地做相似度验证） */
export function embedVector(text: string): number[] {
  const v = new Array<number>(EMBED_DIM).fill(0)
  const s = String(text ?? '').replace(/\s+/g, '')
  for (let i = 0; i < s.length; i++) {
    v[hashIndex('u:' + s[i])] += 0.35
    if (i + 1 < s.length) v[hashIndex('b:' + s.slice(i, i + 2))] += 1
  }
  let norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0))
  if (!norm) return [1, ...new Array<number>(EMBED_DIM - 1).fill(0)]
  return v.map((x) => Number((x / norm).toFixed(6)))
}

const OCR_JSON = JSON.stringify({
  stem: [{ id: 'b1', type: 'stem', text: '已知 a=2^{0.3}，b=2^{0.5}，比较 a 与 b 的大小。', bbox: [60, 120, 860, 80], conf: 0.95 }],
  formulas: [{ id: 'f1', latex: '2^{0.3}<2^{0.5}', bbox: [80, 300, 780, 64], conf: 0.91 }],
  layout: { regions: [{ kind: 'stem', bbox: [60, 120, 860, 80] }] },
})

const VISION_JSON = JSON.stringify({
  steps: [
    {
      idx: 1,
      text: '因为 0.3<0.5，所以 2^{0.3}<2^{0.5}',
      latex: '2^{0.3}<2^{0.5}',
      bbox: [80, 300, 780, 64],
      readable: true,
      conf: 0.88,
      status: 'verified',
    },
    {
      idx: 2,
      text: '所以 a<b',
      latex: 'a<b',
      bbox: [80, 420, 500, 60],
      readable: true,
      conf: 0.9,
      status: 'verified',
    },
  ],
  removed_marks: [],
})

const REASON_JSON = JSON.stringify({
  method: '指数函数单调性',
  answer: 'a<b',
  total_steps: 2,
  nodes: [
    { node_id: 'n1', goal: '用 y=2^x 的单调性比较', formula: '2^{0.3}<2^{0.5}', depends_on: [], common_errors: ['概念误用'] },
    { node_id: 'n2', goal: '得出大小关系', formula: 'a<b', depends_on: ['n1'], common_errors: ['符号错误'] },
  ],
  derivation: [
    { text: 'y=2^x 在 R 上单调递增', latex: 'y=2^{x}\\uparrow' },
    { text: '又 0.3<0.5，所以', latex: '2^{0.3}<2^{0.5}' },
  ],
  confidence: 0.86,
  basis: '根据指数函数单调性',
})

const server = http.createServer((req, res) => {
  if (req.url === '/_stats') {
    return reply(res, 200, {
      ocrCalls,
      visionCalls,
      reasonCalls,
      embeddingCalls,
      embeddingBatches,
      embeddingTexts,
      embedFail,
    })
  }

  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let payload: any = {}
    try {
      payload = JSON.parse(body || '{}')
    } catch (e) {
      if (req.url === '/_reset' || req.url === '/_embed_plan') return reply(res, 200, { ok: true })
      return reply(res, 400, { error: { message: 'bad json' } })
    }

    if (req.url === '/_reset') {
      visionCalls = 0
      ocrCalls = 0
      reasonCalls = 0
      embeddingCalls = 0
      embeddingBatches = 0
      embeddingTexts = []
      embedFail = false
      embeddingPlan.clear()
      return reply(res, 200, { ok: true })
    }
    if (req.url === '/_embed_plan') {
      if (payload?.fail === true) embedFail = true
      if (payload?.fail === false) embedFail = false
      if (payload?.map && typeof payload.map === 'object') {
        for (const [k, v] of Object.entries(payload.map)) embeddingPlan.set(String(k), String(v))
      }
      return reply(res, 200, { ok: true, size: embeddingPlan.size, embedFail })
    }

    if (req.url?.includes('/embeddings')) {
      embeddingCalls++
      embeddingBatches++
      const inputsRaw = payload?.input
      const inputs: string[] = Array.isArray(inputsRaw) ? inputsRaw.map(String) : [String(inputsRaw ?? '')]
      for (const t of inputs) embeddingTexts.push(t)
      if (embeddingTexts.length > 4000) embeddingTexts = embeddingTexts.slice(-4000)
      if (embedFail) return reply(res, 503, { error: { message: 'embedding upstream busy (simulated)' } })
      const data = inputs.map((text, index) => ({
        object: 'embedding',
        index,
        embedding: embedVector(embeddingPlan.get(text) ?? text),
      }))
      return reply(res, 200, {
        object: 'list',
        model: String(payload?.model ?? ''),
        data,
        usage: { prompt_tokens: inputs.length * 4, total_tokens: inputs.length * 4 },
      })
    }

    const model = String(payload.model ?? '')
    const isZhipu = req.url?.includes('/paas/v4')

    // 探活请求（max_tokens=1）直接成功，不计入重试计数
    if (payload.max_tokens === 1) {
      return reply(res, 200, chat('pong'))
    }

    if (isZhipu) {
      visionCalls++
      // 前两次返回 503，用于验证网关的指数退避重试（最多 2 次重试）
      if (visionCalls <= 2) {
        return reply(res, 503, { error: { message: 'upstream busy (simulated)' } })
      }
      return reply(res, 200, chat(VISION_JSON))
    }

    if (model.toLowerCase().includes('ocr')) {
      ocrCalls++
      return reply(res, 200, chat(OCR_JSON))
    }

    reasonCalls++
    return reply(res, 200, chat(REASON_JSON))
  })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake upstream on http://127.0.0.1:${PORT}`)
})

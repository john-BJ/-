import { call, type CallTrace } from '../../gateway'
import { ERROR_LABELS, SOLUTION_STAGES, type ErrorLabel, type SolutionNode, type StandardSolution } from '../../types'
import { normalizeStage, normalizeSummary } from '../steps/normalize'

/**
 * 官方解答抽取（需求①：抓到页面后由 AI 判定「是不是同一道题」并抽出官方答案）。
 *
 * 三条硬口径：
 *  1. 题面主体（条件 + 所求）不一致 → same_question=false，宁可判错也不张冠李戴；
 *  2. 页面没给出答案/解析 → answer 为空、same_question=false（不算命中）；
 *  3. 输出必须是结构化 JSON；模型不可用时上层显式记 failed，不伪造解答。
 */
export interface ExtractOutcome {
  same_question: boolean
  answer: string
  method: string
  nodes: SolutionNode[]
  /** 官方页解析出的总步数：取 steps 长度（缺省时由节点数补齐） */
  total_steps?: number
  derivation: { text: string; latex: string | null }[]
  /** 页面给出的解析文字（不是步骤列表；选择题/填空题直接答案用） */
  analysis: string
  confidence: number
  reason: string
}

const PROMPT =
  '你是题库页面的官方解答抽取器。输入是一道题的题面（来自学生拍照的 AI 识别结果）和一个题库网页正文。' +
  '先判断网页正文讲的是不是**同一道题**：只有题干的已知条件与所求完全对应才算同一道题；' +
  '仅仅题型相同、数字被换掉、或只是同一知识点的讲解，一律 same_question=false。' +
  '若确为同一道题且正文给出了官方答案或解析，则抽出答案与解题步骤；' +
  '正文没有答案/解析时 same_question=false 且 answer 留空，禁止自己补全或编造。' +
  '输出 JSON：{"same_question":true,"confidence":0.9,"answer":"LaTeX 答案","method":"方法名",' +
  '"analysis":"页面给出的简明解析文字（不是步骤列表，没有就给空串）",' +
  '"steps":[{"goal":"这一步做什么","formula":"LaTeX","stage":"审题|转化|求解|检验（可空）","summary":"一句白话概括（≤30字）","common_errors":["概念误用"]}],' +
  '"derivation":[{"text":"","latex":""}],"reason":"判断依据，引用正文中的一句话"}。' +
  'steps 3-7 个；stage 只能取：' +
  SOLUTION_STAGES.join('、') +
  '；summary 不超过 30 字；common_errors 只能取：' +
  ERROR_LABELS.join('、')

/** 把模型输出收敛成 StandardSolution；结构不全就返回 null，让上层记为未命中 */
export function toStandardSolution(raw: any): { solution: StandardSolution; derivation: { text: string; latex: string | null }[] } | null {
  const answer = typeof raw?.answer === 'string' ? raw.answer.trim().slice(0, 500) : ''
  if (!answer) return null
  const rows = Array.isArray(raw?.steps) ? raw.steps : []
  const nodes: SolutionNode[] = rows
    .slice(0, 7)
    .map((n: any, i: number) => {
      const out: SolutionNode = {
        node_id: `official-${i + 1}`,
        goal: String(n?.goal ?? '').slice(0, 200),
        formula: String(n?.formula ?? '').slice(0, 500),
        depends_on: i === 0 ? [] : [`official-${i}`],
        common_errors: (Array.isArray(n?.common_errors) ? n.common_errors : [])
          .filter((x: string) => (ERROR_LABELS as string[]).includes(x))
          .slice(0, 2) as ErrorLabel[],
        stage: normalizeStage(n?.stage),
        summary: normalizeSummary(n?.summary),
      }
      if (!out.summary) delete out.summary
      return out
    })
    .filter((n: SolutionNode) => n.formula || n.goal)
  // 官方页面常常只给答案不给步骤：给一个单节点，判分时按「结论是否一致」处理
  if (!nodes.length) {
    nodes.push({
      node_id: 'official-1',
      goal: '按官方解答得出结论',
      formula: answer,
      depends_on: [],
      common_errors: ['概念误用'],
      stage: '',
    })
  }
  nodes.forEach((n) => {
    if (!n.common_errors.length) n.common_errors = ['跳步']
  })
  // 官方页解析出的总步数取 steps 长度（清洗后节点数）
  const total_steps = nodes.length
  const derivation = (Array.isArray(raw?.derivation) ? raw.derivation : [])
    .map((d: any) => ({ text: String(d?.text ?? '').slice(0, 2000), latex: typeof d?.latex === 'string' && d.latex.trim() ? d.latex : null }))
    .filter((d: { text: string; latex: string | null }) => d.text || d.latex)
  return {
    solution: { method: String(raw?.method ?? '官方解答').slice(0, 80) || '官方解答', nodes, answer, total_steps },
    derivation,
  }
}

export async function extractOfficialSolution(input: {
  stem: string
  url: string
  pageText: string
  trace: CallTrace[]
}): Promise<ExtractOutcome> {
  const payload = JSON.stringify({ stem: input.stem.slice(0, 1200), url: input.url, page: input.pageText })
  const raw = await call<any>('official', { prompt: PROMPT, payload }, input.trace)
  const built = toStandardSolution(raw)
  const same = Boolean(raw?.same_question) && Boolean(built)
  return {
    same_question: same,
    answer: built?.solution.answer ?? '',
    method: built?.solution.method ?? '',
    nodes: built?.solution.nodes ?? [],
    total_steps: built?.solution.total_steps ?? built?.solution.nodes.length ?? 0,
    derivation: built?.derivation ?? [],
    analysis: typeof raw?.analysis === 'string' ? raw.analysis.trim().slice(0, 2000) : '',
    confidence: Math.max(0, Math.min(1, Number(raw?.confidence) || (same ? 0.7 : 0.2))),
    reason: String(raw?.reason ?? '').slice(0, 300),
  }
}

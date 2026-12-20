/**
 * 费曼追问文本质量闸门（纯函数，无 store 依赖，便于单测）：
 *  - 去重键：忽略空白与标点；
 *  - 相关性：与本题上下文（题干/步骤目标/公式/学生写法/错因等）共享 ≥2 个字符二元片段；
 *  - 合规性：非空、2–80 字、不含考官句式（请解释/请说明/请指出/请回答）。
 */

export function probeKey(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, '')
    .replace(/[，。？！、；：,.?!;:'"“”‘’（）()【】\[\]《》<>—\-…]/g, '')
    .toLowerCase()
}

/** 字符二元组集合（仅保留中英文与数字） */
export function bigrams(text: string): Set<string> {
  const clean = String(text ?? '')
    .toLowerCase()
    .replace(/[^0-9a-z\u4e00-\u9fa5]/g, '')
  const out = new Set<string>()
  for (let i = 0; i + 1 < clean.length; i++) out.add(clean.slice(i, i + 2))
  return out
}

/** 追问文本是否与本题上下文相关（防跑题/泛化）：共享 ≥2 个二元片段 */
export function isRelevantProbe(probeText: string, anchorText: string): boolean {
  const p = bigrams(probeText)
  if (!p.size) return false
  const a = bigrams(anchorText)
  let shared = 0
  for (const g of p) if (a.has(g)) shared++
  return shared >= 2
}

export const FORBIDDEN_PROBE_PHRASES = ['请解释', '请说明', '请指出', '请回答']

/** AI 追问文本质量闸门：非空、2–80 字、无考官句式、且与本题上下文相关 */
export function isValidProbeText(probeText: unknown, anchorText: string): boolean {
  const text = String(probeText ?? '').trim()
  if (!text) return false
  const len = [...text].length
  if (len < 2 || len > 80) return false
  if (FORBIDDEN_PROBE_PHRASES.some((w) => text.includes(w))) return false
  return isRelevantProbe(text, anchorText)
}

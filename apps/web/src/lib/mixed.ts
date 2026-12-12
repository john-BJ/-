/**
 * 题库文本混排切分：把「中文 / 中文标点 / \text{…}」与数学片段分开。
 *
 * 被 components/Tex.tsx 的 MathText 使用，也被 scripts/check-formulas.ts 复用，
 * 保证「页面上怎么切」和「离线校验怎么切」是同一份逻辑。
 */
export type MixedPart = { kind: 'text' | 'math'; value: string }

export function splitMixed(s: string): MixedPart[] {
  const out: MixedPart[] = []
  const CN = /^[\u4e00-\u9fa5，。；：、（）！？“”‘’]+/
  let buf = ''
  let depth = 0
  let i = 0
  const flush = () => {
    if (buf) out.push({ kind: 'math', value: buf })
    buf = ''
  }
  while (i < s.length) {
    const rest = s.slice(i)
    const text = /^\\text\{[^{}]*\}/.exec(rest)
    if (text) {
      buf += text[0]
      i += text[0].length
      continue
    }
    if (rest.startsWith('\\left')) {
      depth += 1
      buf += '\\left'
      i += 5
      continue
    }
    if (rest.startsWith('\\right')) {
      depth = Math.max(0, depth - 1)
      buf += '\\right'
      i += 6
      continue
    }
    const ch = s[i]
    if (ch === '{') {
      depth += 1
      buf += ch
      i += 1
      continue
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1)
      buf += ch
      i += 1
      continue
    }
    const cn = CN.exec(rest)
    if (cn) {
      if (depth > 0) {
        buf += '\\text{' + cn[0] + '}'
      } else {
        flush()
        out.push({ kind: 'text', value: cn[0] })
      }
      i += cn[0].length
      continue
    }
    // 连续下划线是填空横线，不是 LaTeX 下标，单独按文本显示
    const blank = /^_{3,}/.exec(rest)
    if (blank) {
      flush()
      out.push({ kind: 'text', value: blank[0] })
      i += blank[0].length
      continue
    }
    buf += ch
    i += 1
  }
  flush()
  return out.filter((p) => p.value !== '')
}

/** $...$ 行内公式切分（RichText 用） */
export function splitDollar(text: string): string[] {
  return text.split(/(\$[^$]+\$)/g)
}

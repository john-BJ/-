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

/* --------------------------- LaTeX 可读化降级（兜底） --------------------------- */

/**
 * KaTeX 解析失败时的可读化文本：
 * 把常见命令还原成符号/上下标（\ge→≥、m^{2}→m²、\frac{a}{b}→(a)/(b)），
 * 避免把 LaTeX 源码反斜杠原样裸露给用户。仅用于展示兜底，不参与判分。
 */
const LATEX_SYMBOLS: Record<string, string> = {
  cdot: '·', times: '×', div: '÷', pm: '±', mp: '∓',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', propto: '∝',
  in: '∈', notin: '∉', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅',
  infty: '∞', to: '→', rightarrow: '→', Rightarrow: '⇒', leftarrow: '←', Leftarrow: '⇐',
  leftrightarrow: '↔', Leftrightarrow: '⇔', implies: '⇒', iff: '⇔',
  forall: '∀', exists: '∃', angle: '∠', triangle: '△', perp: '⊥', parallel: '∥', because: '∵', therefore: '∴', degree: '°',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ',
  iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ',
  phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  cdots: '…', ldots: '…', dots: '…', vdots: '⋮', ddots: '⋱',
  langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  sum: 'Σ', prod: 'Π', int: '∫', oint: '∮',
  quad: ' ', qquad: ' ',
}

const SUP_MAP: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '−': '⁻', '=': '⁼', '(': '⁽', ')': '⁾',
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', i: 'ⁱ', k: 'ᵏ', m: 'ᵐ', n: 'ⁿ', t: 'ᵗ', x: 'ˣ',
}

const SUB_MAP: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎',
  a: 'ₐ', e: 'ₑ', i: 'ᵢ', o: 'ₒ', x: 'ₓ', m: 'ₘ', n: 'ₙ', k: 'ₖ',
}

function readBraceGroup(s: string, start: number): { content: string; end: number } | null {
  if (s[start] !== '{') return null
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return { content: s.slice(start + 1, i), end: i + 1 }
    }
  }
  return null
}

/** 读取一个参数：{...} 或单个字符；未闭合的 { 返回 null（交给调用方降级） */
function readArg(s: string, pos: number): { content: string; end: number } | null {
  let i = pos
  while (i < s.length && /\s/.test(s[i])) i++
  if (s[i] === '{') return readBraceGroup(s, i)
  if (i < s.length) return { content: s[i], end: i + 1 }
  return null
}

function mapScript(raw: string, map: Record<string, string>): string {
  const chars = [...raw]
  if (!chars.length) return ''
  if (!chars.every((c) => Object.prototype.hasOwnProperty.call(map, c))) return ''
  return chars.map((c) => map[c]).join('')
}

export function humanizeLatex(input: string): string {
  const s = String(input ?? '')
  if (!s.trim()) return ''
  let out = ''
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === '\\') {
      const next = s[i + 1]
      if (next === undefined) {
        i += 1
        continue
      }
      if (!/[a-zA-Z]/.test(next)) {
        // 单字符命令（\, \; \{ \% \\ 等）
        i += 2
        if (next === '\\') out += '；'
        else if (next === ',' || next === ';' || next === ':' || next === '!' || next === ' ') out += ' '
        else if ('{}%_&#$'.includes(next)) out += next
        else if (next !== '(' && next !== ')' && next !== '[' && next !== ']') out += next
        continue
      }
      let j = i + 1
      while (j < s.length && /[a-zA-Z]/.test(s[j])) j++
      const cmd = s.slice(i + 1, j)
      i = j
      if (
        cmd === 'left' || cmd === 'right' || cmd === 'big' || cmd === 'Big' || cmd === 'bigg' || cmd === 'Bigg' ||
        cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'limits' || cmd === 'nolimits'
      ) {
        if (s[i] === '.') i += 1
        continue
      }
      if (cmd === 'quad' || cmd === 'qquad') {
        out += ' '
        continue
      }
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac') {
        const a = readArg(s, i)
        const b = a ? readArg(s, a.end) : null
        if (a && b) {
          out += `(${humanizeLatex(a.content)})/(${humanizeLatex(b.content)})`
          i = b.end
        } else {
          out += '/'
        }
        continue
      }
      if (cmd === 'sqrt') {
        let k = i
        let index = ''
        if (s[k] === '[') {
          const close = s.indexOf(']', k)
          if (close > k) {
            index = humanizeLatex(s.slice(k + 1, close))
            k = close + 1
          }
        }
        const a = readArg(s, k)
        if (a) {
          out += `${index}√(${humanizeLatex(a.content)})`
          i = a.end
        } else {
          out += '√'
        }
        continue
      }
      if (
        cmd === 'text' || cmd === 'textrm' || cmd === 'textbf' || cmd === 'mathrm' || cmd === 'mathbf' || cmd === 'mathit' ||
        cmd === 'mathsf' || cmd === 'mathbb' || cmd === 'mathcal' || cmd === 'operatorname' || cmd === 'mbox' ||
        cmd === 'overline' || cmd === 'underline' || cmd === 'vec' || cmd === 'hat' || cmd === 'bar' || cmd === 'tilde' ||
        cmd === 'widehat' || cmd === 'overrightarrow'
      ) {
        const a = readArg(s, i)
        if (a) {
          out += humanizeLatex(a.content)
          i = a.end
        }
        continue
      }
      if (cmd === 'begin' || cmd === 'end') {
        const a = readArg(s, i)
        if (a) i = a.end
        continue
      }
      if (Object.prototype.hasOwnProperty.call(LATEX_SYMBOLS, cmd)) {
        out += LATEX_SYMBOLS[cmd]
        continue
      }
      // 未知命令：去掉反斜杠保留名称，有参数时展开参数
      const a = readArg(s, i)
      if (a && s[i] === '{') {
        out += humanizeLatex(a.content)
        i = a.end
      } else {
        out += cmd
        if (a) i = a.end
      }
      continue
    }
    if (ch === '^' || ch === '_') {
      const a = readArg(s, i + 1)
      if (a) {
        const mapped = mapScript(a.content, ch === '^' ? SUP_MAP : SUB_MAP)
        out += mapped || `${ch === '^' ? '^' : '_'}(${humanizeLatex(a.content)})`
        i = a.end
        continue
      }
      out += ch
      i += 1
      continue
    }
    if (ch === '{' || ch === '}') {
      i += 1
      continue
    }
    if (ch === '&' || ch === '~') {
      out += ' '
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
    .replace(/\s+/g, ' ')
    .replace(/\s*；\s*/g, '；')
    .trim()
}

/**
 * 公式定界符清洗（V0.9.4）：显式使用 `$...$` / `$$...$$` / `\(...\)` / `\[...\]` 包裹的公式
 * 在进 KaTeX 前剥掉定界符、保留本体；`\$` 转义美元符不动。兼容已入库的旧记录。
 */
export function stripMathDelims(input: string | null | undefined): string {
  let s = String(input ?? '').trim()
  if (!s) return ''
  for (let i = 0; i < 3; i++) {
    const prev = s
    if (s.length >= 4 && s.startsWith('$$') && s.endsWith('$$')) s = s.slice(2, -2).trim()
    else if (s.length >= 2 && s.startsWith('\\(') && s.endsWith('\\)')) s = s.slice(2, -2).trim()
    else if (s.length >= 2 && s.startsWith('\\[') && s.endsWith('\\]')) s = s.slice(2, -2).trim()
    else if (s.length >= 2 && s.startsWith('$') && s.endsWith('$') && s.indexOf('$', 1) === s.length - 1) {
      s = s.slice(1, -1).trim()
    }
    if (s === prev) break
  }
  if (s.includes('$')) {
    s = s
      .replace(/(?<!\\)\$\$([^$]+?)(?<!\\)\$\$/g, '$1')
      .replace(/(?<!\\)\$([^$\n]+?)(?<!\\)\$/g, '$1')
      .trim()
  }
  if (s.includes('\\(') || s.includes('\\[')) {
    s = s
      .replace(/\\\(([\s\S]+?)\\\)/g, '$1')
      .replace(/\\\[([\s\S]+?)\\\]/g, '$1')
      .trim()
  }
  return s
}

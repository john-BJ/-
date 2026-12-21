import { useMemo } from 'react'
import katex from 'katex'
import { humanizeLatex, splitMixed, stripMathDelims } from '../lib/mixed'

interface TexProps {
  latex: string | null | undefined
  display?: boolean
  className?: string
}

/**
 * KaTeX 渲染兜底：坏公式降级为源码 + 标记，绝不抛到 React 树导致整页白屏。
 */
export function Tex({ latex, display = false, className }: TexProps) {
  // 兼容模型/旧记录里带 `$...$` 的写法：先剥定界符再交给 KaTeX
  const cleaned = useMemo(() => stripMathDelims(latex ?? ''), [latex])
  const result = useMemo(() => {
    if (!cleaned.trim()) return { ok: false, empty: true, html: '' }
    try {
      const html = katex.renderToString(cleaned, {
        displayMode: display,
        throwOnError: true,
        strict: 'ignore' as unknown as boolean,
        trust: false,
        output: 'html',
      })
      return { ok: true, empty: false, html }
    } catch {
      return { ok: false, empty: false, html: '' }
    }
  }, [cleaned, display])

  if (result.empty) return null

  if (!result.ok) {
    const readable = humanizeLatex(cleaned)
    return (
      <span className="tex-fallback" title="LaTeX 无法解析，已降级为可读文本">
        <span className="fallback-readable">{readable || cleaned}</span>
        <span className="tag" style={{ color: 'var(--err)' }}>
          公式格式有误
        </span>
      </span>
    )
  }

  const Tag = display ? 'div' : 'span'
  return (
    <Tag
      className={className}
      dangerouslySetInnerHTML={{ __html: result.html }}
      style={display ? { overflowX: 'auto' } : undefined}
    />
  )
}

/** 预检：片段能否被 KaTeX 完整渲染（不抛异常，不产生 HTML） */
function canRenderTex(latex: string): boolean {
  try {
    katex.renderToString(latex, {
      throwOnError: true,
      strict: 'ignore' as unknown as boolean,
      trust: false,
      output: 'html',
    })
    return true
  } catch {
    return false
  }
}

/** 含中文或全角符号：此类片段解析失败时按纯文本显示，不当作公式报错 */
const CJK_OR_FULLWIDTH_RE = /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/

/** 支持 $...$ 行内公式的富文本 */
export function RichText({ text }: { text: string }) {
  const parts = useMemo(() => text.split(/(\$[^$]+\$)/g), [text])
  return (
    <>
      {parts.map((p, i) => {
        if (p.length > 2 && p.startsWith('$') && p.endsWith('$')) {
          return <Tex key={i} latex={p.slice(1, -1)} />
        }
        return <span key={i}>{p}</span>
      })}
    </>
  )
}

/**
 * 内容不确定是公式还是普通文字时的安全渲染：
 * 只有出现 LaTeX 特征字符时才交给 KaTeX，纯中文不会被误判成坏公式。
 */
export function MathMaybe({ text, placeholder = '（未读出）' }: { text: string | null; placeholder?: string }) {
  if (!text) return <span className="hint">{placeholder}</span>
  const looksMath = /[\\^_{}]/.test(text)
  return looksMath ? <Tex latex={text} /> : <span>{text}</span>
}

/**
 * 题库节点的「这一步写了什么」：可能是纯 LaTeX（2^{0.3}<2^{0.5}），
 * 也可能是中文说明 + 行内公式（$y=x$ 上有两支），还可能是中文与 LaTeX 混排
 * （减区间 (-\infty,\log_{2}3]）。含 $ 走行内富文本；否则把中文段与数学段
 * 切开分别渲染，避免把中文整段丢给 KaTeX 变成「公式未正常渲染」。
 */
export function MathText({ text }: { text: string | null | undefined }) {
  const parts = useMemo(() => splitMixed(String(text ?? '')), [text])
  if (!text || !text.trim()) return null
  if (text.includes('$')) return <RichText text={text} />
  return (
    <>
      {parts.map((p, i) => {
        if (p.kind === 'text') return <span key={i}>{p.value}</span>
        const looksMath = /[\\^_{}]/.test(p.value) && !/^[\s_]+$/.test(p.value)
        if (!looksMath) return <span key={i}>{p.value}</span>
        // 预检失败且含中文/全角符号：整段按纯文本展示，避免把叙述误当坏公式挂红标
        if (CJK_OR_FULLWIDTH_RE.test(p.value) && !canRenderTex(p.value)) {
          return <span key={i}>{p.value}</span>
        }
        return <Tex key={i} latex={p.value} />
      })}
    </>
  )
}


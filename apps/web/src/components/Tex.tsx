import { useMemo } from 'react'
import katex from 'katex'
import { splitMixed } from '../lib/mixed'

interface TexProps {
  latex: string | null | undefined
  display?: boolean
  className?: string
}

/**
 * KaTeX 渲染兜底：坏公式降级为源码 + 标记，绝不抛到 React 树导致整页白屏。
 */
export function Tex({ latex, display = false, className }: TexProps) {
  const result = useMemo(() => {
    if (!latex || !latex.trim()) return { ok: false, empty: true, html: '' }
    try {
      const html = katex.renderToString(latex, {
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
  }, [latex, display])

  if (result.empty) return null

  if (!result.ok) {
    return (
      <span className="tex-fallback" title="LaTeX 无法解析，已降级显示源码">
        <code>{latex}</code>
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
      {parts.map((p, i) =>
        p.kind === 'text' ? (
          <span key={i}>{p.value}</span>
        ) : /[\\^_{}]/.test(p.value) && !/^[\s_]+$/.test(p.value) ? (
          <Tex key={i} latex={p.value} />
        ) : (
          <span key={i}>{p.value}</span>
        ),
      )}
    </>
  )
}


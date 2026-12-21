/**
 * 公式定界符清洗（V0.9.4）。
 *
 * 模型常把整条公式写成 `$c<a<b$`、`$$x=1$$`、`\(x\)` 或 `\[x\]`，
 * 若原样交给 KaTeX / 入库，会触发「公式格式有误」降级。
 * 这里只剥掉外层或成对的定界符，保留公式本体；`\$` 这类转义美元符不动。
 */
export function stripMathDelims(input: string | null | undefined): string {
  let s = String(input ?? '').trim()
  if (!s) return ''
  // 外层成对定界符（可能嵌套一层，如 $$...$$ 再被 $...$ 包裹）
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
  // 文本中成段出现的行内/行间公式定界符：去掉定界符、保留内容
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

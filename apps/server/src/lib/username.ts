/**
 * 本站账户名规则（注册/登录唯一标识，不再使用邮箱）：
 * 6–15 位，仅允许中文、字母、数字、下划线；查重忽略大小写与首尾空白。
 */
export const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{6,15}$/

/** 返回不合规原因（中文可读）；合规返回 null */
export function usernameFormatError(username: unknown): string | null {
  const u = String(username ?? '').trim()
  if (!u) return '请输入账户名'
  const len = [...u].length
  if (len < 6) return '账户名至少 6 位'
  if (len > 15) return '账户名最多 15 位'
  if (!USERNAME_RE.test(u)) return '仅可包含中文、字母、数字或下划线'
  return null
}

/** 账户名比较键：去首尾空白 + 忽略大小写 */
export function usernameKey(username: unknown): string {
  return String(username ?? '').trim().toLowerCase()
}

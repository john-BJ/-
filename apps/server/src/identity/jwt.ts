import jwt from 'jsonwebtoken'
import { env } from '../env'
import type { IdentityProvider } from '../identity'
import { repo } from '../store/db'

/**
 * 独立站实现：Bearer access token → 用户。
 *
 * 这里刻意不复用 auth.ts 的 decode()，避免 identity ↔ auth 的循环依赖；
 * 校验口径与 decode('access') 保持一致：typ、sub、token_version 三项。
 */
export const jwtIdentityProvider: IdentityProvider = {
  name: 'jwt',
  resolve(req) {
    const header = req.headers.authorization
    if (!header?.startsWith('Bearer ')) return null
    try {
      const p = jwt.verify(header.slice(7), env.jwtSecret) as jwt.JwtPayload
      if (p.typ !== 'access' || typeof p.sub !== 'string') return null
      // 退出登录或强制下线后 token_version 递增，旧令牌立即失效
      if (Number(p.tv ?? 0) !== repo.tokenVersion(p.sub)) return null
      const user = repo.findUserById(p.sub)
      if (!user) return null
      return { user_id: user.user_id, username: user.username, display_name: user.display_name }
    } catch {
      return null
    }
  },
}

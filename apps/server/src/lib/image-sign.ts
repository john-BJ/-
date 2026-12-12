import crypto from 'node:crypto'
import { env } from '../env'

/** 图片短时签名有效期（秒）：仅用于 <img> 拉取原图，不能用 access token 代替 */
export const IMAGE_SIG_TTL_SEC = 300

function mac(imageId: string, userId: string, exp: number): string {
  return crypto.createHmac('sha256', env.jwtSecret).update(`${imageId}|${userId}|${exp}`).digest('base64url')
}

export function signImagePath(imageId: string, userId: string): string {
  const exp = Math.floor(Date.now() / 1000) + IMAGE_SIG_TTL_SEC
  const sig = mac(imageId, userId, exp)
  return `/api/images/${imageId}?u=${encodeURIComponent(userId)}&exp=${exp}&sig=${sig}`
}

/** 校验签名；通过返回归属用户，失败返回 null */
export function verifyImageSig(imageId: string, sig: string, expRaw: string, userRaw: string): string | null {
  const exp = Number(expRaw)
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return null
  const user = String(userRaw ?? '')
  if (!user) return null
  const expect = mac(imageId, user, exp)
  const a = Buffer.from(sig)
  const b = Buffer.from(expect)
  if (a.length !== b.length) return null
  return crypto.timingSafeEqual(a, b) ? user : null
}

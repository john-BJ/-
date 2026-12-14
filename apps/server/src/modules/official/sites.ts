import { env } from '../../env'

/**
 * 权威题源白名单。
 *
 * 只认这几家的页面：检索结果里出现其他站点（作业帮、百度知道、各类转载站）
 * 一律丢弃——宁可「没检索到」，也不拿非权威来源冒充官方解答。
 */
export interface AuthSite {
  id: string
  name: string
  hosts: string[]
}

const KNOWN: AuthSite[] = [
  { id: 'zxxk', name: '学科网', hosts: ['zxxk.com', 'zujuan.xkw.com'] },
  { id: 'qingshibang', name: '青师帮', hosts: ['qingshibang.com'] },
]

/** 配置里的域名 → 站点信息；未收录的域名按自身域名当名字（仍算权威，因为是显式配置的） */
export function knownSites(): AuthSite[] {
  const configured = env.official.sites
  const out: AuthSite[] = []
  for (const host of configured) {
    const hit = KNOWN.find((k) => k.hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    out.push(hit ? { ...hit, hosts: Array.from(new Set([...hit.hosts, host])) } : { id: host, name: host, hosts: [host] })
  }
  return out.length ? out : KNOWN
}

export function siteOfUrl(url: string): AuthSite | null {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
  const sites = knownSites()
  for (const s of sites) {
    if (s.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return s
  }
  return null
}

/** 检索串里的站点过滤表达式：Bing / SearXNG 都支持 site: 语法 */
export function siteFilter(): string {
  const sites = knownSites()
  const expr = sites.map((s) => `site:${s.hosts[0]}`).join(' OR ')
  return sites.length > 1 ? `(${expr})` : expr
}

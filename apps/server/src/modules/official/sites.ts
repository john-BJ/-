import { env } from '../../env'

/**
 * 权威题源白名单（功能一：按优先级检索）。
 *
 * 只认这些站点：检索结果里出现其他站点（作业帮、百度知道、各类转载站）
 * 一律丢弃——宁可「没检索到」，也不拿非权威来源冒充官方解答。
 * priority 越小越优先（1 起）；OFFICIAL_SITES 的配置顺序即优先级。
 */
export interface AuthSite {
  id: string
  name: string
  hosts: string[]
  /** 1 起，越小越优先 */
  priority: number
  /** 站点主页（展示/配置用） */
  home: string
  /** 可选：站内搜索模板，含 {q}；未配置时不做站内探测（不猜 URL） */
  searchUrl?: string
}

export const AUTHORITATIVE_SITES: AuthSite[] = [
  { id: 'zxxk', name: '学科网', hosts: ['zxxk.com', 'zujuan.xkw.com'], priority: 1, home: 'https://www.zxxk.com/' },
  { id: 'jyeoo', name: '菁优网', hosts: ['jyeoo.com'], priority: 2, home: 'https://www.jyeoo.com/' },
  { id: 'zujuan', name: '组卷网', hosts: ['zujuan.com'], priority: 3, home: 'https://www.zujuan.com/' },
  { id: '21cnjy', name: '21世纪教育网', hosts: ['21cnjy.com'], priority: 4, home: 'https://www.21cnjy.com/' },
  { id: 'ks5u', name: '高考资源网', hosts: ['ks5u.com'], priority: 5, home: 'https://www.ks5u.com/' },
  { id: 'zhongkao', name: '中考网', hosts: ['zhongkao.com'], priority: 6, home: 'https://www.zhongkao.com/' },
  { id: 'ixueyi', name: '爱学网', hosts: ['ixueyi.com'], priority: 7, home: 'https://www.ixueyi.com/' },
  { id: 'jd100', name: '简单学习网', hosts: ['jd100.com'], priority: 8, home: 'https://www.jd100.com/' },
  { id: 'zgkao', name: 'zgkao', hosts: ['zgkao.com'], priority: 9, home: 'https://www.zgkao.com/' },
  { id: 'gaokzx', name: 'gaokzx', hosts: ['gaokzx.com'], priority: 10, home: 'https://www.gaokzx.com/' },
  // 兼容保留（Q7 默认方案）：既有白名单与单测依赖；严格只保留 10 站时从默认列表移除
  { id: 'qingshibang', name: '青师帮', hosts: ['qingshibang.com'], priority: 11, home: 'https://www.qingshibang.com/' },
]

function defaultSites(): AuthSite[] {
  return AUTHORITATIVE_SITES.map((s) => ({ ...s, hosts: [...s.hosts] }))
}

/** 配置里的域名 → 站点信息；配置顺序即优先级（第 1 个为 P1）；未收录域名按自身域名当名字 */
export function knownSites(): AuthSite[] {
  const configured = env.official.sites
  if (!configured.length) return defaultSites()
  const out: AuthSite[] = []
  const seen = new Set<string>()
  for (const host of configured) {
    const hit = AUTHORITATIVE_SITES.find((k) => k.hosts.some((h) => host === h || host.endsWith(`.${h}`)))
    const site: AuthSite = hit
      ? { ...hit, hosts: Array.from(new Set([...hit.hosts, host])) }
      : { id: host, name: host, hosts: [host], priority: 0, home: `https://www.${host}/` }
    if (seen.has(site.id)) {
      const existing = out.find((o) => o.id === site.id)
      if (existing && !existing.hosts.includes(host)) existing.hosts.push(host)
      continue
    }
    seen.add(site.id)
    out.push(site)
  }
  if (!out.length) return defaultSites()
  return out.map((s, i) => ({ ...s, priority: i + 1 }))
}

export function sitesByPriority(): AuthSite[] {
  return knownSites().slice().sort((a, b) => a.priority - b.priority)
}

export function siteOfUrl(url: string): AuthSite | null {
  let host = ''
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
  const sites = sitesByPriority()
  // 先精确 host，再后缀匹配：避免 zujuan.xkw.com 被 zujuan.com 之类的规则抢走
  for (const s of sites) {
    if (s.hosts.some((h) => host === h)) return s
  }
  for (const s of sites) {
    if (s.hosts.some((h) => host.endsWith(`.${h}`))) return s
  }
  return null
}

/** 检索串里的站点过滤表达式（全部站点）：Bing / SearXNG 都支持 site: 语法 */
export function siteFilter(): string {
  const sites = knownSites()
  const expr = sites.map((s) => `site:${s.hosts[0]}`).join(' OR ')
  return sites.length > 1 ? `(${expr})` : expr
}

/** 单站点的过滤表达式（多 host 站点用 OR 括起来） */
export function siteFilterFor(site: AuthSite): string {
  const expr = site.hosts.map((h) => `site:${h}`).join(' OR ')
  return site.hosts.length > 1 ? `(${expr})` : expr
}

/** 通用检索结果排序：白名单站点按优先级置顶，其余保持原顺序排后 */
export function sortHitsByAuthority<T extends { url: string }>(hits: T[]): T[] {
  return hits
    .map((h, i) => ({ h, i, p: siteOfUrl(h.url)?.priority ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.p - b.p || a.i - b.i)
    .map((x) => x.h)
}

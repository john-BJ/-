import { resolveKnowledgeTags } from './tagging'
import type { KnowledgeTagResult } from '../../types'

/**
 * 识别期后台打标（T1）：识别任务里 fire-and-forget，不阻塞识别返回。
 * 状态按 task_id 存内存（TTL 30 分钟）；确认/批改前读快照，读不到就按无标签处理（不阻塞主链路）。
 */
interface Row {
  started: number
  snapshot: KnowledgeTagResult
}

const rows = new Map<string, Row>()
const TTL_MS = 30 * 60 * 1000

function sweep() {
  if (rows.size <= 200) return
  const now = Date.now()
  for (const [k, v] of rows) {
    if (now - v.started > TTL_MS) rows.delete(k)
  }
}

export function startTagging(taskId: string, stem: string): KnowledgeTagResult {
  const row: Row = {
    started: Date.now(),
    snapshot: { state: 'running', knowledge_points: [], tag_ids: [], source: 'none', confidence: 0, notice: null },
  }
  rows.set(taskId, row)
  sweep()
  void resolveKnowledgeTags(String(stem ?? '').trim())
    .then((r) => {
      const cur = rows.get(taskId)
      if (cur) cur.snapshot = r
    })
    .catch(() => {
      const cur = rows.get(taskId)
      if (cur) {
        cur.snapshot = {
          state: 'failed',
          knowledge_points: [],
          tag_ids: [],
          source: 'none',
          confidence: 0,
          notice: '知识标签后台标注异常',
        }
      }
    })
  return { ...row.snapshot }
}

export function getTagging(taskId: string): KnowledgeTagResult | null {
  const row = rows.get(taskId)
  if (!row) return null
  if (Date.now() - row.started > TTL_MS) {
    rows.delete(taskId)
    return null
  }
  return { ...row.snapshot }
}

/** 单测清理用 */
export function __resetTaggingCache(): void {
  rows.clear()
}

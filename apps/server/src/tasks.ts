import { ApiError } from './lib/errors'
import { logger } from './lib/logger'
import { newId, nowIso } from './lib/util'
import { repo } from './store/db'
import { currentPlatformRequest } from './platform/request'
import type { TaskState } from './types'

export interface TaskCtx {
  task_id: string
  setStage: (stage: string, progress: number) => void
}

function toErrorPayload(error: unknown): NonNullable<TaskState['error']> {
  if (error instanceof ApiError) return { code: error.code, message: error.message, hint: error.hint }
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'INTERNAL', message: '处理失败，请重试', hint: message.slice(0, 160) }
}

/** 任务记录与结果均在发起请求内完成；返回前不遗留模型工作。 */
export async function startTask(kind: TaskState['kind'], ownerId: string, work: (ctx: TaskCtx) => Promise<void>): Promise<TaskState> {
  const request = currentPlatformRequest()
  const task: TaskState = {
    task_id: newId('task'), kind, owner_id: ownerId,
    status: 'running', stage: '开始处理', progress: 5, error: null,
    created_at: nowIso(), updated_at: nowIso(), usage: { calls: [], total_ms: 0 },
  }
  request?.signal.throwIfAborted()
  repo.upsertTask(task)
  const started = Date.now()
  const ctx: TaskCtx = {
    task_id: task.task_id,
    setStage(stage, progress) {
      request?.signal.throwIfAborted()
      task.stage = stage
      task.progress = Math.max(task.progress, Math.min(99, progress))
      task.updated_at = nowIso()
      repo.upsertTask(task)
    },
  }
  try {
    await work(ctx)
    request?.signal.throwIfAborted()
    task.status = 'succeeded'
    task.stage = '完成'
    task.progress = 100
  } catch (error) {
    task.status = 'failed'
    task.stage = '失败'
    task.error = toErrorPayload(error)
    logger.error({ task_id: task.task_id, kind, code: task.error.code }, 'task failed')
  } finally {
    task.usage.total_ms = Date.now() - started
    task.updated_at = nowIso()
    repo.upsertTask(task)
  }
  return task
}

export function publicTask(task: TaskState) {
  return {
    task_id: task.task_id, kind: task.kind, status: task.status, stage: task.stage,
    progress: task.progress, error: task.error, created_at: task.created_at,
    updated_at: task.updated_at, usage: task.usage,
  }
}

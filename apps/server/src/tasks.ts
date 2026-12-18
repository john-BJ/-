import { ApiError } from './lib/errors'
import { logger } from './lib/logger'
import { newId, nowIso } from './lib/util'
import { repo } from './store/db'
import { currentDataRoot, currentRequest } from './host-context'
import type { TaskState } from './types'

export interface TaskCtx { task_id: string; setStage(stage: string, progress: number): void }
export function startTask(kind: TaskState['kind'], ownerId: string, work: (context: TaskCtx) => Promise<void>): TaskState {
  const request = currentRequest()
  const root = currentDataRoot()
  const task: TaskState = {
    task_id: newId('task'), kind, owner_id: ownerId, status: 'queued', stage: '排队中', progress: 0,
    error: null, created_at: nowIso(), updated_at: nowIso(), usage: { calls: [], total_ms: 0 },
  }
  repo.upsertTask(task)
  const started = Date.now()
  const context: TaskCtx = {
    task_id: task.task_id,
    setStage(stage, progress) {
      request.signal.throwIfAborted()
      if (currentDataRoot() !== root) throw new Error('application_scope_denied')
      task.stage = stage
      task.progress = Math.max(task.progress, Math.min(99, progress))
      task.updated_at = nowIso()
      repo.upsertTaskProgress(task)
    },
  }
  const pending = (async () => {
    try {
      request.signal.throwIfAborted()
      task.status = 'running'
      task.stage = '开始处理'
      task.progress = 5
      repo.upsertTaskProgress(task)
      await work(context)
      request.signal.throwIfAborted()
      task.status = 'succeeded'
      task.stage = '完成'
      task.progress = 100
    } catch (error) {
      task.status = 'failed'
      task.stage = '失败'
      task.error = error instanceof ApiError
        ? { code: error.code, message: error.message, hint: error.hint }
        : { code: request.signal.aborted ? 'CANCELLED' : 'INTERNAL', message: request.signal.aborted ? '本次请求已取消，请重试' : '处理失败，请重试' }
      logger.warn({ task_id: task.task_id, kind, code: task.error.code }, 'task failed')
    } finally {
      task.usage.total_ms = Date.now() - started
      task.updated_at = nowIso()
      repo.upsertTask(task)
      await repo.settle()
    }
  })()
  request.tasks.add(pending)
  void pending.finally(() => request.tasks.delete(pending)).catch(() => undefined)
  return task
}
export function publicTask(task: TaskState) {
  return { task_id: task.task_id, kind: task.kind, status: task.status, stage: task.stage, progress: task.progress, error: task.error, created_at: task.created_at, updated_at: task.updated_at, usage: task.usage }
}

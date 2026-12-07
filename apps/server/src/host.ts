import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { ApiError } from './lib/errors'

export type ModelPart = { type: 'text'; text: string } | { type: 'image'; image: { data: string; mimeType: string } }
export interface ModelMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | ModelPart[]
}
export interface RuntimeServices {
  chatCompletion(input: { messages: ModelMessage[]; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal }): Promise<{ content: string }>
}
export interface LessonContext {
  student?: {
    kind: 'student' | 'guest'
    studentId: string
    name: string
    schoolId: string
    classId?: string | null
    className?: string | null
    studentNumber?: string | null
    group?: unknown
  } | null
  teacher?: { userId: string; classIds: string[] | null } | null
  dataScope?: { dataRoot: string; mode: 'class' | 'shared'; schoolId: string; classId?: string | null }
}
export interface LessonRequest {
  request: Request
  context: LessonContext
  pathSegments: string[]
  runtimeServices: RuntimeServices
}
interface Runtime {
  startLessonApplication(handler: (input: LessonRequest) => Promise<Response>): void
  withStoreWriteLock<T>(directory: string, run: () => Promise<T>): Promise<T>
}
// 编译后与 index.js 同目录；构建将 SDK 放入该入口目录内。
export const runtime: Runtime = createRequire(import.meta.url)('./rdfz-runtime/server.cjs')
export const lessonRequests = new AsyncLocalStorage<LessonRequest>()
export function currentRequest(): LessonRequest {
  const input = lessonRequests.getStore()
  if (!input) throw new ApiError(403, 'REQUEST_REQUIRED', '该操作需要有效课件请求')
  input.request.signal.throwIfAborted()
  return input
}
export function currentDataRoot(): string {
  const { context } = currentRequest()
  if (!context.student || !context.dataScope?.dataRoot) {
    throw new ApiError(401, 'UNAUTHORIZED', '请先确认学生身份')
  }
  return context.dataScope.dataRoot
}
export async function platformCompletion(messages: ModelMessage[], maxTokens = 4000, timeoutMs = 120000): Promise<string> {
  const input = currentRequest()
  currentDataRoot()
  const result = await input.runtimeServices.chatCompletion({ messages, maxTokens, timeoutMs, signal: input.request.signal })
  input.request.signal.throwIfAborted()
  if (typeof result.content !== 'string' || !result.content.trim()) {
    throw new ApiError(502, 'MODEL_EMPTY_OUTPUT', '模型返回空内容')
  }
  return result.content
}

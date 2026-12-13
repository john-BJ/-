import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'

export interface Student {
  kind: 'student' | 'guest'
  studentId: string
  name: string
  schoolId: string
  classId: string | null
  className?: string | null
  studentNumber?: string | null
  group?: unknown
}
export interface LessonContext {
  student?: Student | null
  teacher?: { userId: string; classIds: string[] | null; classes?: { id: string; name: string }[] } | null
  dataScope?: { dataRoot: string; mode: 'class' | 'shared'; schoolId: string; classId?: string | null }
}
export type ModelPart = { type: 'text'; text: string } | { type: 'image'; image: { data: string; mimeType: string } }
export interface ModelMessage { role: 'system' | 'user' | 'assistant'; content: string | ModelPart[] }
export interface ModelInput { messages: ModelMessage[]; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal }
export interface RuntimeServices { chatCompletion(input: ModelInput): Promise<{ content: string }> }
export interface HostRequest {
  id: string
  context: LessonContext
  signal: AbortSignal
  runtimeServices: RuntimeServices
  tasks: Set<Promise<void>>
}
export const hostRequest = new AsyncLocalStorage<HostRequest>()
export function currentRequest(): HostRequest {
  const request = hostRequest.getStore()
  if (!request) throw new Error('application_request_required')
  return request
}
export function currentDataRoot(): string {
  const { context } = currentRequest()
  const root = context.dataScope?.dataRoot
  if ((!context.student && !context.teacher) || !root || root !== process.env.DATA_DIR) {
    throw new Error('application_scope_denied')
  }
  return root
}
export function getUploadDir(): string { return path.join(currentDataRoot(), 'uploads') }
export async function platformCompletion(runtimeServices: RuntimeServices, messages: ModelMessage[], options: Omit<ModelInput, 'messages'> = {}): Promise<string> {
  const result = await runtimeServices.chatCompletion({ messages, ...options })
  if (typeof result.content !== 'string' || !result.content.trim()) throw new Error('MODEL_EMPTY_OUTPUT')
  return result.content
}

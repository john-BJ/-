import { AsyncLocalStorage } from 'node:async_hooks'
import path from 'node:path'

export interface PlatformStudent {
  kind: 'student' | 'guest'
  studentId: string
  name: string
  schoolId: string
  classId?: string | null
  className?: string | null
  studentNumber?: string | null
  group?: unknown
}

export interface ModelInput {
  messages: { role: string; content: unknown }[]
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export interface LessonRequest {
  student: PlatformStudent | null
  dataRoot: string
  signal: AbortSignal
  runtimeServices: {
    chatCompletion: (input: ModelInput) => Promise<{ content: string }>
  }
}

export const platformMode = Boolean(process.env.RDFZ_SCOPE_ROOT)
const requests = new AsyncLocalStorage<LessonRequest>()

export function withPlatformRequest<T>(request: LessonRequest, task: () => T): T {
  if (!platformMode || request.dataRoot !== process.env.RDFZ_SCOPE_ROOT) {
    throw new Error('application_scope_denied')
  }
  return requests.run(request, task)
}

export function currentPlatformRequest(): LessonRequest | undefined {
  const request = requests.getStore()
  if (request) request.signal.throwIfAborted()
  return request
}

export function platformUser(student: PlatformStudent | null) {
  if (!student) return null
  return {
    user_id: `rdfz:${JSON.stringify([student.kind, student.schoolId, student.studentId])}`,
    display_name: student.name,
    email: '',
    kind: student.kind,
  }
}

export function uploadDirectory(standaloneDirectory: string): string {
  if (!platformMode) return standaloneDirectory
  const request = currentPlatformRequest()
  if (!request?.student || request.dataRoot !== process.env.RDFZ_SCOPE_ROOT) {
    throw new Error('application_scope_denied')
  }
  return path.join(request.dataRoot, 'uploads')
}

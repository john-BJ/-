import type { FastifyRequest } from 'fastify'
import { currentRequest } from './host'
import { err } from './lib/errors'
import type { PublicUser } from './types'

export function sessionUser(): PublicUser | null {
  const { context } = currentRequest()
  const student = context.student
  if (!student || !context.dataScope?.dataRoot || !student.studentId || !student.schoolId) return null
  // 不按邮箱、姓名或旧账号认领数据；访客与正式学生保留不同命名空间。
  return {
    user_id: 'platform:' + JSON.stringify([student.kind, student.schoolId, student.studentId]),
    email: '',
    display_name: student.name || (student.kind === 'guest' ? '访客' : '同学'),
  }
}
export function requireUser(_req?: FastifyRequest): PublicUser {
  const user = sessionUser()
  if (!user) throw err.unauthorized()
  return user
}

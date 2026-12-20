import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeModelError } from '../../apps/server/src/gateway/live'
import { ApiError } from '../../apps/server/src/lib/errors'

/** V0.9.1：模型超时/中止/网络异常归一化为可展示的中文 ApiError */

test('模型异常归一化：AbortError → 504 MODEL_TIMEOUT 且中文提示含耗时秒数', () => {
  const abort = new Error('This operation was aborted')
  abort.name = 'AbortError'
  const out = normalizeModelError(abort, 90_000)
  assert.ok(out instanceof ApiError)
  assert.equal(out.status, 504)
  assert.equal(out.code, 'MODEL_TIMEOUT')
  assert.match(out.message, /模型响应超时（90 秒）/)
  assert.match(out.hint ?? '', /重新识别/)
  assert.equal(/aborted/i.test(`${out.message} ${out.hint}`), false)
})

test('模型异常归一化：TimeoutError 同样按超时处理', () => {
  const timeout = new Error('The operation timed out')
  timeout.name = 'TimeoutError'
  const out = normalizeModelError(timeout)
  assert.equal(out.code, 'MODEL_TIMEOUT')
  assert.equal(out.message, '模型响应超时')
})

test('模型异常归一化：fetch failed / TypeError → 502 MODEL_NETWORK', () => {
  const out = normalizeModelError(new TypeError('fetch failed'))
  assert.equal(out.status, 502)
  assert.equal(out.code, 'MODEL_NETWORK')
  assert.equal(out.message, '模型服务连接失败')
})

test('模型异常归一化：JSON 解析异常 → 502 MODEL_BAD_RESPONSE', () => {
  const out = normalizeModelError(new SyntaxError('Unexpected token < in JSON'))
  assert.equal(out.code, 'MODEL_BAD_RESPONSE')
})

test('模型异常归一化：已有 ApiError 原样透传', () => {
  const orig = new ApiError(503, 'MODEL_UPSTREAM_BUSY', '模型服务返回 503', '稍后重试')
  assert.equal(normalizeModelError(orig, 120_000), orig)
})

test('模型异常归一化：未知异常不裸露原始英文给用户', () => {
  const out = normalizeModelError(new Error('some internal stack detail'))
  assert.equal(out.code, 'MODEL_CALL_FAILED')
  assert.equal(out.message, '模型调用失败')
  assert.equal(/internal stack detail/.test(`${out.message} ${out.hint ?? ''}`), false)
})

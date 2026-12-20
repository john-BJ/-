import test from 'node:test'
import assert from 'node:assert/strict'
import { env } from '../../apps/server/src/env'
import { ALL_ROLES, gatewayMode, resolveRole, type Role } from '../../apps/server/src/gateway'

const PHOTO_ROLES: Role[] = ['ocr', 'vision']
const TEXT_ROLES: Role[] = ['reason', 'feynman', 'feynman_probe', 'official', 'segment', 'step_audit', 'direct', 'tagging', 'similar_online']

test('模型路由：照片识别（ocr/vision）统一走智谱 GLM-5.3-Flash', () => {
  for (const role of PHOTO_ROLES) {
    const r = resolveRole(role)
    assert.equal(r.provider, 'zhipu', role)
    assert.equal(r.baseUrl, env.zhipu.baseUrl, role)
    assert.equal(r.key, env.zhipu.keyGlm, role)
    assert.equal(r.model, env.zhipu.modelGlm, role)
    assert.ok(r.model.includes('GLM'), `${role} model=${r.model}`)
    assert.ok(!r.model.toLowerCase().includes('qwen'), `${role} 不应再使用 Qwen`)
  }
})

test('模型路由：其余文本/推理场景统一走 DeepSeek-V4.1-Flash', () => {
  for (const role of TEXT_ROLES) {
    const r = resolveRole(role)
    assert.equal(r.provider, 'siliconflow', role)
    assert.equal(r.baseUrl, env.siliconflow.baseUrl, role)
    assert.equal(r.key, env.siliconflow.keyDeepseek, role)
    assert.equal(r.model, env.siliconflow.modelDeepseek, role)
    assert.ok(r.model.includes('DeepSeek-V4.1'), `${role} model=${r.model}`)
  }
  assert.equal(env.siliconflow.modelDeepseek, 'deepseek-ai/DeepSeek-V4.1-Flash')
})

test('模型路由：ASR 保留专用语音模型（例外）', () => {
  const r = resolveRole('asr')
  assert.equal(r.provider, 'siliconflow')
  assert.equal(r.key, env.siliconflow.keyAsr)
  assert.equal(r.model, env.siliconflow.modelAsr)
})

test('模型路由：ALL_ROLES 全覆盖且 gatewayMode 与 resolveRole 一致', () => {
  const mode = gatewayMode()
  for (const role of ALL_ROLES) {
    const expected = mode.mode === 'mock' ? `mock:${role}` : resolveRole(role).model
    assert.equal(mode.models[role], expected, role)
  }
  if (mode.mode === 'live') {
    assert.equal(mode.models.ocr, env.zhipu.modelGlm)
    assert.equal(mode.models.vision, env.zhipu.modelGlm)
    assert.equal(mode.models.reason, env.siliconflow.modelDeepseek)
    assert.equal(mode.models.feynman, env.siliconflow.modelDeepseek)
    assert.equal(mode.models.direct, env.siliconflow.modelDeepseek)
    assert.ok(!Object.values(mode.models).some((m) => m.toLowerCase().includes('qwen')))
  }
})

test('模型路由：liveReady 不再依赖 SILICONFLOW_KEY_OCR', async () => {
  const { liveReady } = await import('../../apps/server/src/env')
  assert.equal(liveReady, Boolean(env.zhipu.keyGlm && env.siliconflow.keyDeepseek))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyPhotoMetrics, PHOTO_ISSUE_TEXT, type PhotoMetrics } from '../../apps/web/src/lib/image'

/** 照片质检分档纯函数（V0.8.9 拍题体验优化） */
const base: PhotoMetrics = { sharpness: 210, brightness: 180, contrast: 7.5, shortEdge: 1400 }

test('质检：清晰纸面照片全部通过', () => {
  const q = classifyPhotoMetrics(base)
  assert.equal(q.level, 'ok')
  assert.deepEqual(q.issues, [])
  assert.equal(q.sharpnessLevel, 'ok')
  assert.equal(q.brightnessLevel, 'ok')
  assert.equal(q.contrastLevel, 'ok')
  assert.equal(q.resolutionLevel, 'ok')
})

test('质检：拉普拉斯方差 <70 判偏糊并给出可执行建议', () => {
  const q = classifyPhotoMetrics({ ...base, sharpness: 45 })
  assert.equal(q.sharpnessLevel, 'poor')
  assert.equal(q.level, 'bad')
  assert.ok(q.issues.includes('blurry'))
  assert.ok(PHOTO_ISSUE_TEXT.blurry.includes('重拍'))
})

test('质检：70–160 清晰度一般但不判严重', () => {
  const q = classifyPhotoMetrics({ ...base, sharpness: 110 })
  assert.equal(q.sharpnessLevel, 'fair')
  assert.equal(q.level, 'ok')
  assert.deepEqual(q.issues, [])
})

test('质检：70–92 偏暗、<70 过暗分别标级', () => {
  const dim = classifyPhotoMetrics({ ...base, brightness: 80 })
  assert.equal(dim.brightnessLevel, 'dim')
  assert.ok(dim.issues.includes('too_dark'))
  assert.equal(dim.level, 'warn')

  const dark = classifyPhotoMetrics({ ...base, brightness: 55 })
  assert.equal(dark.brightnessLevel, 'dark')
  assert.equal(dark.level, 'bad')
})

test('质检：白纸高亮不误报，超过 248 才提示过亮', () => {
  assert.equal(classifyPhotoMetrics({ ...base, brightness: 243 }).brightnessLevel, 'ok')
  const bright = classifyPhotoMetrics({ ...base, brightness: 251 })
  assert.equal(bright.brightnessLevel, 'bright')
  assert.ok(bright.issues.includes('too_bright'))
  assert.equal(bright.level, 'bad')
})

test('质检：对比度 <4.2 偏弱，短边 <600 分辨率过低', () => {
  const lowContrast = classifyPhotoMetrics({ ...base, contrast: 3.8 })
  assert.ok(lowContrast.issues.includes('low_contrast'))
  assert.equal(lowContrast.level, 'warn')

  const lowRes = classifyPhotoMetrics({ ...base, shortEdge: 640 })
  assert.equal(lowRes.resolutionLevel, 'low')
  assert.ok(lowRes.issues.includes('low_res'))
  assert.equal(lowRes.level, 'warn')

  const tiny = classifyPhotoMetrics({ ...base, shortEdge: 480 })
  assert.equal(tiny.resolutionLevel, 'too_low')
  assert.equal(tiny.level, 'bad')
})

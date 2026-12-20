/** 客户端图片预处理：EXIF 方向校正 → 长边降采样 → JPEG 重编码 → 感知哈希 / 照片质检 / 温和增强 */

export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024

/** 与服务端 normalizeForVision 的 maxLongEdge 对齐（1600），避免「前端 1800 → 后端 1600」二次压缩误差 */
export const LONG_EDGE = 1600
const HASH_SIZE = 8

export interface PreparedImage {
  blob: Blob
  width: number
  height: number
  url: string
  phash: string
  sharpness: number
  /** 出片质量评估（可选：样本图等不经客户端重编码的场景没有） */
  quality?: PhotoQuality
  originalBytes: number
  name: string
}

type Drawable = ImageBitmap | HTMLImageElement | HTMLCanvasElement

async function loadDrawable(file: File): Promise<Drawable> {
  if (typeof createImageBitmap === 'function') {
    try {
      // imageOrientation: from-image 让浏览器按 EXIF 方向解码（替代手写 EXIF 解析）
      return await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions)
    } catch {
      /* Safari 老版本不支持该参数，走 <img> 兜底 */
    }
  }
  const url = URL.createObjectURL(file)
  const img = new Image()
  img.src = url
  await img.decode()
  return img
}

function sizeOf(d: Drawable): { w: number; h: number } {
  if (d instanceof HTMLImageElement) return { w: d.naturalWidth, h: d.naturalHeight }
  return { w: d.width, h: d.height }
}

function drawTo(d: Drawable, w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.drawImage(d, 0, 0, w, h)
  return canvas
}

function toBlob(canvas: HTMLCanvasElement, quality = 0.88): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片编码失败'))), 'image/jpeg', quality)
  })
}

/** 8×8 均值哈希 → 16 位十六进制（64bit） */
function computePhash(d: Drawable): string {
  const canvas = drawTo(d, HASH_SIZE, HASH_SIZE)
  const data = canvas.getContext('2d')!.getImageData(0, 0, HASH_SIZE, HASH_SIZE).data
  const grays: number[] = []
  for (let i = 0; i < data.length; i += 4) {
    grays.push(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
  }
  const avg = grays.reduce((a, b) => a + b, 0) / grays.length
  let bits = ''
  for (const g of grays) bits += g > avg ? '1' : '0'
  let hex = ''
  for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16)
  return hex
}

/** 拉普拉斯方差：值越低越糊（阈值仅作提示，不阻塞流程） */
function computeSharpness(d: Drawable): number {
  const { w, h } = sizeOf(d)
  const scale = Math.min(1, 240 / Math.max(w, h))
  const cw = Math.max(8, Math.round(w * scale))
  const ch = Math.max(8, Math.round(h * scale))
  const canvas = drawTo(d, cw, ch)
  const data = canvas.getContext('2d')!.getImageData(0, 0, cw, ch).data
  const gray = new Float32Array(cw * ch)
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
  }
  return laplacianVariance(gray, cw, ch)
}

function laplacianVariance(gray: Float32Array, cw: number, ch: number): number {
  const vals: number[] = []
  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const i = y * cw + x
      vals.push(4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - cw] - gray[i + cw])
    }
  }
  if (!vals.length) return 0
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length
  return vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length
}

/* ------------------------- 照片质检（阈值按纸面文档校准） ------------------------- */

export type PhotoIssueCode = 'blurry' | 'too_dark' | 'too_bright' | 'low_res' | 'low_contrast'

export interface PhotoMetrics {
  sharpness: number
  brightness: number
  contrast: number
  shortEdge: number
}

export interface PhotoQuality {
  sharpness: number
  brightness: number
  contrast: number
  shortEdge: number
  sharpnessLevel: 'ok' | 'fair' | 'poor'
  brightnessLevel: 'ok' | 'dim' | 'dark' | 'bright'
  contrastLevel: 'ok' | 'fair' | 'low'
  resolutionLevel: 'ok' | 'low' | 'too_low'
  issues: PhotoIssueCode[]
  level: 'ok' | 'warn' | 'bad'
}

/** 可执行建议（不阻塞流程，最多展示 2 条） */
export const PHOTO_ISSUE_TEXT: Record<PhotoIssueCode, string> = {
  blurry: '照片偏糊，公式上下标容易认错，建议正对纸面重拍',
  too_dark: '光线偏暗，已自动提亮；如仍发暗建议靠近光源重拍',
  too_bright: '画面过亮，可能反光或过曝，建议避开反光重拍',
  low_res: '分辨率偏低，建议靠近题目重拍，保证文字清晰',
  low_contrast: '对比度偏弱，字迹发灰，已自动增强；仍难辨认可重拍',
}

/** 纯函数：按固定阈值把指标分档（供 UI 与单测直接使用） */
export function classifyPhotoMetrics(m: PhotoMetrics): PhotoQuality {
  const sharpnessLevel = m.sharpness >= 160 ? 'ok' : m.sharpness >= 70 ? 'fair' : 'poor'
  const brightnessLevel = m.brightness < 70 ? 'dark' : m.brightness < 92 ? 'dim' : m.brightness > 248 ? 'bright' : 'ok'
  const contrastLevel = m.contrast >= 6 ? 'ok' : m.contrast >= 4.2 ? 'fair' : 'low'
  const resolutionLevel = m.shortEdge >= 800 ? 'ok' : m.shortEdge >= 600 ? 'low' : 'too_low'
  const issues: PhotoIssueCode[] = []
  if (sharpnessLevel === 'poor') issues.push('blurry')
  if (brightnessLevel === 'dark' || brightnessLevel === 'dim') issues.push('too_dark')
  if (brightnessLevel === 'bright') issues.push('too_bright')
  if (resolutionLevel !== 'ok') issues.push('low_res')
  if (contrastLevel === 'low') issues.push('low_contrast')
  const severe =
    sharpnessLevel === 'poor' ||
    brightnessLevel === 'dark' ||
    brightnessLevel === 'bright' ||
    resolutionLevel === 'too_low'
  const level = severe ? 'bad' : issues.length ? 'warn' : 'ok'
  return {
    ...m,
    sharpnessLevel,
    brightnessLevel,
    contrastLevel,
    resolutionLevel,
    issues,
    level,
  }
}

/** 对一张画布做体检（220px 内，毫秒级） */
export function analyzeCanvas(canvas: HTMLCanvasElement, actualShortEdge = Math.min(canvas.width, canvas.height)): PhotoQuality {
  const scale = Math.min(1, 220 / Math.max(canvas.width, canvas.height))
  const cw = Math.max(8, Math.round(canvas.width * scale))
  const ch = Math.max(8, Math.round(canvas.height * scale))
  const thumb = drawTo(canvas, cw, ch)
  const data = thumb.getContext('2d')!.getImageData(0, 0, cw, ch).data
  const gray = new Float32Array(cw * ch)
  let sum = 0
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const g = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
    gray[p] = g
    sum += g
  }
  const brightness = sum / gray.length
  let varSum = 0
  for (let i = 0; i < gray.length; i++) varSum += (gray[i] - brightness) ** 2
  const contrast = Math.sqrt(varSum / gray.length)
  return classifyPhotoMetrics({
    sharpness: laplacianVariance(gray, cw, ch),
    brightness,
    contrast,
    shortEdge: actualShortEdge,
  })
}

/** 从原始 <img>（可带旋转角与裁剪框）计算体检结果 */
export function analyzePhoto(img: HTMLImageElement, rect?: CropRect, rotation: QuarterTurn = 0): PhotoQuality {
  const size = rotatedSize(img.naturalWidth, img.naturalHeight, rotation)
  const scaled = drawRotatedScaled(img, rotation, 420)
  const r = rect ?? { x: 0, y: 0, w: 1, h: 1 }
  const sx = Math.max(0, Math.round(r.x * scaled.width))
  const sy = Math.max(0, Math.round(r.y * scaled.height))
  const sw = Math.max(8, Math.min(scaled.width - sx, Math.round(r.w * scaled.width)))
  const sh = Math.max(8, Math.min(scaled.height - sy, Math.round(r.h * scaled.height)))
  const crop = document.createElement('canvas')
  crop.width = sw
  crop.height = sh
  crop.getContext('2d', { willReadFrequently: true })!.drawImage(scaled, sx, sy, sw, sh, 0, 0, sw, sh)
  const actualShortEdge = Math.round(Math.min(size.w * r.w, size.h * r.h))
  return analyzeCanvas(crop, actualShortEdge)
}

/* ------------------------- 智能增强（温和、可跳过干净扫描件） ------------------------- */

/**
 * 直方图分位拉伸 + 暗光 gamma 提亮（256 项 LUT，一次遍历写回）。
 * 干净白纸扫描件（平均亮度 >225 或动态范围 ≥235）直接跳过，避免拉出噪点。
 * 返回是否实际改动了像素。
 */
export function enhanceCanvas(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const w = canvas.width
  const h = canvas.height
  if (!w || !h) return false
  const img = ctx.getImageData(0, 0, w, h)
  const data = img.data
  const total = w * h
  const hist = new Uint32Array(256)
  let lumSum = 0
  for (let i = 0; i < data.length; i += 4) {
    const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])
    hist[lum]++
    lumSum += lum
  }
  const mean = lumSum / total
  const lowTarget = total * 0.005
  const highTarget = total * 0.995
  let acc = 0
  let lo = 0
  let hi = 255
  for (let v = 0; v < 256; v++) {
    acc += hist[v]
    if (acc >= lowTarget) {
      lo = v
      break
    }
  }
  acc = 0
  for (let v = 0; v < 256; v++) {
    acc += hist[v]
    if (acc >= highTarget) {
      hi = v
      break
    }
  }
  const range = hi - lo
  if (mean > 225 || range >= 235 || range <= 0) return false
  const strength = range < 140 ? 1 : range < 200 ? 0.8 : 0.55
  const gamma = mean < 70 ? 0.84 : mean < 100 ? 0.92 : 1
  const lut = new Uint8ClampedArray(256)
  for (let v = 0; v < 256; v++) {
    const stretched = Math.min(1, Math.max(0, (v - lo) / range)) * 255
    let out = strength * stretched + (1 - strength) * v
    if (gamma !== 1) out = 255 * Math.pow(Math.max(0, out) / 255, gamma)
    lut[v] = Math.round(Math.min(255, Math.max(0, out)))
  }
  for (let i = 0; i < data.length; i += 4) {
    data[i] = lut[data[i]]
    data[i + 1] = lut[data[i + 1]]
    data[i + 2] = lut[data[i + 2]]
  }
  ctx.putImageData(img, 0, 0)
  return true
}

/* ------------------------- 智能框选（纸张范围检测） ------------------------- */

export interface DetectResult {
  rect: CropRect
  detected: boolean
}

const FALLBACK_RECT: CropRect = { x: 0.015, y: 0.015, w: 0.97, h: 0.97 }

/**
 * 纯客户端启发式：在 160px 缩略图上找「深色背景中的浅色纸张」包围盒。
 * - 背景本身很亮（白底扫描件/截图）或花杂 → 不猜，回退整张留 3% 安全边；
 * - 结果面积不在 8%–98.5% 或边界异常 → 同样回退。
 * 检测在已旋转坐标系进行，输出框与界面所见一致。
 */
export function detectContentRect(img: HTMLImageElement, rotation: QuarterTurn = 0): DetectResult {
  const canvas = drawRotatedScaled(img, rotation, 160)
  const w = canvas.width
  const h = canvas.height
  if (w < 8 || h < 8) return { rect: FALLBACK_RECT, detected: false }
  const data = canvas.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, w, h).data
  const gray = new Float32Array(w * h)
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]
  }
  const bw = Math.max(1, Math.round(w * 0.06))
  const bh = Math.max(1, Math.round(h * 0.06))
  let bSum = 0
  let bSq = 0
  let bCount = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= bw && x < w - bw && y >= bh && y < h - bh) continue
      const g = gray[y * w + x]
      bSum += g
      bSq += g * g
      bCount++
    }
  }
  if (!bCount) return { rect: FALLBACK_RECT, detected: false }
  const borderMean = bSum / bCount
  const borderStd = Math.sqrt(Math.max(0, bSq / bCount - borderMean * borderMean))
  if (borderMean > 150 || borderStd > 46) return { rect: FALLBACK_RECT, detected: false }

  const T = Math.max(110, borderMean + Math.max(30, 3.2 * borderStd))
  const rowCount = new Int32Array(h)
  const colCount = new Int32Array(w)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (gray[y * w + x] > T) {
        rowCount[y]++
        colCount[x]++
      }
    }
  }
  const smooth = (counts: Int32Array, threshold: number): boolean[] => {
    const raw = Array.from(counts, (c) => c >= threshold)
    const out = new Array<boolean>(raw.length).fill(false)
    for (let i = 0; i < raw.length; i++) {
      const a = raw[Math.max(0, i - 1)]
      const b = raw[i]
      const c = raw[Math.min(raw.length - 1, i + 1)]
      out[i] = Number(a) + Number(b) + Number(c) >= 2
    }
    return out
  }
  const rowOk = smooth(rowCount, Math.max(2, w * 0.1))
  const colOk = smooth(colCount, Math.max(2, h * 0.1))
  const firstRow = rowOk.indexOf(true)
  const lastRow = rowOk.lastIndexOf(true)
  const firstCol = colOk.indexOf(true)
  const lastCol = colOk.lastIndexOf(true)
  if (firstRow < 0 || lastRow < 0 || firstCol < 0 || lastCol < 0) {
    return { rect: FALLBACK_RECT, detected: false }
  }
  const x0 = firstCol / w
  const x1 = (lastCol + 1) / w
  const y0 = firstRow / h
  const y1 = (lastRow + 1) / h
  const area = (x1 - x0) * (y1 - y0)
  if (area < 0.08 || area > 0.985) return { rect: FALLBACK_RECT, detected: false }
  const pad = 0.02
  const rect: CropRect = {
    x: Math.max(0, x0 - pad),
    y: Math.max(0, y0 - pad),
    w: Math.min(1, x1 + pad) - Math.max(0, x0 - pad),
    h: Math.min(1, y1 + pad) - Math.max(0, y0 - pad),
  }
  if (rect.w < 0.05 || rect.h < 0.05) return { rect: FALLBACK_RECT, detected: false }
  return { rect, detected: true }
}

/** 兼容旧引用；新流程改用 analyzePhoto 的四档阈值 */
export const SHARPNESS_HINT = 40

export function describeBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export async function prepareImage(file: File): Promise<PreparedImage> {
  const drawable = await loadDrawable(file)
  const { w, h } = sizeOf(drawable)
  if (!w || !h) throw new Error('无法读取图片尺寸')

  const scale = Math.min(1, LONG_EDGE / Math.max(w, h))
  const tw = Math.max(1, Math.round(w * scale))
  const th = Math.max(1, Math.round(h * scale))

  const canvas = drawTo(drawable, tw, th)
  const blob = await toBlob(canvas)

  return {
    blob,
    width: tw,
    height: th,
    url: URL.createObjectURL(blob),
    phash: computePhash(drawable),
    sharpness: Math.round(computeSharpness(drawable)),
    quality: analyzeCanvas(canvas),
    originalBytes: file.size,
    name: file.name || 'capture.jpg',
  }
}

/* ------------------------- 框选 / 旋转（拍摄页） ------------------------- */

export interface CropRect {
  /** 归一化坐标，相对“已旋转后”的图像 */
  x: number
  y: number
  w: number
  h: number
}

export type QuarterTurn = 0 | 90 | 180 | 270

export interface LoadedImage {
  img: HTMLImageElement
  url: string
  width: number
  height: number
}

/** 读取原始图片（不重编码），用于框选预览 */
export async function loadOriginal(file: File): Promise<LoadedImage> {
  const url = URL.createObjectURL(file)
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  await img.decode()
  return { img, url, width: img.naturalWidth, height: img.naturalHeight }
}

/** 按 90° 倍数旋转后的画布尺寸 */
export function rotatedSize(w: number, h: number, rotation: QuarterTurn): { w: number; h: number } {
  return rotation === 90 || rotation === 270 ? { w: h, h: w } : { w, h }
}

function drawRotated(img: HTMLImageElement, rotation: QuarterTurn): HTMLCanvasElement {
  const { w, h } = rotatedSize(img.naturalWidth, img.naturalHeight, rotation)
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.save()
  ctx.translate(w / 2, h / 2)
  ctx.rotate((rotation * Math.PI) / 180)
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
  ctx.restore()
  return canvas
}

/** 旋转后缩到最长边 ≤ maxSide 的小画布（质检 / 智能框选用，避免大图反复全尺寸重绘） */
function drawRotatedScaled(img: HTMLImageElement, rotation: QuarterTurn, maxSide: number): HTMLCanvasElement {
  const { w, h } = rotatedSize(img.naturalWidth, img.naturalHeight, rotation)
  const scale = Math.min(1, maxSide / Math.max(1, w, h))
  const cw = Math.max(1, Math.round(w * scale))
  const ch = Math.max(1, Math.round(h * scale))
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  ctx.save()
  ctx.translate(cw / 2, ch / 2)
  ctx.rotate((rotation * Math.PI) / 180)
  ctx.scale(scale, scale)
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2)
  ctx.restore()
  return canvas
}

/**
 * 裁切 + 旋转 + 温和增强 + 降采样 + 重算 phash/清晰度/质检。
 * rect 为归一化坐标（相对旋转后的图），undefined 表示整图。
 */
export async function cropToPrepared(
  img: HTMLImageElement,
  rect: CropRect | undefined,
  rotation: QuarterTurn,
): Promise<PreparedImage> {
  const full = drawRotated(img, rotation)
  const r = rect ?? { x: 0, y: 0, w: 1, h: 1 }
  const sx = Math.round(Math.max(0, r.x) * full.width)
  const sy = Math.round(Math.max(0, r.y) * full.height)
  const sw = Math.max(8, Math.round(Math.min(1 - r.x, r.w) * full.width))
  const sh = Math.max(8, Math.round(Math.min(1 - r.y, r.h) * full.height))

  const cropped = document.createElement('canvas')
  cropped.width = sw
  cropped.height = sh
  cropped.getContext('2d', { willReadFrequently: true })!.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh)

  const scale = Math.min(1, LONG_EDGE / Math.max(sw, sh))
  const tw = Math.max(1, Math.round(sw * scale))
  const th = Math.max(1, Math.round(sh * scale))
  const out = document.createElement('canvas')
  out.width = tw
  out.height = th
  out.getContext('2d', { willReadFrequently: true })!.drawImage(cropped, 0, 0, tw, th)

  // 偏暗/发灰时自动温和增强；干净白纸扫描件自动跳过
  enhanceCanvas(out)

  const blob = await toBlob(out)
  return {
    blob,
    width: tw,
    height: th,
    url: URL.createObjectURL(blob),
    // phash / 清晰度 / 质检都基于最终裁剪结果，避免“裁完哈希还是原图”
    phash: computePhash(out),
    sharpness: Math.round(computeSharpness(out)),
    quality: analyzeCanvas(out),
    originalBytes: blob.size,
    name: 'crop.jpg',
  }
}

/** 客户端图片准备：不裁剪、不压缩、不旋转，只读取尺寸/感知哈希并原样上传 */

export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024
const HASH_SIZE = 8

export interface PreparedImage {
  /** 原图文件本体（不做任何重编码） */
  blob: Blob
  name: string
  url: string
  phash: string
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
  URL.revokeObjectURL(url)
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

/** 8×8 均值哈希 → 16 位十六进制（64bit，仅用于服务端去重提示，不改动图片） */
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

/** 原图直传：保留完整像素与原始文件，只生成预览 URL 与去重哈希 */
export async function prepareRawImage(file: File): Promise<PreparedImage> {
  const drawable = await loadDrawable(file)
  const { w, h } = sizeOf(drawable)
  if (!w || !h) throw new Error('无法读取图片尺寸')
  return {
    blob: file,
    name: file.name || 'capture.jpg',
    url: URL.createObjectURL(file),
    phash: computePhash(drawable),
  }
}

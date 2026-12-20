import { useCallback, useEffect, useRef, useState } from 'react'
import {
  analyzePhoto,
  cropToPrepared,
  detectContentRect,
  loadOriginal,
  PHOTO_ISSUE_TEXT,
  rotatedSize,
  type CropRect,
  type LoadedImage,
  type PhotoQuality,
  type PreparedImage,
  type QuarterTurn,
} from '../lib/image'
import { CameraIcon, CropIcon, ExpandIcon, FlipIcon, GalleryIcon, RotateLeftIcon, RotateRightIcon } from './Icons'
import { Spinner } from './ui'

const MIN = 0.12

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v))
}

/**
 * 拍题第二步：框选题目范围 + 旋转摆正 + 照片检查。
 * 进页自动套用智能框选；确认「识别这道题」后由流水线自动上传并识别。
 */
export function CropStep({
  file,
  isExam,
  onCancel,
  onConfirm,
  onReplace,
  busy,
}: {
  file: File
  isExam: boolean
  onCancel: () => void
  onConfirm: (prepared: PreparedImage) => void
  onReplace?: (file: File) => void
  busy?: boolean
}) {
  const [loaded, setLoaded] = useState<LoadedImage | null>(null)
  const [rotation, setRotation] = useState<QuarterTurn>(0)
  const [rect, setRect] = useState<CropRect>({ x: 0.08, y: 0.1, w: 0.84, h: 0.8 })
  const [detected, setDetected] = useState(false)
  const [quality, setQuality] = useState<PhotoQuality | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const galleryRef = useRef<HTMLInputElement>(null)
  const dragRef = useRef<{ mode: string; startX: number; startY: number; rect: CropRect } | null>(null)

  useEffect(() => {
    let alive = true
    setLoaded(null)
    setError(null)
    setRotation(0)
    setDetected(false)
    setQuality(null)
    loadOriginal(file)
      .then((l) => alive && setLoaded(l))
      .catch(() => alive && setError('无法读取这张图片，请重拍或换一张重试'))
    return () => {
      alive = false
    }
  }, [file])

  useEffect(() => {
    if (!loaded) return
    return () => URL.revokeObjectURL(loaded.url)
  }, [loaded])

  const size = loaded ? rotatedSize(loaded.width, loaded.height, rotation) : { w: 1, h: 1 }

  // 画布高度不超过 56vh，保证下方工具与主按钮在手机/桌面上都可见
  const [maxW, setMaxW] = useState(720)
  useEffect(() => {
    const calc = () => {
      const vh = window.innerHeight
      const aspect = size.w / Math.max(1, size.h)
      const avail = window.innerWidth < 768 ? window.innerWidth - 28 : window.innerWidth - 80
      setMaxW(Math.max(220, Math.min(avail, vh * 0.56 * aspect)))
    }
    calc()
    window.addEventListener('resize', calc)
    return () => window.removeEventListener('resize', calc)
  }, [size.w, size.h])

  // 照片变化或旋转后：自动套用智能框选结果
  useEffect(() => {
    if (!loaded) return
    const res = detectContentRect(loaded.img, rotation)
    setRect(res.rect)
    setDetected(res.detected)
  }, [loaded, rotation])

  // 框选区域变化时（防抖）重算照片体检
  useEffect(() => {
    if (!loaded) return
    let cancelled = false
    const t = setTimeout(() => {
      if (cancelled) return
      try {
        setQuality(analyzePhoto(loaded.img, rect, rotation))
      } catch {
        setQuality(null)
      }
    }, 140)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [loaded, rect, rotation])

  const onPointerDown = useCallback(
    (mode: string) => (e: React.PointerEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const box = stageRef.current?.getBoundingClientRect()
      if (!box) return
      dragRef.current = { mode, startX: e.clientX, startY: e.clientY, rect: { ...rect } }
      ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
    },
    [rect],
  )

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    const d = dragRef.current
    const box = stageRef.current?.getBoundingClientRect()
    if (!d || !box) return
    const dx = (e.clientX - d.startX) / box.width
    const dy = (e.clientY - d.startY) / box.height
    let { x, y, w, h } = d.rect
    if (d.mode === 'move') {
      x = clamp01(Math.min(1 - w, x + dx))
      y = clamp01(Math.min(1 - h, y + dy))
    } else {
      if (d.mode.includes('w')) {
        const nx = clamp01(Math.min(x + dx, x + w - MIN))
        w = w + (x - nx)
        x = nx
      }
      if (d.mode.includes('e')) w = Math.max(MIN, Math.min(1 - x, w + dx))
      if (d.mode.includes('n')) {
        const ny = clamp01(Math.min(y + dy, y + h - MIN))
        h = h + (y - ny)
        y = ny
      }
      if (d.mode.includes('s')) h = Math.max(MIN, Math.min(1 - y, h + dy))
    }
    setRect({ x, y, w, h })
  }, [])

  const onPointerUp = useCallback(() => {
    dragRef.current = null
  }, [])

  const applySmartCrop = useCallback(() => {
    if (!loaded) return
    const res = detectContentRect(loaded.img, rotation)
    setRect(res.rect)
    setDetected(res.detected)
  }, [loaded, rotation])

  function pickReplacement(f: File | undefined) {
    if (!f || !onReplace) return
    onReplace(f)
  }

  async function confirm() {
    if (!loaded) return
    setWorking(true)
    setError(null)
    try {
      const prepared = await cropToPrepared(loaded.img, rect, rotation)
      onConfirm(prepared)
    } catch (e) {
      setError(e instanceof Error ? e.message : '裁剪失败，请重试')
    } finally {
      setWorking(false)
    }
  }

  const disabled = working || busy || !loaded
  const pctW = Math.round(rect.w * 100)
  const pctH = Math.round(rect.h * 100)

  const sharpLabel =
    quality?.sharpnessLevel === 'ok' ? '清晰' : quality?.sharpnessLevel === 'fair' ? '一般' : '偏糊'
  const sharpClass = quality?.sharpnessLevel === 'ok' ? 'ok' : quality?.sharpnessLevel === 'fair' ? 'warn' : 'err'
  const lightLabel =
    quality?.brightnessLevel === 'ok'
      ? '亮度适中'
      : quality?.brightnessLevel === 'dim'
        ? '偏暗'
        : quality?.brightnessLevel === 'dark'
          ? '过暗'
          : '偏亮'
  const lightClass = quality?.brightnessLevel === 'ok' ? 'ok' : quality?.brightnessLevel === 'dim' ? 'warn' : 'err'
  const issues = quality?.issues ?? []

  return (
    <div className="crop-wrap">
      <div className="crop-bar">
        <span className="crop-tag">STEP 01b · 圈出题目</span>
        <span className="hint">只把题目和你的解答框进来，框外内容不会送去识别</span>
      </div>

      {error && <div className="crop-error">{error}</div>}

      <div className="crop-layout">
        <div className="crop-main">
          <div
            className="crop-stage"
            ref={stageRef}
            style={{ aspectRatio: `${size.w} / ${size.h}`, width: `min(100%, ${Math.round(maxW)}px)` }}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {loaded ? (
              <img
                className="crop-img"
                src={loaded.url}
                alt="待框选的原图"
                style={{ transform: `rotate(${rotation}deg)` }}
                draggable={false}
              />
            ) : (
              <div className="crop-loading">
                <Spinner /> 正在读取图片…
              </div>
            )}

            {loaded && (
              <>
                <div
                  className="crop-shade"
                  style={{
                    clipPath: `polygon(0 0, 100% 0, 100% 100%, 0 100%, 0 0,
                      ${rect.x * 100}% ${rect.y * 100}%, ${rect.x * 100}% ${(rect.y + rect.h) * 100}%,
                      ${(rect.x + rect.w) * 100}% ${(rect.y + rect.h) * 100}%, ${(rect.x + rect.w) * 100}% ${rect.y * 100}%,
                      ${rect.x * 100}% ${rect.y * 100}%)`,
                  }}
                />
                <div
                  className="crop-box"
                  style={{
                    left: `${rect.x * 100}%`,
                    top: `${rect.y * 100}%`,
                    width: `${rect.w * 100}%`,
                    height: `${rect.h * 100}%`,
                  }}
                  onPointerDown={onPointerDown('move')}
                >
                  <i className="crop-grid v1" />
                  <i className="crop-grid v2" />
                  <i className="crop-grid h1" />
                  <i className="crop-grid h2" />
                  <span className="crop-ratio">
                    {pctW}% × {pctH}%
                  </span>
                  <span className="crop-handle nw" onPointerDown={onPointerDown('nw')} />
                  <span className="crop-handle ne" onPointerDown={onPointerDown('ne')} />
                  <span className="crop-handle sw" onPointerDown={onPointerDown('sw')} />
                  <span className="crop-handle se" onPointerDown={onPointerDown('se')} />
                </div>
              </>
            )}
          </div>

          <div className="crop-tools" role="toolbar" aria-label="框选工具">
            <button
              className="btn btn-sm"
              onClick={() => setRotation(((rotation + 270) % 360) as QuarterTurn)}
              disabled={disabled}
            >
              <RotateLeftIcon size={16} /> 左转 90°
            </button>
            <button
              className="btn btn-sm"
              onClick={() => setRotation(((rotation + 90) % 360) as QuarterTurn)}
              disabled={disabled}
            >
              <RotateRightIcon size={16} /> 右转 90°
            </button>
            <button
              className="btn btn-sm"
              onClick={() => setRotation(((rotation + 180) % 360) as QuarterTurn)}
              disabled={disabled}
            >
              <FlipIcon size={16} /> 转 180°
            </button>
            <button className="btn btn-sm" onClick={applySmartCrop} disabled={disabled}>
              <CropIcon size={16} /> 智能框选
            </button>
            <button className="btn btn-sm" onClick={() => setRect({ x: 0, y: 0, w: 1, h: 1 })} disabled={disabled}>
              <ExpandIcon size={16} /> 整张
            </button>
            <span className="hint crop-degree">{isExam ? `真题标记 · ${rotation}°` : `当前 ${rotation}°`}</span>
          </div>

          <div className="crop-cta">
            <button className="btn btn-primary btn-lg btn-block" onClick={() => void confirm()} disabled={disabled}>
              {working || busy ? <Spinner /> : null}
              {working || busy ? '正在处理照片…' : '识别这道题'}
            </button>
            <div className="hint crop-cta-hint">确认后自动上传并识别，不再多停一页</div>
            <div className="crop-retake-row">
              <button
                className="btn btn-sm"
                onClick={() => cameraRef.current?.click()}
                disabled={disabled}
              >
                <CameraIcon size={16} /> 重拍
              </button>
              <button
                className="btn btn-sm"
                onClick={() => galleryRef.current?.click()}
                disabled={disabled}
              >
                <GalleryIcon size={16} /> 换一张
              </button>
              <button className="btn btn-sm btn-ghost" onClick={onCancel} disabled={working}>
                取消
              </button>
              <input
                ref={cameraRef}
                type="file"
                accept="image/*"
                capture="environment"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  pickReplacement(f)
                  e.target.value = ''
                }}
              />
              <input
                ref={galleryRef}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  pickReplacement(f)
                  e.target.value = ''
                }}
              />
            </div>
          </div>
        </div>

        <aside className="crop-side">
          <div className="crop-detect">
            {detected
              ? `已自动找到纸张范围（约占画面 ${pctW}% × ${pctH}%），可直接识别或拖动四角微调。`
              : '未检测到明显纸边，已按整张预留安全边，可拖动四角微调。'}
          </div>

          <div className="photo-quality">
            <div className="field-label">照片检查</div>
            <div className="quality-chips">
              <span className={`q-chip q-${sharpClass}`}>清晰度 · {quality ? sharpLabel : '检测中'}</span>
              <span className={`q-chip q-${lightClass}`}>亮度 · {quality ? lightLabel : '检测中'}</span>
              {quality && quality.contrastLevel !== 'ok' && (
                <span className="q-chip q-warn">对比度 · {quality.contrastLevel === 'low' ? '偏弱' : '一般'}</span>
              )}
              {quality && quality.resolutionLevel !== 'ok' && <span className="q-chip q-warn">分辨率 · 偏低</span>}
            </div>

            {quality && issues.length === 0 && (
              <div className="q-tip q-tip-ok">照片清晰，可以直接识别。</div>
            )}
            {quality && issues.length > 0 && (
              <>
                <ul className="q-issues">
                  {issues.slice(0, 2).map((code) => (
                    <li key={code}>{PHOTO_ISSUE_TEXT[code]}</li>
                  ))}
                </ul>
                <div className="hint">仍可继续：偏暗或发灰的照片会自动温和增强，不会改变笔画形状。</div>
              </>
            )}
            <ul className="crop-tips">
              <li>拍全题目和你的解答，别裁掉关键步骤</li>
              <li>正对纸面、避开阴影和反光</li>
              <li>旋转后会自动重新框选纸张范围</li>
            </ul>
          </div>
        </aside>
      </div>
    </div>
  )
}

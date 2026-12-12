import { useCallback, useEffect, useRef, useState } from 'react'
import { cropToPrepared, loadOriginal, rotatedSize, type CropRect, type LoadedImage, type PreparedImage, type QuarterTurn } from '../lib/image'
import { Spinner } from './ui'

const MIN = 0.12

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v))
}

/** 拍摄页第二步：框选题目范围 + 旋转摆正。确认后才会上传与识别。 */
export function CropStep({
  file,
  isExam,
  onCancel,
  onConfirm,
  busy,
}: {
  file: File
  isExam: boolean
  onCancel: () => void
  onConfirm: (prepared: PreparedImage) => void
  busy?: boolean
}) {
  const [loaded, setLoaded] = useState<LoadedImage | null>(null)
  const [rotation, setRotation] = useState<QuarterTurn>(0)
  const [rect, setRect] = useState<CropRect>({ x: 0.08, y: 0.1, w: 0.84, h: 0.8 })
  const [error, setError] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ mode: string; startX: number; startY: number; rect: CropRect } | null>(null)

  useEffect(() => {
    let alive = true
    loadOriginal(file)
      .then((l) => alive && setLoaded(l))
      .catch(() => alive && setError('无法读取这张图片，请换一张重试'))
    return () => {
      alive = false
    }
  }, [file])

  useEffect(() => {
    if (!loaded) return
    return () => URL.revokeObjectURL(loaded.url)
  }, [loaded])

  const size = loaded ? rotatedSize(loaded.width, loaded.height, rotation) : { w: 1, h: 1 }
  // 画布高度不超过 58vh，保证下方按钮在手机/桌面上都可见；宽度按比例算，坐标映射仍是精确的
  const [maxW, setMaxW] = useState(720)
  useEffect(() => {
    const calc = () => {
      const vh = window.innerHeight
      const aspect = size.w / Math.max(1, size.h)
      setMaxW(Math.min(window.innerWidth - 80, vh * 0.58 * aspect))
    }
    calc()
    window.addEventListener('resize', calc)
    return () => window.removeEventListener('resize', calc)
  }, [size.w, size.h])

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

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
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
    },
    [],
  )

  const onPointerUp = useCallback(() => {
    dragRef.current = null
  }, [])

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

  return (
    <div className="crop-wrap">
      <div className="crop-bar">
        <span className="crop-tag">框选题目</span>
        <span className="hint">只把题目和你的解答框进来，框外内容不会送去识别</span>
      </div>

      {error && <div className="crop-error">{error}</div>}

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
              <span className="crop-handle nw" onPointerDown={onPointerDown('nw')} />
              <span className="crop-handle ne" onPointerDown={onPointerDown('ne')} />
              <span className="crop-handle sw" onPointerDown={onPointerDown('sw')} />
              <span className="crop-handle se" onPointerDown={onPointerDown('se')} />
            </div>
          </>
        )}
      </div>

      <div className="crop-actions">
        <button className="btn btn-sm" onClick={() => setRotation(((rotation + 270) % 360) as QuarterTurn)} disabled={disabled}>
          ↺ 左转 90°
        </button>
        <button className="btn btn-sm" onClick={() => setRotation(((rotation + 90) % 360) as QuarterTurn)} disabled={disabled}>
          ↻ 右转 90°
        </button>
        <button className="btn btn-sm" onClick={() => setRotation(((rotation + 180) % 360) as QuarterTurn)} disabled={disabled}>
          ⇵ 转 180°
        </button>
        <button className="btn btn-sm" onClick={() => setRect({ x: 0, y: 0, w: 1, h: 1 })} disabled={disabled}>
          全选
        </button>
        <span className="hint" style={{ marginLeft: 'auto' }}>
          {isExam ? '真题标记：仅记录来源' : `当前 ${rotation}°`}
        </span>
        <button className="btn" onClick={onCancel} disabled={disabled}>
          取消
        </button>
        <button className="btn btn-primary" onClick={() => void confirm()} disabled={disabled}>
          {working || busy ? <Spinner /> : null}
          {working || busy ? '处理中…' : '就用这块'}
        </button>
      </div>
    </div>
  )
}

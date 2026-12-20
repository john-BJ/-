import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { MAX_UPLOAD_BYTES, prepareRawImage } from '../lib/image'
import { Badge, Banner, PanelHead, Spinner } from '../components/ui'
import { Modal } from '../components/Modal'
import { RichText } from '../components/Tex'
import { CameraCapture, canLiveCapture } from '../features/capture/CameraCapture'

interface Round {
  round_id: string
  idx: number
  q_text: string
  q_template_id: string | null
  a_text: string | null
  input_mode: string | null
  image_id?: string | null
  round_kind: 'ask' | 'reask'
  probe_type: string | null
  jargon_flag: boolean
  score: any
  verdict: string | null
  effective_verdict: string | null
  gap: string | null
}

interface FeynmanContext {
  stem: string
  image_id: string | null
}

const VERDICT_TEXT: Record<string, string> = {
  mastered: '讲清楚了',
  partial: '还差一点',
  not_mastered: '没讲清',
  uncertain: '低置信，未判定',
}

export function FeynmanView({ gradeTaskId, onBack }: { gradeTaskId: string; onBack: () => void }) {
  const [view, setView] = useState<any>(null)
  const [answer, setAnswer] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [asrBusy, setAsrBusy] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])

  // V0.9.0：复做过程拍照上传（仅存档对照，不参与本轮评分）
  const [photoId, setPhotoId] = useState<string | null>(null)
  const [photoBusy, setPhotoBusy] = useState(false)
  const [photoError, setPhotoError] = useState<string | null>(null)
  const [cameraOpen, setCameraOpen] = useState(false)
  const [liveOk] = useState(() => canLiveCapture())
  const fileRef = useRef<HTMLInputElement>(null)
  const [zoom, setZoom] = useState<{ url: string; title: string } | null>(null)

  const [loading, setLoading] = useState(true)

  /**
   * 进入页面先看历史：已完成会话直接展示结论，不新建（BUG-18）。
   * force=true 才显式新建一次检验。
   */
  async function load(force = false) {
    setLoading(true)
    setError(null)
    try {
      if (!force) {
        const history = await api.feynmanByGrade(gradeTaskId)
        if (history?.latest) {
          setView(history.latest)
          return
        }
      }
      const v = await api.feynmanStart(gradeTaskId)
      setView(v)
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法开始费曼检验')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gradeTaskId])

  async function submit() {
    if (!view?.session || !answer.trim()) return
    setBusy(true)
    setError(null)
    try {
      const res = await api.feynmanAnswer(view.session.session_id, answer.trim(), 'text', photoId)
      setView(res)
      setAnswer('')
      setPhotoId(null)
      setPhotoError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败')
    } finally {
      setBusy(false)
    }
  }

  async function handlePhoto(file: File) {
    if (photoBusy) return
    setPhotoError(null)
    if (file.size > MAX_UPLOAD_BYTES) {
      setPhotoError('照片超过 12MB，请换一张更小的原图后再上传')
      return
    }
    setPhotoBusy(true)
    let objectUrl: string | null = null
    try {
      const prepared = await prepareRawImage(file)
      objectUrl = prepared.url
      const meta = await api.upload(prepared.blob, prepared.name, {
        sampleId: null,
        phash: prepared.phash,
        isExam: false,
      })
      setPhotoId(meta.image_id)
    } catch (e) {
      setPhotoError(e instanceof Error ? e.message : '照片上传失败，请重试')
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      setPhotoBusy(false)
    }
  }

  async function startRecording() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const recorder = new MediaRecorder(stream)
      chunksRef.current = []
      recorder.ondataavailable = (e) => e.data.size && chunksRef.current.push(e.data)
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        setRecording(false)
        if (!blob.size) return
        setAsrBusy(true)
        try {
          const r = await api.asr(blob, 'answer.webm')
          setAnswer((prev) => (prev ? `${prev}\n${r.text}` : r.text))
        } catch (e) {
          setError(e instanceof Error ? e.message : '语音转写失败')
        } finally {
          setAsrBusy(false)
        }
      }
      recorder.start()
      setRecording(true)
      setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop()
      }, 60000)
    } catch {
      setError('无法访问麦克风：请检查浏览器权限，或直接打字')
    }
  }

  const rounds: Round[] = view?.rounds ?? []
  const current: Round | null = view?.current ?? null
  const finished = Boolean(view?.finished)
  const session = view?.session
  const ctx: FeynmanContext | undefined = view?.context

  const zoomIn = (title: string) => (url: string) => setZoom({ url, title })

  return (
    <div className="panel feynman-panel">
      <div className="spread" style={{ marginBottom: 8 }}>
        <PanelHead
          eyebrow="Feynman"
          title="费曼学习·讲解"
          sub="用大白话把出错的那一步讲清楚；系统只在后台核对要点，不展示追问原文"
        />
        <button className="btn btn-sm" onClick={onBack}>
          返回详情
        </button>
      </div>

      <Banner tone="info">
        {view?.plan_note ?? '固定 2 轮：第 1 轮你自己讲这一步，第 2 轮针对同一个点补漏重讲。'}
        {session?.template_version && <span className="mono"> · {session.template_version}</span>}
      </Banner>

      {view && (
        <section className="feynman-origin" aria-label="原题">
          <div className="origin-head">
            <span className="eyebrow">原题</span>
            <span className="hint">先对照原题和你的复做过程，再讲清出错的那一步</span>
          </div>
          <div className="origin-body">
            <div className="origin-stem">
              <RichText text={ctx?.stem?.trim() ? ctx.stem : '（未记录题干）'} />
            </div>
            {ctx?.image_id && (
              <SignedImage imageId={ctx.image_id} alt="原题图片" className="origin-photo" onZoom={zoomIn('原题图片')} />
            )}
          </div>
        </section>
      )}

      {error && <Banner tone="err">{error}</Banner>}

      {loading && !view && (
        <div className="hint">
          <Spinner /> 正在准备…
        </div>
      )}

      <div className="chat">
        {rounds.map((r) => (
          <div key={r.round_id} className="chat-round">
            <div className="round-tag">
              {r.round_kind === 'ask' ? `第 ${r.idx} 轮 · 费曼学习·讲解` : `第 ${r.idx} 轮 · 换个说法重讲`}
              {r.probe_type && <Badge tone="neutral">{probeLabel(r.probe_type)}</Badge>}
              {r.jargon_flag && <Badge tone="warn">用术语代替了解释</Badge>}
            </div>

            <div className="bubble bubble-student">
              <div className="bubble-name">本轮要求</div>
              <div className="bubble-text">{roundPrompt(r)}</div>
            </div>

            {r.a_text ? (
              <div className="bubble bubble-me">
                <div className="bubble-name">我</div>
                <div className="bubble-text">{r.a_text}</div>
                {r.image_id && (
                  <SignedImage
                    imageId={r.image_id}
                    alt={`第 ${r.idx} 轮复做过程`}
                    className="round-photo"
                    onZoom={zoomIn(`第 ${r.idx} 轮 · 复做过程`)}
                  />
                )}
                {r.score && (
                  <div className="score-grid">
                    {[
                      ['概念', r.score.concept],
                      ['条件', r.score.condition],
                      ['因果', r.score.causality],
                      ['完整', r.score.completeness],
                    ].map(([k, v]) => (
                      <span key={k as string} className="score-cell">
                        {k} <b>{v}</b>
                      </span>
                    ))}
                    <Badge tone={r.effective_verdict === 'mastered' ? 'ok' : r.effective_verdict === 'partial' ? 'warn' : 'err'}>
                      {VERDICT_TEXT[r.effective_verdict ?? ''] ?? '未判定'}
                    </Badge>
                  </div>
                )}
                {r.gap && <div className="bubble-gap">还没讲透：{r.gap}</div>}
              </div>
            ) : (
              <div className="answer-box">
                <textarea
                  className="field"
                  rows={4}
                  value={answer}
                  placeholder="用你自己的话讲：这一步为什么这么做？依据哪个条件？容易错在哪？"
                  onChange={(e) => setAnswer(e.target.value)}
                />
                {(photoId || photoBusy || photoError) && (
                  <div className="answer-photo-row">
                    {photoId && (
                      <SignedImage
                        imageId={photoId}
                        alt="复做过程照片"
                        className="answer-photo"
                        onZoom={zoomIn('复做过程照片')}
                      />
                    )}
                    {photoBusy && (
                      <span className="hint">
                        <Spinner /> 照片上传中…
                      </span>
                    )}
                    {photoId && (
                      <button type="button" className="btn btn-sm" onClick={() => setPhotoId(null)} disabled={busy}>
                        移除照片
                      </button>
                    )}
                    {photoError && (
                      <span className="hint" style={{ color: 'var(--err)' }}>
                        {photoError}
                      </span>
                    )}
                  </div>
                )}
                <div className="row" style={{ flexWrap: 'wrap' }}>
                  <button className="btn btn-primary" onClick={() => void submit()} disabled={busy || !answer.trim()}>
                    {busy ? <Spinner /> : null}
                    {busy ? '评分中…' : '发送讲解'}
                  </button>
                  <button className="btn" onClick={() => void startRecording()} disabled={recording || asrBusy}>
                    {recording ? '录音中，再点停止' : asrBusy ? '转写中…' : '🎙 语音作答'}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => fileRef.current?.click()}
                    disabled={photoBusy || busy}
                  >
                    {photoBusy ? '上传中…' : '📷 拍照上传复做过程'}
                  </button>
                  {liveOk && (
                    <button type="button" className="link-btn" onClick={() => setCameraOpen(true)} disabled={busy}>
                      页内取景
                    </button>
                  )}
                  <span className="hint">录音单段 ≤60s；复做照片仅存档对照，不参与评分</span>
                </div>
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void handlePhoto(f)
                    e.target.value = ''
                  }}
                />
              </div>
            )}
          </div>
        ))}
      </div>

      {finished && session && (
        <div className={`feynman-result${session.state === 'mastered' ? ' ok' : ''}`}>
          <h3>{session.state === 'mastered' ? '讲清楚了' : '还没讲清，等你回来再补'}</h3>
          <div className="row">
            <Badge tone={session.state === 'mastered' ? 'ok' : 'warn'}>
              {session.state === 'mastered' ? '已掌握' : '待加强'}
            </Badge>
            {session.patched && <Badge tone="ok">第 1 轮没讲清 → 第 2 轮补上了</Badge>}
            {session.memorized_recitation && <Badge tone="warn">疑似记忆复述</Badge>}
            {session.mastery_probability != null && (
              <span className="hint">掌握概率 {Math.round(session.mastery_probability * 100)}%</span>
            )}
          </div>
          <div className="hint" style={{ marginTop: 8 }}>
            只有第 2 轮的结论会写回掌握态；低置信时不做判定，也不会被算成“没掌握”。
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn" onClick={onBack}>
              回台账
            </button>
            <button className="btn btn-primary" onClick={() => void load(true)}>
              再检验一次
            </button>
          </div>
        </div>
      )}

      {!finished && current && (
        <div className="hint" style={{ marginTop: 12 }}>
          提示：用大白话讲，别用「单调性」这类词；系统会在后台核对错误点、关键思路与难点，不给提示。
        </div>
      )}

      <CameraCapture
        open={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onUse={(file) => {
          setCameraOpen(false)
          void handlePhoto(file)
        }}
      />

      <Modal open={Boolean(zoom)} title={zoom?.title ?? '查看图片'} onClose={() => setZoom(null)} width={860}>
        {zoom && <img className="photo-zoom-img" src={zoom.url} alt={zoom.title} />}
      </Modal>
    </div>
  )
}

/** 签名图片：按 image_id 取短链后展示；失败/加载中给出明确占位 */
function SignedImage({
  imageId,
  alt,
  className,
  onZoom,
}: {
  imageId: string
  alt: string
  className?: string
  onZoom?: (url: string) => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    setUrl(null)
    setFailed(false)
    api
      .signImage(imageId)
      .then((r) => {
        if (alive) setUrl(r.url)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [imageId])

  if (failed) return <div className="photo-failed hint">图片加载失败</div>
  if (!url) {
    return (
      <div className="photo-loading hint">
        <Spinner /> 图片加载中…
      </div>
    )
  }
  return (
    <button
      type="button"
      className={`signed-photo${className ? ` ${className}` : ''}`}
      onClick={() => onZoom?.(url)}
      title="点击查看大图"
    >
      <img src={url} alt={alt} />
    </button>
  )
}

/** 追问原文只存台账、不对用户展示：界面统一用固定要求文案 */
function roundPrompt(r: Round): string {
  return r.round_kind === 'ask'
    ? '用你自己的话讲清这道题里你出错的那一步：为什么这么做、依赖哪个条件、容易错在哪。'
    : '刚才那一点还没讲透，换个说法再讲一遍：先说条件和因果，再给结论，别用术语代替解释。'
}

function probeLabel(p: string): string {
  return { counterexample: '反例', boundary: '边界', causality: '因果', transfer: '迁移' }[p] ?? p
}

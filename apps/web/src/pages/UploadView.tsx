import { useRef, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { assetUrl } from '../lib/api'
import { Badge, Banner, Spinner } from '../components/ui'
import { CameraCapture, canLiveCapture } from '../features/capture/CameraCapture'
import { CropStep } from '../components/CropStep'
import {
  ArrowRightIcon,
  CameraIcon,
  CheckIcon,
  GalleryIcon,
  ReloadIcon,
} from '../components/Icons'

const TIPS = [
  { title: '拍全题目和你的解答', desc: '题干、选项和你的每一步都留在框内' },
  { title: '正对纸面，避开阴影', desc: '别让手或手机挡住公式，尽量避开反光' },
  { title: '自动裁切与摆正', desc: '旋转后会自动重新框选，照片偏暗发灰会自动增强' },
]

export function UploadView({ flow }: { flow: FlowApi }) {
  const { state } = flow
  const cameraRef = useRef<HTMLInputElement>(null)
  const galleryRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [liveOpen, setLiveOpen] = useState(false)
  const [liveOk] = useState(canLiveCapture)

  // 选好图先框选：自动框出纸张范围 + 旋转摆正，确认后自动上传并识别
  if (state.pendingCrop) {
    return (
      <section className="panel crop-panel">
        <CropStep
          file={state.pendingCrop.file}
          isExam={state.pendingCrop.isExam}
          busy={state.uploading}
          onCancel={flow.cancelCrop}
          onReplace={(f) => flow.replacePendingCrop(f, state.pendingCrop?.isExam ?? state.isExam)}
          onConfirm={(prepared) => void flow.applyCrop(prepared)}
        />
      </section>
    )
  }

  // 上传或识别失败：照片与已上传结果保留，一键「重新上传并识别 / 重新识别」
  const recovering = Boolean(state.prepared) && (Boolean(state.error) || Boolean(state.uploadMeta))

  return (
    <div className="upload-page">
      <header className="upload-hero">
        <div className="eyebrow">STEP 01 · 拍题录入</div>
        <h1>拍下这道错题，剩下的交给它</h1>
        <p className="hint">
          选一张含题目和解答的照片 → 自动圈出纸张范围 → 识别题干、公式与手写步骤 → 由你确认后进入批改。
        </p>
      </header>

      <div className="upload-grid">
        <section className="panel upload-panel">
          {state.error && (
            <Banner tone="err">
              <strong>{state.error.title}</strong>
              {state.error.detail && <div style={{ marginTop: 2 }}>{state.error.detail}</div>}
              {state.error.hint && (
                <div className="hint" style={{ marginTop: 4 }}>
                  {state.error.hint}
                </div>
              )}
            </Banner>
          )}

          {recovering && state.prepared ? (
            <div className="recover-card">
              <div className="recover-thumb">
                <img src={state.prepared.url} alt="待重试的照片预览" />
              </div>
              <div className="recover-body">
                <div className="recover-title">
                  {state.uploadMeta ? '识别没有完成，照片已保留' : '上传没有完成，照片已保留'}
                </div>
                <div className="hint">
                  {state.uploadMeta
                    ? '可直接「重新识别」，已上传的照片不会重复上传。'
                    : '可直接「重新上传并识别」，不需要重新拍题或重新框选。'}
                </div>
                <div className="row" style={{ marginTop: 10, flexWrap: 'wrap' }}>
                  <button
                    className="btn btn-primary"
                    onClick={() => void flow.retryPipeline()}
                    disabled={state.uploading}
                  >
                    {state.uploading ? <Spinner /> : <ReloadIcon size={16} />}
                    {state.uploadMeta ? '重新识别' : '重新上传并识别'}
                  </button>
                  <button className="btn" onClick={flow.reset}>
                    换一张
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div
                className={`dropzone${dragging ? ' dragging' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragging(true)
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragging(false)
                  const f = e.dataTransfer.files?.[0]
                  if (f) void flow.pickFile(f, state.isExam)
                }}
              >
                <div className="entry-grid">
                  <button
                    className="entry-card entry-primary"
                    onClick={() => cameraRef.current?.click()}
                  >
                    <span className="entry-icon">
                      <CameraIcon size={24} />
                    </span>
                    <span className="entry-text">
                      <strong>拍照录入</strong>
                      <small>打开相机，拍下题目与你的解答</small>
                    </span>
                    <ArrowRightIcon size={20} />
                  </button>
                  <button
                    className="entry-card entry-secondary"
                    onClick={() => galleryRef.current?.click()}
                  >
                    <span className="entry-icon">
                      <GalleryIcon size={24} />
                    </span>
                    <span className="entry-text">
                      <strong>从相册选择</strong>
                      <small>相册照片、截图或作业</small>
                    </span>
                    <ArrowRightIcon size={20} />
                  </button>
                </div>

                <div className="drag-hint">
                  桌面端可直接把图片拖到这里 · JPG / PNG / WebP · 单张 ≤ 12MB
                  {liveOk && (
                    <>
                      {' · '}
                      <button className="link-btn" type="button" onClick={() => setLiveOpen(true)}>
                        页内取景
                      </button>
                    </>
                  )}
                </div>

                <input
                  ref={cameraRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    if (f) void flow.pickFile(f, state.isExam)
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
                    if (f) void flow.pickFile(f, state.isExam)
                    e.target.value = ''
                  }}
                />
              </div>

              <div className="exam-row">
                <label className="exam-pill">
                  <input
                    type="checkbox"
                    checked={state.isExam}
                    onChange={(e) => flow.setExamFlag(e.target.checked)}
                  />
                  <span className="exam-pill-dot" aria-hidden="true" />
                  <span>
                    本题来自 <strong>真题 / 考试原卷</strong>
                  </span>
                </label>
                <span className="hint">
                  仅作来源标记；图片与识别文本会交给模型服务处理，用于和题库比对。
                </span>
              </div>

              <ul className="upload-tips">
                {TIPS.map((t) => (
                  <li key={t.title}>
                    <span className="tip-check">
                      <CheckIcon size={14} />
                    </span>
                    <span>
                      <strong>{t.title}</strong>
                      <span className="hint"> · {t.desc}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <section className="panel sample-panel">
          <div className="sample-head">
            <div>
              <div className="eyebrow">SAMPLE</div>
              <h2>没有现成的题？用样本试一遍</h2>
            </div>
            <Badge tone="neutral">{state.meta?.samples.length ?? 0} 张</Badge>
          </div>
          <div className="hint" style={{ marginBottom: 10 }}>
            点一张样本会自动上传并识别，直接跳到确认页。
          </div>
          {state.meta?.is_mock && (
            <Banner tone="info">
              演示模式：识别结果来自标注样本。配置模型密钥后自动切到真实模型。
            </Banner>
          )}
          <div className="sample-grid compact">
            {state.meta?.samples.map((s, i) => (
              <button
                key={s.sample_id}
                className="sample-card"
                disabled={state.uploading}
                onClick={() => void flow.pickSample(s.sample_id, assetUrl(s.image_url), state.isExam)}
              >
                <span className="sample-idx">{i + 1}</span>
                <div className="thumb">
                  <img src={assetUrl(s.image_url)} alt={s.title} loading="lazy" />
                </div>
                <div className="meta">
                  <span className="name">{s.title}</span>
                  <span className="tag">{s.tag}</span>
                </div>
              </button>
            ))}
            {!state.meta && <div className="hint">正在加载样本…</div>}
          </div>
        </section>
      </div>

      <CameraCapture
        open={liveOpen}
        onClose={() => setLiveOpen(false)}
        onUse={(f) => {
          setLiveOpen(false)
          void flow.pickFile(f, state.isExam)
        }}
      />
    </div>
  )
}

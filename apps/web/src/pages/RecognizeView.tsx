import { useEffect, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { CheckIcon } from '../components/Icons'
import { Spinner } from '../components/ui'

/** 识别阶段（与后端 stage 文案并行；仅作节奏展示，不影响业务判定） */
const STAGES = [
  { label: '印刷体与手写同时识别', at: 18, note: '两条通道并行起跑，互不等待' },
  { label: '手写识别与全量转写', at: 45, note: '先转写学生全部书写，不预先合并步骤' },
  { label: '官方解答检索（后台）', at: 62, note: '权威题库按优先级：学科网 / 菁优网 / 组卷网等' },
  { label: '按学生逻辑分步', at: 78, note: '按书写逻辑合并为若干步' },
  { label: '双通道互校', at: 86, note: '逐字符 / 逐公式 / 逐切片比对' },
  { label: '整理确认页', at: 96, note: '标注待核对项与冲突' },
]

const TIPS = [
  '拍题时把题干和你的解答放在同一张框里，框外内容不会被识别。',
  '公式里的上标、下标和负号最容易认错，下一步可以逐条改。',
  '选择题和填空题会直接给出答案与解析，不进入步骤确认。',
  '识别通常需要十几秒，页面会自动进入下一步，无需重复点击。',
]

export function RecognizeView({ flow }: { flow: FlowApi }) {
  const { state } = flow
  const [elapsed, setElapsed] = useState(0)
  const [tipIdx, setTipIdx] = useState(0)

  useEffect(() => {
    const t = setInterval(() => setElapsed((v) => v + 1), 1000)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    const t = setInterval(() => setTipIdx((v) => (v + 1) % TIPS.length), 4200)
    return () => clearInterval(t)
  }, [])

  const uploaded = Boolean(state.uploadMeta)
  const uploading = state.uploading && !state.uploadMeta
  const task = state.task
  const succeeded = task?.status === 'succeeded'
  const taskProgress = task?.progress ?? 0

  let percent: number
  if (!uploaded) percent = Math.max(2, Math.min(24, Math.round((state.uploadPct || 0) * 0.24)))
  else if (succeeded) percent = 95
  else percent = Math.min(95, 26 + Math.round(taskProgress * 0.66))

  const title = !uploaded ? '正在上传并优化照片' : succeeded ? '正在整理确认页' : '正在识别题目与手写步骤'
  const statusLine = uploading
    ? `正在上传并优化照片${state.uploadPct ? ` · ${Math.round(state.uploadPct)}%` : ''}`
    : !uploaded
      ? '正在上传并优化照片'
      : !task
        ? '照片已上传，正在等待服务端识别…'
        : state.stageText || '正在识别题干与公式'

  return (
    <div className="panel progress-wrap" aria-live="polite">
      <div className="recognize-grid">
        <div className="scan-art" aria-hidden="true">
          <div className="scan-sheet">
            <i className="scan-line" />
            <i className="line w82" />
            <i className="line w64" />
            <i className="line w90" />
            <i className="line w56" />
            <i className="line w74" />
          </div>
          <span className="scan-badge b1">印刷体 · 题目</span>
          <span className="scan-badge b2">手写 · 步骤</span>
        </div>

        <div className="recognize-info">
          <div className="eyebrow">识别中 · 请稍候</div>
          <h2>{title}</h2>
          <p className="recognize-status">
            {statusLine} · 已用时 {elapsed}s
          </p>
          {uploaded && task && !succeeded && task.status === 'running' && elapsed >= 45 && (
            <p className="hint" role="status">
              模型仍在处理这张照片（复杂手写题通常需要 1–2 分钟），请勿关闭页面；超时会提示重试并保留照片。
            </p>
          )}

          <div
            className="bar"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            aria-label="识别进度"
          >
            <i style={{ width: `${percent}%` }} />
          </div>
          <div className="spread">
            <span className="hint">
              <Spinner /> {task ? '长任务异步执行，页面会自动更新' : '上传完成后自动开始识别'}
            </span>
            <span className="mono">{percent}%</span>
          </div>

          <div className="stage-list">
            <div className={`stage-item${uploaded ? ' done' : ' active'}`}>
              <span className="tick">{uploaded ? <CheckIcon size={15} /> : '·'}</span>
              <span style={{ flex: 1 }}>上传并优化照片</span>
              <span className="hint">校正方向、裁掉框外内容、压到合适尺寸</span>
            </div>
            {STAGES.map((s, i) => {
              const prevAt = i > 0 ? STAGES[i - 1].at : 0
              const done = uploaded && (succeeded ? i < STAGES.length - 1 : taskProgress >= s.at)
              const active =
                uploaded && !done && (succeeded ? i === STAGES.length - 1 : !task || taskProgress >= prevAt)
              return (
                <div key={s.label} className={`stage-item${done ? ' done' : active ? ' active' : ''}`}>
                  <span className="tick">{done ? <CheckIcon size={15} /> : active ? <Spinner /> : ''}</span>
                  <span style={{ flex: 1 }}>{s.label}</span>
                  <span className="hint">{s.note}</span>
                </div>
              )
            })}
          </div>

          <div className="recognize-tip" key={tipIdx}>
            <span className="tip-label">小贴士</span>
            {TIPS[tipIdx]}
          </div>

          <div className="recognize-actions">
            <button className="btn" onClick={flow.reset}>
              取消，返回重选
            </button>
            <span className="hint">
              {state.redoOf ? '这是复做：识别后只按节点判题，不再首次批改。' : '识别结果不会直接生效，下一步需要你逐条确认。'}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}

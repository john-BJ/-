import { useEffect, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { Spinner } from '../components/ui'

const STAGES = [
  { label: 'OCR 与 AI 同时识别', at: 18, note: '两条通道并行起跑，互不等待' },
  { label: '手写识别与全量转写 · GLM-5.3-Flash', at: 45, note: '先转写学生全部书写，不预先合并步骤' },
  { label: '官方解答检索（后台）', at: 62, note: '权威题库按优先级：学科网 / 菁优网 / 组卷网等' },
  { label: '按学生逻辑分步', at: 78, note: '按书写逻辑合并为若干步' },
  { label: '双通道互校', at: 86, note: '逐字符 / 逐公式 / 逐切片比对' },
  { label: '整理确认页', at: 96, note: '标注冲突与低置信' },
]

export function RecognizeView({ flow }: { flow: FlowApi }) {
  const { state } = flow
  const progress = state.task?.progress ?? 2
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const t = setInterval(() => setElapsed((v) => v + 1), 1000)
    return () => clearInterval(t)
  }, [])

  return (
    <div className="panel progress-wrap">
      <div className="progress-hero">
        <div className="eyebrow">Recognizing</div>
        <h2>双通道识别中</h2>
        <p>
          {state.stageText || '正在提交任务'} · 已用时 {elapsed}s
        </p>
      </div>

      <div className="bar">
        <i style={{ width: `${progress}%` }} />
      </div>
      <div className="spread">
        <span className="hint">
          <Spinner /> 长任务异步执行，页面会自动更新，不需要等待
        </span>
        <span className="mono">{progress}%</span>
      </div>

      <div className="stage-list">
        {STAGES.map((s, i) => {
          const done = progress >= s.at
          const active = !done && (i === 0 || progress >= STAGES[i - 1].at)
          return (
            <div key={s.label} className={`stage-item${done ? ' done' : active ? ' active' : ''}`}>
              <span className="tick">{done ? '✓' : active ? '·' : ''}</span>
              <span style={{ flex: 1 }}>{s.label}</span>
              <span className="hint">{s.note}</span>
            </div>
          )
        })}
      </div>

      <div className="divider" />
      <div className="hint">
        识别结果不会直接生效：下一步需要你逐条确认，才产生下游唯一可信的 ConfirmedSolution。
      </div>
    </div>
  )
}

import { useEffect, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { Spinner } from '../components/ui'

export function RecognizeView({ flow }: { flow: FlowApi }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setElapsed(value => value + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return <div className="panel progress-wrap">
    <div className="progress-hero">
      <div className="eyebrow">Recognizing</div>
      <h2>双通道识别中</h2>
      <p>正在识别题干、公式与手写步骤 · 已用时 {elapsed}s</p>
    </div>
    <div className="hint"><Spinner /> 请保持页面打开，识别完成并保存后会自动进入确认页。</div>
    {flow.state.task && <p className="hint">{flow.state.task.stage}</p>}
    <div className="divider" />
    <div className="hint">识别结果不会直接生效：下一步需要你逐条确认，才产生下游唯一可信的 ConfirmedSolution。</div>
  </div>
}

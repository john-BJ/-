import { useEffect, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { Spinner } from '../components/ui'

export function RecognizeView({ flow }: { flow: FlowApi }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setElapsed((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [])
  return <div className="panel progress-wrap">
    <div className="progress-hero"><div className="eyebrow">Recognizing</div><h2>双通道识别中</h2><p>正在识别并保存结果 · 已用时 {elapsed}s</p></div>
    <div className="hint"><Spinner /> 请保持页面打开，完成后会自动进入确认页。</div>
    {flow.state.task && <div className="hint">{flow.state.task.stage}</div>}
    <div className="divider" />
    <div className="stage-list"><div className="stage-item">印刷题干与公式识别</div><div className="stage-item">手写步骤与划掉内容识别</div><div className="stage-item">双通道互校与结果保存</div></div>
    <div className="divider" />
    <div className="hint">识别结果不会直接生效：下一步需要你逐条确认。当前等待提示不代表服务端已完成某个阶段。</div>
  </div>
}

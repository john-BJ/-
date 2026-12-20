import type { FlowApi } from '../store/useFlow'
import { AiSolutionSteps } from '../components/AiSolutionSteps'
import { Badge, Banner, PanelHead } from '../components/ui'

const VERDICT: Record<string, { text: string; tone: 'ok' | 'warn' | 'err' | 'neutral' }> = {
  correct: { text: '对', tone: 'ok' },
  partial: { text: '部分对', tone: 'warn' },
  wrong: { text: '错', tone: 'err' },
  missing: { text: '未作答', tone: 'neutral' },
  no_rubric: { text: '无判据，不判分', tone: 'neutral' },
}

export function ReviewResultView({ flow, onBack }: { flow: FlowApi; onBack: () => void }) {
  const r = flow.state.reviewResult ?? {}
  const list = r.node_judgement ?? []
  // 复做/复习进入时保留上一轮错步标记：红底继续显示，作为对照提示（只读）
  const baseline = flow.state.redoBaseline
  const prevWrong = baseline?.wrongSteps?.length ? baseline.wrongSteps : flow.state.wrongSteps ?? []

  return (
    <div className="panel">
      <PanelHead
        eyebrow="复做结果"
        title="复做判题结果"
        sub={r.passed ? '本次全对，进入下一档间隔' : '本次有错，复习间隔重置回第 1 天'}
      />

      <Banner tone={r.passed ? 'ok' : 'warn'}>
        {r.passed ? '按节点逐条判对了。' : '别急，先看是哪一步没对，再回去讲给同学听。'}
        {r.next_due_at && (
          <span className="hint"> 下次复习：{new Date(r.next_due_at).toLocaleDateString('zh-CN')}</span>
        )}
      </Banner>

      <div className="judge-list">
        {list.map((n: any, i: number) => {
          const v = VERDICT[n.verdict] ?? VERDICT.no_rubric
          return (
            <div key={n.node_id} className="judge-row">
              <span className="sk-no">{i + 1}</span>
              <div style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 6 }}>
                  <Badge tone={v.tone}>{v.text}</Badge>
                  <Badge tone="neutral">{n.judge_mode === 'rule' ? '规则判定' : n.judge_mode === 'verify' ? '模型按判据核验' : '对照标准解'}</Badge>
                </div>
                <div className="hint" style={{ marginTop: 4 }}>
                  {n.evidence}
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {baseline && prevWrong.length > 0 && (
        <section className="panel" style={{ marginTop: 12 }}>
          <PanelHead
            eyebrow="对照提示"
            title="上一轮标记的错误步骤"
            sub="红底为你在批改页标记「这步我错了」的步骤，仅作对照，不影响本次判分"
          />
          <AiSolutionSteps
            steps={baseline.skeleton}
            method={baseline.method}
            wrongSteps={prevWrong}
            readOnly
          />
        </section>
      )}

      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn btn-primary" onClick={onBack}>
          返回今日复习
        </button>
        <button className="btn" onClick={flow.reset}>
          回批改台
        </button>
      </div>
    </div>
  )
}

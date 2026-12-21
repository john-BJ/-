import type { FlowApi } from '../store/useFlow'
import { Badge, Banner, PanelHead, Spinner } from './ui'

/**
 * 双路检索互校「未达成一致」时的人工裁定卡片：
 * - 候选 Top3：题干摘要 + 文本相似度（F 路）/ 向量余弦（V 路）分数；
 * - 「就是这道题（采用题库解）」逐候选确认；「都不是，按模型解批改」直接走模型解。
 */
export function LocateChoiceCard({ flow }: { flow: FlowApi }) {
  const { state } = flow
  const locate = state.locate
  const dual = locate?.meta.dual_retrieval
  const candidates = (dual?.candidates ?? []).slice(0, 3)
  const busy = state.phase === 'grading'

  return (
    <div className="panel locate-choice">
      <PanelHead
        eyebrow="定位候选确认"
        title="双路检索未达成一致"
        sub="题库指纹与向量检索没有同时指向同一道题，已先按模型解准备；你可以从下面的候选里确认原题"
      />
      <Banner tone="info">
        先确认原题，再继续批改：选「就是这道题」将采用该题库题的标准解与骨架；选「都不是」则按模型解答批改。
      </Banner>
      {state.error && (
        <Banner tone="err">
          {state.error.title}
          {state.error.detail ? `：${state.error.detail}` : ''}
        </Banner>
      )}
      {!candidates.length && (
        <div className="hint" style={{ padding: '12px 0' }}>
          本题没有可展示的候选，可直接按模型解批改。
        </div>
      )}
      <div className="stack locate-choice-list">
        {candidates.map((c, i) => (
          <div key={`${c.source}:${c.question_id}`} className="locate-choice-item">
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <Badge tone="neutral">候选 {i + 1}</Badge>
              <Badge tone={c.source === 'user_pool' ? 'info' : 'accent'}>
                {c.source === 'user_pool' ? '公共题池' : '自建题库'}
              </Badge>
              <span className="mono hint" style={{ overflowWrap: 'anywhere' }}>
                {c.question_id}
              </span>
              {typeof c.fingerprint_score === 'number' && (
                <Badge tone="neutral">文本 {c.fingerprint_score.toFixed(2)}</Badge>
              )}
              {typeof c.vector_score === 'number' && <Badge tone="info">向量 {c.vector_score.toFixed(2)}</Badge>}
              <Badge tone="ok">综合 {Number(c.score ?? 0).toFixed(2)}</Badge>
            </div>
            <div className="locate-choice-stem">
              {c.stem_excerpt ? <span title={c.stem_excerpt}>{c.stem_excerpt}</span> : <span className="hint">（无题干摘要）</span>}
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                className="btn btn-sm btn-primary"
                disabled={busy}
                onClick={() => void flow.chooseLocateCandidate(c.source, c.question_id)}
              >
                就是这道题（采用题库解）
              </button>
            </div>
          </div>
        ))}
      </div>
      <div className="row" style={{ marginTop: 14, justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <span className="hint">
          {state.confirm ? `已确认 v${state.confirm.version ?? 1}` : ''}
        </span>
        <button className="btn" disabled={busy} onClick={() => void flow.skipLocateChoice()}>
          {busy ? <Spinner /> : null}
          {busy ? '正在批改…' : '都不是，按模型解批改'}
        </button>
      </div>
    </div>
  )
}

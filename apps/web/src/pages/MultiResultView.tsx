import { useEffect, useRef, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { isDirectQuestion } from '../store/useFlow'
import { MathText, RichText, Tex } from '../components/Tex'
import { Badge, Banner, PanelHead, Spinner } from '../components/ui'
import type { DirectAnswerResult, QuestionType, SubQuestion } from '../lib/types'

const TYPE_LABEL: Record<QuestionType, string> = {
  single_choice: '单选题',
  multi_choice: '多选题',
  fill_blank: '填空题',
  true_false: '判断题',
  solution: '解答题',
  unknown: '解答题',
}

function sourceText(d: DirectAnswerResult): string {
  const s = d.source
  if (s.type === 'bank') return '来源：题库原题（直接复用）'
  if (s.type === 'user_upload') return '来源：题库原题（直接复用）'
  if (s.type === 'official_web') return `来源：权威题库${s.site_name ? ` · ${s.site_name}` : ''}${s.url ? `（${s.url}）` : ''}`
  return '来源：模型直接给出，仅供参考'
}

function QuestionCard({ flow, q }: { flow: FlowApi; q: SubQuestion }) {
  // 带手写步骤的填空题/选择题不走直答：仍需确认 → 逐步判分 → 错因诊断
  const direct = isDirectQuestion(q)
  const entry = flow.state.directAnswers[q.sub_id]
  const done = flow.state.doneSubIds.includes(q.sub_id)
  // 工程字段（步骤切片、来源明细等）一律收进「详情」层，默认不展示
  const [detailOpen, setDetailOpen] = useState(false)

  return (
    <section className="panel" style={{ marginBottom: 14 }}>
      <div className="row" style={{ gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
        <Badge tone="accent">第 {q.idx} 题</Badge>
        <Badge tone="neutral">{TYPE_LABEL[q.question_type] ?? '解答题'}</Badge>
        {direct && <Badge tone="info">直接出答案与解析</Badge>}
        {done && <Badge tone="ok">已批改</Badge>}
      </div>

      <div style={{ fontSize: 15, lineHeight: 1.9 }}>
        <MathText text={q.stem_text || '（未识别到题干，请重新拍摄）'} />
      </div>

      {q.options && q.options.length > 0 && (
        <ul style={{ listStyle: 'none', padding: 0, margin: '10px 0 0', display: 'grid', gap: 4 }}>
          {q.options.map((o) => (
            <li key={o.key} style={{ lineHeight: 1.8 }}>
              <strong style={{ marginRight: 6 }}>{o.key}.</strong>
              <MathText text={o.text} />
            </li>
          ))}
        </ul>
      )}

      {direct ? (
        <div
          style={{
            marginTop: 12,
            background: 'var(--paper-2, #f7f3ea)',
            border: '1px solid var(--line, #e5ddcd)',
            borderRadius: 10,
            padding: '12px 14px',
          }}
        >
          {(!entry || entry.loading) && (
            <span className="hint">
              <Spinner /> 正在生成答案与解析…
            </span>
          )}
          {entry?.error && (
            <Banner tone="err">
              {entry.error}{' '}
              <button className="btn btn-sm" onClick={() => void flow.requestDirectAnswer(q.sub_id)}>
                重试
              </button>
            </Banner>
          )}
          {entry?.data && (
            <>
              <div>
                <div className="field-label">答案</div>
                <div style={{ fontSize: 16, lineHeight: 1.8 }}>
                  <MathText text={entry.data.answer || '（模型未给出明确答案）'} />
                </div>
              </div>
              <div style={{ marginTop: 10 }}>
                <div className="field-label">解析</div>
                <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.9 }}>
                  {entry.data.analysis ? <RichText text={entry.data.analysis} /> : <span className="hint">暂无解析</span>}
                </div>
              </div>
            </>
          )}
          {!entry && <span className="hint">等待生成…</span>}
        </div>
      ) : (
        <div className="row" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-primary btn-sm" onClick={() => flow.enterSubQuestion(q.sub_id)}>
            确认并批改
          </button>
        </div>
      )}

      <div className="recog-detail-row">
        <button
          type="button"
          className="btn btn-ghost btn-sm detail-toggle"
          aria-expanded={detailOpen}
          onClick={() => setDetailOpen((v) => !v)}
        >
          {detailOpen ? '▴ 收起详情' : '▾ 详情'}
        </button>
      </div>
      {detailOpen && (
        <div className="recog-detail-box">
          <div className="hint">题型：{TYPE_LABEL[q.question_type] ?? '解答题'}</div>
          {!direct && (
            <>
              {(q.steps ?? []).length === 0 ? (
                <div className="hint">未识别到手写步骤</div>
              ) : (
                <div className="stack" style={{ gap: 4, marginTop: 4 }}>
                  {(q.steps ?? []).map((st, i) => (
                    <div key={st.idx} className="hint">
                      第 {i + 1} 行：{st.text || '（无文字）'}
                      {st.latex && (
                        <span style={{ marginLeft: 6 }}>
                          <Tex latex={st.latex} />
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {(q.removed_marks ?? []).length > 0 && (
                <div className="hint" style={{ marginTop: 4 }}>
                  已划掉/涂改 {q.removed_marks.length} 处，不计入解答
                </div>
              )}
            </>
          )}
          {direct && entry?.data && (
            <>
              {entry.data.knowledge_points?.length > 0 && (
                <div className="hint" style={{ marginTop: 4 }}>
                  知识点：{entry.data.knowledge_points.join('、')}
                </div>
              )}
              <div className="hint" style={{ marginTop: 4 }}>
                {sourceText(entry.data)}
                {entry.data.notice ? ` · ${entry.data.notice}` : ''}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}

export function MultiResultView({ flow }: { flow: FlowApi }) {
  const { state } = flow
  const qs = state.subQuestions
  const requested = useRef(new Set<string>())
  const taskId = state.recognition?.task_id

  // 选择题/填空题：自动按顺序请求直接答案（串行，避免同时打满模型）
  useEffect(() => {
    if (!taskId) return
    let cancelled = false
    const run = async () => {
      for (const q of qs) {
        if (cancelled) break
        if (!isDirectQuestion(q)) continue
        const key = `${taskId}:${q.sub_id}`
        if (requested.current.has(key)) continue
        requested.current.add(key)
        await flow.requestDirectAnswer(q.sub_id)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId, qs.length])

  const directCount = qs.filter((q) => isDirectQuestion(q)).length
  const solutionCount = qs.length - directCount

  return (
    <div>
      <PanelHead
        eyebrow="多题结果"
        title={`识别到 ${qs.length} 道题`}
        sub="无手写步骤的选择题/填空题直接给出答案与解析；有手写步骤或解答题逐题确认后批改"
      />
      <Banner tone="info">
        共 {qs.length} 道：直接出答案解析 {directCount} 道，需步骤确认 {solutionCount} 道。
      </Banner>

      {qs.map((q) => (
        <QuestionCard key={q.sub_id} flow={flow} q={q} />
      ))}

      <div className="row" style={{ marginTop: 8, justifyContent: 'space-between' }}>
        <span className="hint">多题结果按阅读顺序展示；解答题确认与批改互不影响。</span>
        <button className="btn" onClick={flow.reset}>
          重新上传
        </button>
      </div>
    </div>
  )
}

import { useEffect, useMemo, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { ImageStage, type StageBox } from '../components/ImageStage'
import { StepCard } from '../components/StepCard'
import { Badge, Banner, PanelHead } from '../components/ui'

export function ConfirmView({ flow }: { flow: FlowApi }) {
  const { state, unresolvedConflicts, canConfirm } = flow
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [note, setNote] = useState('')

  const included = state.steps.filter((s) => s.included)
  const excluded = state.steps.filter((s) => !s.included)
  const conflicts = state.steps.filter((s) => s.conflict)

  useEffect(() => {
    if (activeKey) return
    const first = state.steps.find((s) => s.conflict && !s.resolvedChoice) ?? state.steps[0]
    if (first) setActiveKey(first.key)
  }, [activeKey, state.steps])

  useEffect(() => {
    if (!activeKey) return
    const el = document.querySelector(`[data-step-key="${activeKey}"]`)
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [activeKey])

  // 识别期预取（官方题源 + 模型解答）还在跑时，每 2.5s 读一次快照；跑完即停
  useEffect(() => {
    const { prefetch } = state
    if (!prefetch || prefetch.status === 'skipped') return
    if (prefetch.official && prefetch.official.state !== 'running' && prefetch.model?.state !== 'running') return
    let n = 0
    const t = setInterval(() => {
      n += 1
      void flow.refreshPrefetch()
      if (n >= 12) clearInterval(t)
    }, 2500)
    return () => clearInterval(t)
  }, [flow, state])

  const boxes: StageBox[] = useMemo(
    () =>
      state.steps
        .map((s, i) => ({ s, label: i + 1 }))
        .filter(({ s }) => s.bbox)
        .map(({ s, label }) => ({
          key: s.key,
          bbox: s.bbox!,
          status: s.status,
          label,
        })),
    [state.steps],
  )

  const imgW = state.uploadMeta?.width ?? 1000
  const imgH = state.uploadMeta?.height ?? 1400

  const activeIdx = state.activeSubId ? state.subQuestions.findIndex((q) => q.sub_id === state.activeSubId) : -1

  return (
    <>
      {state.activeSubId && state.subQuestions.length > 1 && (
        <div className="row" style={{ marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
          <button className="btn btn-sm" onClick={flow.backToMulti}>
            ← 返回题目列表
          </button>
          <Badge tone="info">
            第 {activeIdx + 1} 题 / 共 {state.subQuestions.length} 题
          </Badge>
          <span className="hint">本次确认与批改只作用于这一题，不影响其他题</span>
        </div>
      )}
      <div className="confirm-grid">
        <div className="stage-col">
          <ImageStage
            src={flow.imageSrc}
            width={imgW}
            height={imgH}
            boxes={boxes}
            activeKey={activeKey}
            onSelect={setActiveKey}
          />

          <div className="meta-strip" style={{ marginTop: 10 }}>
            <Badge tone={state.recognition?.meta.provider_mode === 'live' ? 'ok' : 'warn'}>
              {state.recognition?.meta.provider_mode === 'live' ? '真实模型' : '演示样本'}
            </Badge>
            <span>识别置信均值 {Math.round((state.recognition?.meta.vision_conf_avg ?? 0) * 100)}%</span>
            {state.recognition?.meta.model_trace.map((t) => (
              <span key={t.role} className="mono">
                {t.role} {t.ms}ms
              </span>
            ))}
          </div>

          {state.removedMarks.length > 0 && (
            <details className="excluded-list" style={{ marginTop: 10 }}>
              <summary>
                识别时清理的涂改 {state.removedMarks.length} 项 · 展开查看
              </summary>
              {state.removedMarks.map((m) => (
                <div key={m.idx} className="removed-item">
                  <Badge tone="neutral">
                    {m.reason === 'crossed_out' ? '划掉' : m.reason === 'draft' ? '草稿' : '页边'}
                  </Badge>
                  <span className="strike-text">{m.text}</span>
                </div>
              ))}
              <div className="hint" style={{ marginTop: 6 }}>
                这些内容不会进入批改，但留痕可追溯。
              </div>
            </details>
          )}
        </div>

        <div className="steps-col">
          <div className="steps-head">
            <PanelHead eyebrow="Step 2b" title="②b 回显确认" sub="全链路仅此一次人工确认" />
            <div className="row">
              <Badge tone="neutral">{included.length} 步计入</Badge>
              {conflicts.length > 0 && (
                <Badge tone={unresolvedConflicts.length ? 'warn' : 'ok'}>
                  {unresolvedConflicts.length ? `${unresolvedConflicts.length} 处待裁定` : '冲突已处理'}
                </Badge>
              )}
            </div>
          </div>

          <Banner tone="info">
            左边原图、右边识别文本。这里的「一步」已按你的书写逻辑合并（识别先把整页写全，再分步），
            你可以改文字、改公式、拆分/合并/重排、把写废的步骤划掉。
            <strong>确认之前，识别结果不生效。</strong>
          </Banner>

          {state.prefetch && (
            <Banner tone={state.prefetch.official?.state === 'found' ? 'ok' : 'info'}>
              识别期已在后台查权威题库：
              {state.prefetch.official?.state === 'found'
                ? `已找到该题官方解答（${state.prefetch.official.site_name ?? state.prefetch.official.site ?? '权威题源'}），批改将以官方解答为准`
                : state.prefetch.official?.state === 'running'
                  ? '正在按优先级检索权威题库（学科网 / 菁优网 / 组卷网等）…'
                  : state.prefetch.official?.state === 'miss'
                    ? '未检索到同题官方解答，批改将用另一路 AI 生成的解答'
                    : state.prefetch.official?.state === 'failed'
                      ? '官方题源检索失败（不影响批改）'
                      : '官方题源检索未启用'}
              {state.prefetch.model?.state === 'ready' ? '；模型解答已并行算好' : ''}
            </Banner>
          )}

          {state.recognition?.meta.warnings.map((w, i) => (
            <Banner key={i} tone="warn">
              {w}
            </Banner>
          ))}

          <div>
            <div className="field-label">题干（可修正）</div>
            <textarea
              className="field"
              rows={3}
              value={state.stemDraft}
              maxLength={2000}
              placeholder="识别到的题干；若为空或识别有误，请对照原图补录"
              onChange={(e) => flow.setStem(e.target.value)}
            />
            <div className="hint">
              题库会先用这段题干做「完全相同」比对，命中则直接复用原题解答；改掉识别错字能显著提高命中率。
              未命中时才联网检索并由模型解题。
            </div>
          </div>

          {/* T1：知识标签（识别期后台打标，可删改，随确认提交） */}
          <div>
            <div className="field-label">知识标签（1–5 个 · 可删改）</div>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {(state.knowledgeTags?.knowledge_points ?? []).map((t) => (
                <Badge key={t} tone="neutral">
                  {t}
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '0 4px', marginLeft: 2 }}
                    title="移除该标签"
                    onClick={() =>
                      flow.setKnowledgePoints((state.knowledgeTags?.knowledge_points ?? []).filter((x) => x !== t))
                    }
                  >
                    ×
                  </button>
                </Badge>
              ))}
              {(state.knowledgeTags?.knowledge_points ?? []).length === 0 && (
                <span className="hint">
                  {state.knowledgeTags?.state === 'running' ? '后台打标中…' : '暂无标签，可在下方手动添加'}
                </span>
              )}
            </div>
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <input
                className="field"
                style={{ flex: 1 }}
                maxLength={40}
                placeholder="添加标签（如：正弦定理），回车确认"
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return
                  e.preventDefault()
                  const el = e.currentTarget
                  const v = el.value.trim()
                  if (!v) return
                  if ((state.knowledgeTags?.knowledge_points ?? []).length >= 5) return
                  flow.setKnowledgePoints([...(state.knowledgeTags?.knowledge_points ?? []), v])
                  el.value = ''
                }}
              />
            </div>
            <div className="hint">
              标签来自受控词表（识别期按题库/模型自动标注）；批改与「类似题推荐」都按这里的标签检索。
              {state.knowledgeTags?.source === 'bank_exact'
                ? '（来源：题库精确命中）'
                : state.knowledgeTags?.source === 'bank_similar'
                  ? '（来源：题库相似题）'
                  : state.knowledgeTags?.source === 'model'
                    ? '（来源：模型标注）'
                    : state.knowledgeTags?.source === 'confirmed'
                      ? '（来源：你手动修改）'
                      : ''}
            </div>
          </div>

          {state.steps.map((s, i) => (
            <StepCard
              key={s.key}
              step={s}
              position={i + 1}
              active={s.key === activeKey}
              isLast={i === state.steps.length - 1}
              onFocusStep={() => setActiveKey(s.key)}
              onText={(v) => flow.updateText(s.key, v)}
              onLatex={(v) => flow.updateLatex(s.key, v)}
              onMove={(d) => flow.moveStep(s.key, d)}
              onSplit={(pos) => flow.splitStep(s.key, pos)}
              onMerge={() => flow.mergeStep(s.key)}
              onToggle={() => flow.toggleInclude(s.key)}
              onResolve={(c) => flow.resolveConflict(s.key, c)}
              onRemove={() => flow.removeStep(s.key)}
            />
          ))}

          <button className="btn btn-block" onClick={flow.addStep}>
            ＋ 补充一步（识别漏掉的）
          </button>

          {excluded.length > 0 && (
            <details className="excluded-list" open>
              <summary>已划掉的步骤 {excluded.length} 条 · 不计入解答，可恢复</summary>
              {excluded.map((s) => (
                <div key={s.key} className="removed-item">
                  <span className="strike-text" style={{ flex: 1 }}>
                    {s.text || '（空）'}
                  </span>
                  <button className="btn btn-sm" onClick={() => flow.toggleInclude(s.key)}>
                    恢复
                  </button>
                </div>
              ))}
            </details>
          )}

          <div>
            <div className="field-label">学生补充说明（可选）</div>
            <textarea
              className="field"
              rows={2}
              value={note}
              maxLength={500}
              placeholder="例如：第 2 步我当时想的是…"
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <div className="actionbar">
            <div style={{ flex: 1, minWidth: 180 }}>
              <div className="hint">
                确认后生成 ConfirmedSolution v1，带确认时间戳；下游批改只认这份数据。
              </div>
              {unresolvedConflicts.length > 0 && (
                <div className="hint" style={{ color: 'var(--warn)' }}>
                  还有 {unresolvedConflicts.length} 处冲突未裁定（第 {unresolvedConflicts.join('、')} 步）
                </div>
              )}
              {included.length === 0 && (
                <div className="hint" style={{ color: 'var(--err)' }}>
                  至少要保留 1 个步骤才能继续
                </div>
              )}
            </div>
            <button className="btn" onClick={flow.reset}>
              放弃
            </button>
            <button
              className="btn btn-primary btn-lg"
              disabled={!canConfirm}
              onClick={() => void flow.confirmSolution(note)}
            >
              确认无误，进入批改
            </button>
          </div>
        </div>
      </div>

      <div className="mobile-actionbar">
        <div className="hint">
          {unresolvedConflicts.length > 0
            ? `还有 ${unresolvedConflicts.length} 处冲突未裁定`
            : included.length === 0
              ? '至少保留 1 个步骤'
              : '确认后生成 ConfirmedSolution v1'}
        </div>
        <button
          className="btn btn-primary"
          disabled={!canConfirm}
          onClick={() => void flow.confirmSolution(note)}
        >
          确认无误
        </button>
      </div>
    </>
  )
}

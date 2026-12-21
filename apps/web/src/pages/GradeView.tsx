import { useEffect, useState } from 'react'
import type { FlowApi } from '../store/useFlow'
import { api } from '../lib/api'
import { Tex } from '../components/Tex'
import { AiSolutionSteps } from '../components/AiSolutionSteps'
import { Badge, Banner, ConfidenceMeter, PanelHead, Spinner } from '../components/ui'
import { exportSinglePdf } from '../lib/pdf'
import { DownloadIcon } from '../components/Icons'
import type { GradeResult, OrigStep, SimilarResult } from '../lib/types'

const AUDIT_MODE_LABEL: Record<string, string> = {
  rule: '规则判定',
  verify: '按判据核验',
  compare: '对照标准解',
}

const DUAL_DECISION_LABEL: Record<string, string> = {
  exact: '精确命中（未走双路）',
  dual_confirmed: '双路一致命中',
  needs_review: '双路未一致 · 待确认',
  miss: '双路均未命中',
  degraded_single: '单路降级',
  skipped: '未走双路（跳过）',
  manual_confirmed: '已由你确认原题',
}

const MATCHED_BY_LABEL: Record<string, string> = {
  exact: '题干指纹精确命中',
  dual: '双路一致命中',
  fingerprint: '文本相似度命中',
  manual: '学生确认原题',
  none: '未命中题库',
}

export function GradeView({ flow, onFeynman, onRedo }: { flow: FlowApi; onFeynman?: (id: string) => void; onRedo?: (id: string) => void }) {
  const { state } = flow
  const grade = state.grade as GradeResult
  const locate = state.locate
  const [derivation, setDerivation] = useState<{ text: string; latex: string | null }[] | null>(null)
  const [unlocking, setUnlocking] = useState(false)
  const [derivationError, setDerivationError] = useState<string | null>(null)
  const [note, setNote] = useState(grade.student_free_note ?? '')
  const [saving, setSaving] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle')
  const [noteError, setNoteError] = useState<string | null>(null)
  const [pdfBusy, setPdfBusy] = useState(false)
  const [pdfNotice, setPdfNotice] = useState<string | null>(null)
  // 导出能力：有 PDF 渲染器 →「导出 PDF」，否则 →「导出可打印页（HTML）」，按钮/提示/文件类型保持一致
  const [pdfFormat, setPdfFormat] = useState<'pdf' | 'html' | null>(null)
  const pdfLabel = pdfFormat === 'html' ? '导出可打印页（HTML）' : '导出 PDF'
  // T3/T4：类似题推荐（按知识标签检索 + 高置信不足时联网补充）
  const [similarBusy, setSimilarBusy] = useState(false)
  const [similar, setSimilar] = useState<SimilarResult | null>(null)
  const [similarError, setSimilarError] = useState<string | null>(null)
  const similarEnabled = state.meta?.features?.similar_questions !== false
  const kpList = grade.knowledge_points?.length ? grade.knowledge_points : locate?.knowledge_points ?? []

  useEffect(() => {
    let alive = true
    api
      .pdfCapability()
      .then((r) => alive && setPdfFormat(r.format))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  async function loadSimilar(force = false) {
    setSimilarBusy(true)
    setSimilarError(null)
    try {
      const res = force ? await api.refreshSimilar(grade.task_id) : await api.similar(grade.task_id, 5)
      setSimilar(res)
    } catch (e) {
      setSimilarError(e instanceof Error ? e.message : '推荐加载失败')
    } finally {
      setSimilarBusy(false)
    }
  }

  async function exportPdf() {
    setPdfBusy(true)
    setPdfNotice(null)
    try {
      const outcome = await exportSinglePdf(grade.task_id)
      setPdfNotice(
        outcome.degraded
          ? '已生成可打印页（HTML），可在浏览器中打开并打印或另存为 PDF。'
          : 'PDF 已生成，下载已开始。',
      )
    } catch (e) {
      setPdfNotice(e instanceof Error ? e.message : '导出失败')
    } finally {
      setPdfBusy(false)
    }
  }

  const el = grade.error_localization
  const isCorrect = grade.overall === 'correct'
  const lowConf = grade.meta.low_confidence
  // 双路检索互校展示（旧记录缺 decision/channels 时回退旧 reason / 「历史记录未保存双路明细」）
  const dual = locate?.meta.dual_retrieval
  const dualDecision = dual?.decision
  const dualReason = dual?.reason || (dualDecision ? '' : '历史记录未保存双路明细')
  const dualMatched = locate?.meta.matched_by
  const dualStatusLabel =
    dualMatched === 'manual'
      ? '已由你确认原题'
      : dualMatched === 'dual'
        ? '双路一致命中'
        : dualDecision
          ? DUAL_DECISION_LABEL[dualDecision] ?? dualDecision
          : '历史记录'
  const dualTone: 'ok' | 'warn' | 'info' | 'neutral' =
    dualDecision === 'dual_confirmed' || dualDecision === 'manual_confirmed' || dualMatched === 'dual' || dualMatched === 'manual'
      ? 'ok'
      : dualDecision === 'needs_review' || dualDecision === 'degraded_single'
        ? 'warn'
        : dualDecision === 'miss'
          ? 'info'
          : 'neutral'
  const dualFingerprintTop = dual?.channels?.fingerprint?.top1 ?? dual?.candidates?.[0]?.fingerprint_score ?? null
  const dualVectorTop = dual?.channels?.vector?.top1 ?? dual?.candidates?.[0]?.vector_score ?? null
  const dualVectorModel = dual?.channels?.vector?.model ?? null
  const dualScoresPresent = dualFingerprintTop != null || dualVectorTop != null
  // 错误步骤标记（AI 步骤 1…N，node_id 数字号）：state.wrongSteps 始终与接口同步（取消到空数组也要生效）
  const wrongSteps = Array.isArray(state.wrongSteps) ? state.wrongSteps : grade.wrong_steps ?? []
  // 对照核对左侧：确认后的学生步骤（新批改记录带 orig_steps；旧记录/刷新兜底用当前确认步骤）
  const origSteps: OrigStep[] =
    grade.orig_steps ??
    state.steps
      .map((s) => ({ idx: s.idx, text: s.text, latex: s.latex, included: s.included }))
      .filter((s) => s.included)

  async function unlock() {
    setUnlocking(true)
    setDerivationError(null)
    try {
      const res = await api.derivation(grade.task_id)
      setDerivation(res.derivation)
    } catch (e) {
      // 请求失败 ≠ 没有内容：保留重试入口，不显示“暂无推导”
      setDerivation(null)
      setDerivationError(e instanceof Error ? e.message : '加载失败')
    } finally {
      setUnlocking(false)
    }
  }

  async function saveNote() {
    setSaving('saving')
    setNoteError(null)
    try {
      await api.saveNote(grade.task_id, note)
      setSaving('saved')
      setTimeout(() => setSaving('idle'), 1800)
    } catch (e) {
      setSaving('failed')
      setNoteError(e instanceof Error ? e.message : '保存失败，请重试')
    }
  }

  return (
    <>
      <div className="meta-strip">
        <Badge tone="ok">已确认 v{state.confirm?.version ?? 1}</Badge>
        <span className="mono">
          {state.confirm ? new Date(state.confirm.confirmed_at).toLocaleString('zh-CN') : ''}
        </span>
        <Badge tone={locate?.hit ? 'info' : grade.provenance.source_type === 'official_web' ? 'ok' : 'warn'}>
          {locate?.hit
            ? locate.meta.matched_by === 'manual'
              ? `已由你确认原题 · ${locate.question_id}`
              : `题库命中 · ${locate.question_id}`
            : grade.provenance.source_type === 'official_web'
              ? `权威题源官方解答${locate?.source.url ? ` · ${new URL(locate.source.url).hostname}` : ''}`
              : '题库未命中 · 模型独立解答'}
        </Badge>
        {grade.provenance.source_type === 'model_solution' && <Badge tone="warn">非题库原题</Badge>}
        {grade.provenance.source_type === 'official_web' && <Badge tone="ok">按官方解答判分</Badge>}
        <button
          className="btn btn-sm"
          style={{ marginLeft: 'auto' }}
          disabled={pdfBusy}
          onClick={() => void exportPdf()}
        >
          {pdfBusy ? <Spinner /> : null}
          {pdfBusy ? '生成中…' : pdfLabel}
        </button>
      </div>
      {pdfNotice && <Banner tone="info">{pdfNotice}</Banner>}

      {dual?.decision === 'degraded_single' && (
        <Banner tone="warn">
          双路检索暂不可用：本次仅按文本相似度单路定位（{dual.reason}）
        </Banner>
      )}

      {!locate?.hit && grade.provenance.source_type !== 'official_web' && (
        <Banner tone="warn">
          <strong>未检索到原题，以下为模型独立解答</strong>
          {locate?.meta.notice && <div style={{ marginTop: 2 }}>{locate.meta.notice}</div>}
          <div className="hint" style={{ marginTop: 4 }}>
            该结论仅作参考，未与任何题库原文互校；如与老师讲法不一致，以课堂为准。
          </div>
        </Banner>
      )}

      {grade.meta.step_judgement?.length ? (
        <section className="panel">
          <PanelHead
            eyebrow="逐步判定"
            title={`逐步判定（按你的 ${grade.meta.step_judgement.length} 步）`}
            sub="先判每一步本身是否成立、能否由上一步推出，再定位第一处出错"
          />
          <div className="stack">
            {grade.meta.step_judgement.map((it) => (
              <div key={it.step} className="row" style={{ alignItems: 'flex-start', gap: 8 }}>
                <Badge tone={it.verdict === 'correct' ? 'ok' : it.verdict === 'wrong' ? 'err' : 'warn'}>
                  第 {it.step} 步 · {it.verdict === 'correct' ? '成立' : it.verdict === 'wrong' ? '有误' : '待核'}
                </Badge>
                {it.label && <Badge tone="neutral">{it.label}</Badge>}
                <span className="hint" style={{ flex: 1 }}>
                  {it.reason}
                  <span style={{ marginLeft: 6, opacity: 0.6 }}>（{AUDIT_MODE_LABEL[it.mode] ?? '对照标准解'}）</span>
                </span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {lowConf && (
        <Banner tone="warn">
          本次批改置信度偏低（{Math.round(el.confidence * 100)}%），首错步与主标签仅供参考。
          <div className="hint" style={{ marginTop: 2 }}>依据：{el.basis}</div>
        </Banner>
      )}

      <div className="grade-grid">
        <div className="stack">
          <div className="answer-card">
            <div className="label">正确答案</div>
            <div className="answer-body">
              <Tex latex={grade.answer_latex} display />
            </div>
            <div className="method-line">
              <span style={{ color: 'var(--ink-3)' }}>方法</span>
              <strong>{grade.method}</strong>
            </div>
          </div>

          <section className="panel">
            <PanelHead
              eyebrow="关键步骤"
              title="关键步骤骨架"
              sub="点卡片空白处或「标记」可标记做错的步骤（不影响判分）"
            />
            {grade.meta.warnings && grade.meta.warnings.length > 0 && (
              <Banner tone="warn">
                {grade.meta.warnings.map((w, i) => (
                  <div key={i}>{w}</div>
                ))}
              </Banner>
            )}
            <AiSolutionSteps
              steps={grade.skeleton}
              method={grade.method}
              wrongSteps={wrongSteps}
              onToggleWrong={(n) => void flow.toggleWrongStep(n)}
              nodeJudgements={grade.node_judgement}
              origSteps={origSteps}
            />
          </section>

          {locate && (
            <details className="panel grade-fold">
              <summary>
                <span className="fold-title">溯源与知识点</span>
                <span className="hint">
                  {kpList.length > 0 ? `${kpList.slice(0, 3).join(' / ')}${kpList.length > 3 ? ` 等 ${kpList.length} 个` : ''}` : '暂无知识标签'}
                  {' · '}
                  {locate.hit ? `题库命中 ${locate.question_id}` : '模型独立解答'}
                </span>
              </summary>
              <div className="fold-body">
                <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                  {kpList.map((k) => (
                    <Badge key={k} tone="neutral">
                      {k}
                    </Badge>
                  ))}
                  {kpList.length === 0 && <span className="hint">暂无知识标签（可回到确认页补标签）</span>}
                </div>
                <dl className="kv" style={{ marginTop: 12 }}>
                  <dt>题目来源</dt>
                  <dd>{locate.hit ? `自建题库 · ${locate.question_id}` : '模型独立解答（未与原题互校）'}</dd>
                  <dt>检索得分</dt>
                  <dd className="mono">{locate.meta.score.toFixed(3)}</dd>
                  <dt>定位方式</dt>
                  <dd className="hint">{MATCHED_BY_LABEL[dualMatched ?? 'none'] ?? dualMatched ?? '未命中题库'}</dd>
                  <dt>双路互校</dt>
                  <dd>
                    <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                      <Badge tone={dualTone}>{dualStatusLabel}</Badge>
                      {dualDecision && <span className="hint">决策：{DUAL_DECISION_LABEL[dualDecision] ?? dualDecision}</span>}
                    </div>
                    {(dualReason || dual?.reason) && (
                      <div className="hint" style={{ marginTop: 4 }}>
                        {dualReason || dual?.reason}
                      </div>
                    )}
                    {dualScoresPresent && (
                      <div className="hint" style={{ marginTop: 4 }}>
                        {dualFingerprintTop != null && `文本相似度 Top1 ${Number(dualFingerprintTop).toFixed(3)}`}
                        {dualFingerprintTop != null && dualVectorTop != null && ' · '}
                        {dualVectorTop != null && `向量 Top1 ${Number(dualVectorTop).toFixed(3)}`}
                        {dualVectorModel ? `（${dualVectorModel}）` : ''}
                      </div>
                    )}
                    {!dualDecision && !dual && <div className="hint" style={{ marginTop: 4 }}>历史记录未保存双路明细</div>}
                  </dd>
                  {locate.source.license_note && (
                    <>
                      <dt>题源说明</dt>
                      <dd className="hint">{locate.source.license_note}</dd>
                    </>
                  )}
                </dl>
              </div>
            </details>
          )}
        </div>

        <div className="stack">
          <section className={`error-card${isCorrect ? ' correct' : ''}`}>
            <div className="error-head">
              <span className="eyebrow" style={{ color: isCorrect ? 'var(--ok)' : 'var(--err)' }}>
                {isCorrect ? '判定结果' : '首错步'}
              </span>
              <h3 style={{ fontSize: 16 }}>{isCorrect ? '这道题全对' : '首错步'}</h3>
              {grade.error_localization.primary_label && (
                <Badge tone="err">{el.primary_label}</Badge>
              )}
              {grade.secondary_errors.length > 0 && (
                <Badge tone="neutral">次生错误 {grade.secondary_errors.length} 处</Badge>
              )}
              <span style={{ marginLeft: 'auto' }}>
                <ConfidenceMeter value={el.confidence} />
              </span>
            </div>

            {isCorrect ? (
              <div className="hint">{el.basis}</div>
            ) : (
              <>
                <div className="error-step">
                  <span className="k">第 {el.first_error_step} 步 · 你写的</span>
                  <div>{el.step_text}</div>
                  {el.step_latex && (
                    <div style={{ marginTop: 6 }}>
                      <Tex latex={el.step_latex} />
                    </div>
                  )}
                </div>
                <div className="error-step">
                  <span className="k">应该做的</span>
                  <div>{el.expected_action}</div>
                  {el.expected_formula && (
                    <div style={{ marginTop: 6 }}>
                      <Tex latex={el.expected_formula} />
                    </div>
                  )}
                </div>
                <div className="basis">判定依据：{el.basis}</div>
              </>
            )}

            {grade.secondary_errors.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div className="field-label">次生错误（首错步之后连带产生，单独标记，不计入主错点统计）</div>
                {grade.secondary_errors.map((s) => (
                  <div key={s.step} className="removed-item">
                    <span className="hint">第 {s.step} 步</span>
                    <Badge tone="warn">{s.label}</Badge>
                  </div>
                ))}
              </div>
            )}

            {el.followup_seeds.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <div className="field-label">原始素材（非最终问句；⑥ 会用模板重新渲染）</div>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 12.5, color: 'var(--ink-2)' }}>
                  {el.followup_seeds.map((q, i) => (
                    <li key={i}>{q}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>

          <section className="panel">
            <PanelHead eyebrow="完整推导" title="完整逐步推导" sub="默认收起" />
            {derivationError ? (
              <div className="locked-panel">
                <h3>加载失败</h3>
                <p>{derivationError}</p>
                <button className="btn btn-primary" onClick={() => void unlock()} disabled={unlocking}>
                  {unlocking ? <Spinner /> : null}
                  {unlocking ? '重试中…' : '重试'}
                </button>
              </div>
            ) : !derivation ? (
              <div className="locked-panel">
                <h3>🔒 已收起</h3>
                <p>先按上面的骨架自己推一遍，再对照完整解析，效果更好。</p>
                <button className="btn btn-primary" onClick={() => void unlock()} disabled={unlocking}>
                  {unlocking ? <Spinner /> : null}
                  {unlocking ? '加载中…' : '解锁完整解析'}
                </button>
              </div>
            ) : (
              <div className="derivation">
                {derivation.length === 0 && <div className="hint">该题暂无更细的推导内容。</div>}
                {derivation.map((d, i) => (
                  <div key={i} className="line">
                    <span className="n">{i + 1}</span>
                    <div>
                      {d.text && <div>{d.text}</div>}
                      {d.latex && (
                        <div className="tex">
                          <Tex latex={d.latex} display />
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="panel">
            <PanelHead title="自由补充" sub="仅本人可见 · 不参与统计" />
            <textarea
              className="field"
              rows={3}
              maxLength={500}
              value={note}
              placeholder="写点只有自己需要记住的：当时怎么想的、老师怎么说的…"
              onChange={(e) => setNote(e.target.value)}
            />
            <div className="row" style={{ marginTop: 8 }}>
              <button className="btn btn-sm" onClick={() => void saveNote()} disabled={saving === 'saving'}>
                {saving === 'saving' ? '保存中…' : saving === 'saved' ? '已保存' : saving === 'failed' ? '保存失败，重试' : '保存补充'}
              </button>
              <span className="hint">不会进入任何统计口径，也不影响错因标签。</span>
              {noteError && <span className="hint" style={{ color: 'var(--err)' }}>{noteError}</span>}
            </div>
          </section>

          <section className="panel" style={{ background: 'var(--paper-2)' }}>
            <div className="panel-head" style={{ marginBottom: 10 }}>
              <h2 style={{ fontSize: 15 }}>接下来做什么</h2>
            </div>
            <div className="next-steps">
              <button
                className="btn btn-primary"
                title="⑥ 费曼两轮：同学提问 + 同一点重讲"
                onClick={() => onFeynman?.(grade.task_id)}
              >
                讲给同学听
              </button>
              <button className="btn" title="⑤ 复做后按节点判题" onClick={() => onRedo?.(grade.task_id)}>
                现在复做一遍
              </button>
              <button
                className="btn"
                title="⑦ 单题 PDF 归档：单题导出，归档到我的数据"
                onClick={() => void exportPdf()}
                disabled={pdfBusy}
              >
                {pdfBusy ? <Spinner /> : <DownloadIcon size={15} />}
                {pdfBusy ? '生成中…' : pdfLabel}
              </button>
              <button
                className="btn"
                disabled={similarBusy || !similarEnabled}
                title={
                  similarEnabled
                    ? '按知识标签检索题库；高置信不足时联网补充（联网结果仅供参考）'
                    : '同类题推荐未启用'
                }
                onClick={() => void loadSimilar(Boolean(similar))}
              >
                {similarBusy ? <Spinner /> : null}
                {similarBusy ? '推荐中…' : similar ? '刷新同类题' : '推荐同类题'}
              </button>
            </div>
            <div className="hint" style={{ marginTop: 8 }}>
              本题已自动加入艾宾浩斯队列（次日首次复习）。先复做，再讲给同学听，掌握态以第 2 轮重讲为准。
            </div>
          </section>

          {similarError && <Banner tone="err">类似题推荐加载失败：{similarError}</Banner>}
          {similar && (
            <section className="panel">
              <PanelHead
                eyebrow="类似题"
                title={`类似题推荐（${similar.items.length} 题）`}
                sub={`题库高置信 ${similar.bank.matched_high} 条 / 阈值 ≥${similar.thresholds.min_results}${similar.meta.cached ? ' · 缓存' : ''}`}
              />
              {similar.items.length === 0 && (
                <div className="hint">
                  题库中暂无同标签题目{similar.fallback.triggered ? '，联网补充也未找到合格结果' : ''}。
                </div>
              )}
              <div className="stack">
                {similar.items.map((it, i) => (
                  <div key={it.id} className="row" style={{ alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' }}>
                    <Badge tone={it.confidence === 'high' ? 'ok' : it.confidence === 'medium' ? 'warn' : 'neutral'}>
                      {i + 1} · {it.confidence === 'high' ? '高置信' : it.confidence === 'medium' ? '中置信' : '低置信'}{' '}
                      {it.score.toFixed(2)}
                    </Badge>
                    <Badge tone={it.origin === 'bank' ? 'info' : 'warn'}>
                      {it.origin === 'bank' ? '题库' : '联网补充'}
                    </Badge>
                    {it.shared_tags.slice(0, 3).map((t) => (
                      <Badge key={t} tone="neutral">
                        {t}
                      </Badge>
                    ))}
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <div title={it.confidence_reason}>{it.stem}</div>
                      <div className="hint">
                        {it.recommend_reason}
                        {it.difficulty ? ` · 难度 ${it.difficulty}` : ''}
                      </div>
                      {it.origin === 'online' && it.source.url && (
                        <a
                          className="hint"
                          href={it.source.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{ textDecoration: 'underline' }}
                        >
                          来源：{it.source.site}
                        </a>
                      )}
                      {it.origin === 'online' && it.answer && (
                        <div style={{ marginTop: 6 }}>
                          <div className="hint" style={{ lineHeight: 1.8 }}>
                            答案：<strong>{it.answer.text || '（页面未给出可核验答案）'}</strong>
                            {it.answer.verbatim_verified === false && (
                              <>
                                {' '}
                                <Badge tone="neutral">答案未能逐字核验</Badge>
                              </>
                            )}
                          </div>
                          {it.answer.quote && (
                            <details>
                              <summary className="hint" style={{ cursor: 'pointer' }}>
                                查看页面原文片段
                              </summary>
                              <div className="hint" style={{ marginTop: 4 }}>
                                {it.answer.quote}
                              </div>
                            </details>
                          )}
                          <a
                            className="hint"
                            href={it.answer.source_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ textDecoration: 'underline' }}
                          >
                            答案来源：{it.answer.site}
                          </a>
                        </div>
                      )}
                      {it.origin === 'online' && it.answer_conflict && it.answer_conflict.length > 0 && (
                        <details style={{ marginTop: 6 }}>
                          <summary className="hint" style={{ cursor: 'pointer', color: 'var(--warn, #b7791f)' }}>
                            其他来源答案不同，已按站点优先级保留本条，点击可查看落选来源
                          </summary>
                          <div className="stack" style={{ marginTop: 4 }}>
                            {it.answer_conflict.map((a, j) => (
                              <div key={j} className="hint">
                                落选：{a.site} · {a.answer} ·{' '}
                                <a
                                  href={a.source_url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  style={{ textDecoration: 'underline' }}
                                >
                                  来源
                                </a>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              <div className="hint" style={{ marginTop: 8 }}>
                {similar.notice}
              </div>
            </section>
          )}
        </div>
      </div>

      <div className="actionbar" style={{ marginTop: 24 }}>
        <div style={{ flex: 1 }}>
          <div className="hint">
            本题闭环完成：拍照 → 双通道识别 → 确认 v{state.confirm?.version ?? 1} → 定位 → 首次批改。
          </div>
        </div>
        {state.subQuestions.length > 1 && state.activeSubId && (
          <button className="btn" onClick={flow.backToMulti}>
            返回题目列表
          </button>
        )}
        <button className="btn btn-primary" onClick={flow.reset}>
          再拍一道
        </button>
      </div>
    </>
  )
}

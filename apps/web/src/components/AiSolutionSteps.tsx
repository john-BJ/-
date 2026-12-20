import { useMemo, useState } from 'react'
import type { MouseEvent } from 'react'
import type { OrigStep, SkeletonStep } from '../lib/types'
import { groupByStage, orderSteps } from '../lib/solution'
import { Tex } from './Tex'

/**
 * AI 答案步骤区（批改页 / 台账详情 / 复做对照共用）：
 * - 顶部固定一行「共 N 步 · 方法名」，N 恒等于实际渲染的卡片数；
 * - 按 stage 分组（组头 + 连续编号 1…N）；无 stage 的旧题回退单一「解答」组；
 * - 每步展示：序号 + summary（无则 goal）+ Tex(formula)；common_errors 折叠为步骤下方灰色小字（默认收起）；
 * - 可点击卡片空白处或「标记」按钮弹出操作条（「这步我错了」/「取消标记」），已标记卡片红底白字 + 右上角「错」徽标；
 * - 对照核对：左侧学生步骤（origSteps）与右侧 AI 步骤左右并排、按序号对齐；超过 6 步折叠为「展开全部 N 步」。
 */
export interface AiSolutionStepsProps {
  steps: SkeletonStep[]
  method?: string
  wrongSteps?: number[]
  /** 传入即可标记（批改页）；台账详情/复做对照只读，不传 */
  onToggleWrong?: (n: number) => void
  /** 只读：不响应点击、不显示标记按钮 */
  readOnly?: boolean
  nodeJudgements?: { node_id?: string; verdict: string }[]
  /** 对照核对左侧学生步骤；传入后显示「分步展示 / 对照核对」切换 */
  origSteps?: OrigStep[]
  /** 对照核对默认折叠阈值 */
  collapseAfter?: number
}

export function AiSolutionSteps({
  steps,
  method,
  wrongSteps,
  onToggleWrong,
  readOnly = false,
  nodeJudgements,
  origSteps,
  collapseAfter = 6,
}: AiSolutionStepsProps) {
  const [mode, setMode] = useState<'groups' | 'compare'>('groups')
  const [showAll, setShowAll] = useState(false)
  const [openBar, setOpenBar] = useState<number | null>(null)

  const ordered = useMemo(() => orderSteps(steps ?? []), [steps])
  const groups = useMemo(() => groupByStage(ordered), [ordered])
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups])
  const wrongSet = useMemo(() => new Set(wrongSteps ?? []), [wrongSteps])
  const students = useMemo(
    () => (origSteps ?? []).filter((s) => s.included !== false),
    [origSteps],
  )
  const clickable = !readOnly && typeof onToggleWrong === 'function'
  const canCompare = Array.isArray(origSteps)

  const verdictOf = (step: SkeletonStep, no: number): string | null => {
    if (!nodeJudgements?.length) return null
    if (step.node_id) {
      const byId = nodeJudgements.find((j) => j.node_id === step.node_id)
      if (byId) return byId.verdict
    }
    return nodeJudgements[no - 1]?.verdict ?? null
  }

  const renderCard = (step: SkeletonStep, no: number) => {
    const verdict = verdictOf(step, no)
    const bad = Boolean(verdict && verdict !== 'correct')
    return (
      <AiStepCard
        key={`${step.node_id ?? 'step'}-${no}`}
        step={step}
        no={no}
        bad={bad}
        wrong={wrongSet.has(no)}
        clickable={clickable}
        openBar={openBar}
        setOpenBar={setOpenBar}
        onToggleWrong={onToggleWrong}
      />
    )
  }

  const maxRows = Math.max(students.length, flat.length)
  const visibleLimit = showAll ? Number.POSITIVE_INFINITY : collapseAfter

  return (
    <div className="ai-steps">
      <div className="skeleton-topline">
        <span className="skeleton-total">
          共 {flat.length} 步{method ? ` · ${method}` : ''}
        </span>
        {canCompare && (
          <span className="seg-toggle" role="tablist" aria-label="AI 答案展示方式">
            <button
              className={`btn btn-sm${mode === 'groups' ? ' btn-primary' : ''}`}
              aria-selected={mode === 'groups'}
              onClick={() => setMode('groups')}
            >
              分步展示
            </button>
            <button
              className={`btn btn-sm${mode === 'compare' ? ' btn-primary' : ''}`}
              aria-selected={mode === 'compare'}
              onClick={() => setMode('compare')}
            >
              对照核对
            </button>
          </span>
        )}
      </div>

      {flat.length === 0 && <div className="hint">暂无 AI 步骤。</div>}

      {mode === 'groups' && flat.length > 0 && (
        <div className="stage-groups">
          {groups.map((g) => (
            <div key={g.key} className="stage-group" data-stage={g.key}>
              <div className="stage-group-head">
                <span className="stage-dot" />
                <span className="stage-group-title">{g.label}</span>
                <span className="stage-group-count">{g.items.length} 步</span>
              </div>
              <div className="stage-group-body">{g.items.map((it) => renderCard(it.step, it.no))}</div>
            </div>
          ))}
        </div>
      )}

      {mode === 'compare' && canCompare && (
        <>
          <div className="compare-grid">
            <div className="compare-col">
              <div className="compare-head">你的步骤（{students.length} 步）</div>
              {students.length === 0 && <div className="hint">未记录到你的步骤。</div>}
              {students.slice(0, visibleLimit).map((s, i) => (
                <div key={`${s.idx}-${i}`} className="compare-student-item">
                  <span className="sk-no">{i + 1}</span>
                  <div className="sk-main">
                    <div className="sk-summary">
                      第 {i + 1} 步：{s.text || '（无文字）'}
                    </div>
                    {s.latex && (
                      <div className="sk-formula">
                        <Tex latex={s.latex} />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="compare-col">
              <div className="compare-head">AI 步骤（{flat.length} 步）</div>
              {flat.slice(0, visibleLimit).map((it) => renderCard(it.step, it.no))}
            </div>
          </div>
          {maxRows > collapseAfter && (
            <div className="row" style={{ marginTop: 8, justifyContent: 'center' }}>
              <button className="btn btn-sm" onClick={() => setShowAll((v) => !v)}>
                {showAll ? '收起' : `展开全部 ${maxRows} 步`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}

function AiStepCard({
  step,
  no,
  bad,
  wrong,
  clickable,
  openBar,
  setOpenBar,
  onToggleWrong,
}: {
  step: SkeletonStep
  no: number
  bad: boolean
  wrong: boolean
  clickable: boolean
  openBar: number | null
  setOpenBar: (n: number | null) => void
  onToggleWrong?: (n: number) => void
}) {
  const summary = step.summary?.trim() || step.goal || `第 ${no} 步`

  const onCardClick = (e: MouseEvent<HTMLDivElement>) => {
    if (!clickable) return
    const target = e.target as HTMLElement | null
    // 点击已渲染的 LaTeX 公式区域不触发标记（保留选中文本能力）
    if (target?.closest('.sk-formula, .katex, .sk-errors, .step-action-bar, .sk-mark-btn')) return
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return
    setOpenBar(openBar === no ? null : no)
  }

  return (
    <div
      className={`sk-card${bad ? ' bad' : ''}${wrong ? ' step-wrong' : ''}${clickable ? ' sk-clickable' : ''}`}
      data-step-no={no}
      onClick={onCardClick}
    >
      <span className="sk-no">{no}</span>
      <div className="sk-main">
        <div className="sk-summary" title={step.goal && step.goal !== summary ? step.goal : undefined}>
          {summary}
        </div>
        {step.formula && (
          <div className="sk-formula">
            <Tex latex={step.formula} />
          </div>
        )}
        {step.common_errors && step.common_errors.length > 0 && (
          <details className="sk-errors" onClick={(e) => e.stopPropagation()}>
            <summary>常见错误（{step.common_errors.length}）</summary>
            <div className="sk-errors-body">{step.common_errors.join('、')}</div>
          </details>
        )}
      </div>

      {wrong && (
        <span className="step-wrong-badge" title="你标记了这一步做错">
          错
        </span>
      )}
      {clickable && (
        <button
          type="button"
          className="btn btn-ghost btn-sm sk-mark-btn"
          title="标记这一步"
          onClick={(e) => {
            e.stopPropagation()
            setOpenBar(openBar === no ? null : no)
          }}
        >
          标记
        </button>
      )}
      {clickable && openBar === no && (
        <div className="step-action-bar" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => {
              onToggleWrong?.(no)
              setOpenBar(null)
            }}
          >
            {wrong ? '取消标记' : '这步我错了'}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setOpenBar(null)}>
            关闭
          </button>
        </div>
      )}
    </div>
  )
}
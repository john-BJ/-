import { useRef, useState } from 'react'
import { MathMaybe, MathText, Tex } from './Tex'
import { Badge } from './ui'
import type { EditableStep } from '../store/useFlow'

interface Props {
  step: EditableStep
  position: number
  active: boolean
  isLast: boolean
  onFocusStep: () => void
  onText: (v: string) => void
  onLatex: (v: string) => void
  onMove: (dir: -1 | 1) => void
  onSplit: (pos: number) => void
  onMerge: () => void
  onToggle: () => void
  onResolve: (choice: 'ocr' | 'vision') => void
  onRemove: () => void
  /** 展开/收起「详情」层（逐条独立，仅前端内存状态） */
  onToggleExpand: () => void
}

/**
 * 确认页步骤卡片分两层：
 * - 默认层：只呈现人话版手写过程「第 i 步：{text}」+ 公式 Tex(latex)，不出现 JSON / 字段名 / 原始 conf 小数；
 * - 详情层（▾ 详情展开）：可编辑 text / latex（实时 Tex 预览）/ 冲突裁定 / 拆分合并等维护操作。
 */
export function StepCard({
  step,
  position,
  active,
  isLast,
  onFocusStep,
  onText,
  onLatex,
  onMove,
  onSplit,
  onMerge,
  onToggle,
  onResolve,
  onRemove,
  onToggleExpand,
}: Props) {
  const textRef = useRef<HTMLTextAreaElement>(null)
  const [splitMode, setSplitMode] = useState(false)

  const conflict = step.conflict
  const resolved = Boolean(step.resolvedChoice)
  const lowConf = step.conf < 0.6
  const expanded = Boolean(step.expanded)

  return (
    <div
      className={`step-card${active ? ' active' : ''}${step.included ? '' : ' excluded'}${expanded ? ' expanded' : ''}`}
      onClick={onFocusStep}
      data-step-key={step.key}
    >
      {/* 默认层：人话版手写过程 */}
      <div className="step-row">
        <span className="step-no">{position}</span>
        <div className="step-row-main">
          <div className="step-line">
            <span className="step-prefix">第 {position} 步：</span>
            <span className="step-row-text">
              {step.text ? <MathText text={step.text} /> : step.latex ? null : '（未填写文字）'}
            </span>
          </div>
          {step.latex && (
            <div className="step-formula-preview">
              <Tex latex={step.latex} />
            </div>
          )}
        </div>
        <div className="step-row-side" onClick={(e) => e.stopPropagation()}>
          {conflict && !resolved && (
            <Badge tone="warn" dot>
              待裁定
            </Badge>
          )}
          {conflict && resolved && (
            <Badge tone="ok" dot>
              已裁定
            </Badge>
          )}
          {lowConf && <Badge tone="warn">待核对</Badge>}
          {step.status === 'unreadable' && <Badge tone="err">无法辨认</Badge>}
          {!step.included && <Badge tone="neutral">已划掉</Badge>}
          <button
            type="button"
            className="btn btn-ghost btn-sm detail-toggle"
            aria-expanded={expanded}
            onClick={onToggleExpand}
          >
            {expanded ? '▴ 收起' : '▾ 详情'}
          </button>
        </div>
      </div>

      {/* 详情层：可编辑识别明细 */}
      {expanded && (
        <div className="step-body" onClick={(e) => e.stopPropagation()}>
          <div className="step-toolbar">
            <span className="hint">识别明细</span>
            {(step.lines?.length ?? 0) > 1 && <Badge tone="neutral">合并 {step.lines!.length} 行</Badge>}
            {step.marker && <Badge tone="neutral">{step.marker}</Badge>}
            <div className="step-actions" style={{ marginLeft: 'auto' }}>
              <button className="icon-btn" title="上移" onClick={() => onMove(-1)} disabled={position === 1}>
                ↑
              </button>
              <button className="icon-btn" title="下移" onClick={() => onMove(1)} disabled={isLast}>
                ↓
              </button>
              <button
                className="icon-btn"
                title="在光标处拆分"
                onClick={() => setSplitMode((v) => !v)}
                disabled={step.text.length < 2}
              >
                ✂
              </button>
              <button className="icon-btn" title="与下一步合并" onClick={onMerge} disabled={isLast}>
                ⇩
              </button>
              <button
                className="icon-btn"
                title={step.included ? '标记为划掉（不计入解答）' : '恢复该步骤'}
                onClick={onToggle}
              >
                {step.included ? '⊘' : '↺'}
              </button>
              {!step.bbox && (
                <button className="icon-btn" title="删除该步骤" onClick={onRemove}>
                  ×
                </button>
              )}
            </div>
          </div>

          <textarea
            ref={textRef}
            className="field"
            value={step.text}
            rows={Math.min(5, Math.max(2, Math.ceil(step.text.length / 26)))}
            placeholder="这一步写了什么？可直接改写"
            onChange={(e) => onText(e.target.value)}
          />

          {splitMode && (
            <div className="conflict-box" style={{ borderColor: 'var(--line-strong)', background: 'var(--paper-2)' }}>
              <div className="conflict-title" style={{ color: 'var(--ink-2)' }}>
                拆分模式
              </div>
              <div className="hint">把光标放到要断开的位置，然后确认。拆出的两段都会保留，可继续编辑。</div>
              <div className="row">
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    const pos = textRef.current?.selectionStart ?? Math.floor(step.text.length / 2)
                    if (pos <= 0 || pos >= step.text.length) {
                      alert('请先把光标放在文字中间')
                      return
                    }
                    onSplit(pos)
                    setSplitMode(false)
                  }}
                >
                  在光标处拆分
                </button>
                <button className="btn btn-sm" onClick={() => setSplitMode(false)}>
                  取消
                </button>
              </div>
            </div>
          )}

          <div>
            <div className="field-label">公式（LaTeX）</div>
            <input
              className="field latex"
              value={step.latex ?? ''}
              placeholder="例如 \frac{1}{2}x^{2}-3x+1"
              onChange={(e) => onLatex(e.target.value)}
              spellCheck={false}
            />
            <div className="formula-preview" style={{ marginTop: 6 }}>
              {step.latex ? <Tex latex={step.latex} /> : <span className="hint">暂无公式，可留空</span>}
            </div>
          </div>

          {conflict && (
            <div className={`conflict-box${resolved ? ' resolved' : ''}`}>
              <div className="conflict-title">
                {resolved ? '✓ 冲突已裁定' : '⚠ 两个通道读数不一致'}
                <span className="hint" style={{ fontWeight: 400 }}>
                  {conflict.level === 'slice'
                    ? '（切片粒度不同）'
                    : conflict.level === 'char'
                      ? '（个别字符不同）'
                      : '（公式结构不同）'}
                </span>
              </div>
              <div className="candidates">
                <button
                  className={`candidate${step.resolvedChoice === 'ocr' ? ' chosen' : ''}`}
                  onClick={() => onResolve('ocr')}
                >
                  <span className="src">A · 印刷/公式通道</span>
                  <span className="val">
                    <MathMaybe text={conflict.ocr} />
                  </span>
                </button>
                <button
                  className={`candidate${step.resolvedChoice === 'vision' ? ' chosen' : ''}`}
                  onClick={() => onResolve('vision')}
                >
                  <span className="src">B · 手写通道</span>
                  <span className="val">
                    <MathMaybe text={conflict.vision} />
                  </span>
                </button>
              </div>
              {!resolved && (
                <div className="hint">
                  两条候选都不对？直接改上方公式框，改完即视为「自行改写」，冲突自动消解。
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
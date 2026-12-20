/**
 * 错步标记序号的校验与规范化（纯函数，便于单测）：
 * - 必须是整数数组（body.wrong_steps 缺失/非数组一律判非法）；
 * - 每个序号 ∈ [1, totalSteps]；
 * - 重复序号自动去重并升序排序；空数组合法（表示清空所有标记）。
 */
export type WrongStepsCheck =
  | { ok: true; wrong_steps: number[] }
  | { ok: false; code: string; message: string }

export function normalizeWrongSteps(input: unknown, totalSteps: number): WrongStepsCheck {
  if (!Array.isArray(input)) {
    return { ok: false, code: 'INVALID_WRONG_STEPS', message: 'wrong_steps 必须是步骤序号数组' }
  }
  const total = Number.isFinite(totalSteps) ? Math.floor(totalSteps) : 0
  const set = new Set<number>()
  for (const v of input) {
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      return { ok: false, code: 'INVALID_WRONG_STEPS', message: '步骤序号必须是整数' }
    }
    if (v < 1 || v > total) {
      return {
        ok: false,
        code: 'WRONG_STEP_OUT_OF_RANGE',
        message: total > 0 ? `步骤序号 ${v} 超出范围（应为 1–${total}）` : `步骤序号 ${v} 超出范围（本题没有可标记的步骤）`,
      }
    }
    set.add(v)
  }
  return { ok: true, wrong_steps: Array.from(set).sort((a, b) => a - b) }
}
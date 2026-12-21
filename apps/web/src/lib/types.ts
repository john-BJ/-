/** 前端契约类型：与 BFF 的 §9 字段一一对应（snake_case，勿改名） */

export type ErrorLabel =
  | '概念误用'
  | '条件遗漏'
  | '公式误用'
  | '符号错误'
  | '跳步'
  | '计算失误'
  | '审题偏差'

export type BBox = [number, number, number, number]

export interface OcrBlock {
  id: string
  type: string
  text: string
  bbox: BBox
  conf: number
}

export interface OcrFormula {
  id: string
  latex: string
  bbox: BBox
  conf: number
}

export interface VisionStep {
  idx: number
  text: string
  latex: string | null
  bbox: BBox | null
  readable: boolean
  conf: number
  status: 'verified' | 'conflict' | 'unreadable'
}

export interface RemovedMark {
  idx: number
  reason: 'crossed_out' | 'draft' | 'margin'
  text: string
  bbox: BBox | null
}

export interface DiffItem {
  level: 'char' | 'formula' | 'slice'
  step: number
  ocr: string | null
  vision: string | null
  status: 'verified' | 'conflict' | 'ocr_only' | 'vision_only'
}

export interface LogicalStep {
  idx: number
  lines: number[]
  text: string
  latex: string | null
  bbox: BBox | null
  conf: number
  marker: string | null
  by: 'rule' | 'ai'
}

export interface PrefetchSnapshot {
  status: 'skipped' | 'running' | 'done' | 'failed'
  query_stem: string
  official: {
    state: 'skipped' | 'running' | 'found' | 'miss' | 'failed'
    site: string | null
    site_name?: string | null
    priority?: number | null
    url: string | null
    ms: number
    notice: string | null
  } | null
  model: { state: 'skipped' | 'running' | 'ready' | 'failed'; ms: number; self_check: string | null } | null
}

export type QuestionType =
  | 'single_choice'
  | 'multi_choice'
  | 'fill_blank'
  | 'solution'
  | 'true_false'
  | 'unknown'

/** 多题切分后的子题（单题也包装为长度 1） */
export interface SubQuestion {
  sub_id: string
  idx: number
  bbox: BBox | null
  stem_text: string
  stem_latex?: string | null
  question_type: QuestionType
  options?: { key: string; text: string }[]
  steps: VisionStep[]
  removed_marks: RemovedMark[]
  logical_steps?: LogicalStep[]
  diff?: DiffItem[]
}

/** 选择题/填空题：直接答案 + 解析（字段白名单，无 steps/nodes） */
export interface DirectAnswerResult {
  sub_id: string
  question_type: QuestionType
  stem: string
  options: { key: string; text: string }[]
  answer: string
  analysis: string
  knowledge_points: string[]
  source: {
    type: 'bank' | 'user_upload' | 'official_web' | 'model_solution'
    url: string | null
    license_note: string
    site_name?: string | null
  }
  notice: string | null
  confidence: number
  created_at: string
}

export interface RecognizeResult {
  task_id: string
  image_uri: string
  /** 多题识别结果：单题也填充长度 1；旧记录可能缺省 */
  questions?: SubQuestion[]
  channel_ocr: { stem: OcrBlock[]; formulas: OcrFormula[]; layout: { regions: { kind: string; bbox: BBox }[] } }
  channel_vision: { steps: VisionStep[]; removed_marks: RemovedMark[]; logical_steps?: LogicalStep[] }
  diff: DiffItem[]
  meta: {
    provider_mode: 'mock' | 'live'
    ocr_conf_avg: number
    vision_conf_avg: number
    low_confidence: boolean
    warnings: string[]
    model_trace: { role: string; model: string; ms: number }[]
    prefetch?: PrefetchSnapshot
    /** T1：识别期知识标签快照（后台打标） */
    knowledge_tags?: KnowledgeTagResult
    oracle: { node_id: string; step: number | null; verdict: string }[] | null
  }
}

/* ------------------------------ T1 知识标签 ------------------------------ */
export type KnowledgeTagSource = 'bank_exact' | 'bank_similar' | 'model' | 'confirmed' | 'none'
export interface KnowledgeTagResult {
  state: 'running' | 'ready' | 'failed' | 'skipped'
  knowledge_points: string[]
  tag_ids: string[]
  source: KnowledgeTagSource
  confidence: number
  notice: string | null
}

/* --------------------------- T3/T4 类似题推荐 --------------------------- */
export type SimilarConfidence = 'high' | 'medium' | 'low'
export interface SimilarAnswer {
  text: string
  source_url: string
  site: string
  extracted_at: string
  verbatim_verified: boolean
  quote: string
}
export interface SimilarAnswerAlternative {
  answer: string
  source_url: string
  site: string
}
export interface SimilarItem {
  id: string
  origin: 'bank' | 'online'
  stem: string
  knowledge_points: string[]
  shared_tags: string[]
  topic: string | null
  difficulty: 1 | 2 | 3 | null
  score: number
  confidence: SimilarConfidence
  confidence_reason: string
  match_basis: string[]
  recommend_reason: string
  source: { type: 'self_bank' | 'web'; site: string | null; title: string | null; url: string | null; fetched_at: string | null; snippet?: string | null }
  verified: boolean
  answer?: SimilarAnswer | null
  answer_conflict?: SimilarAnswerAlternative[] | null
}
export interface SimilarFallback {
  triggered: boolean
  reasons: string[]
  status: 'ok' | 'empty' | 'failed' | 'disabled' | 'quota_exceeded' | 'skipped'
  provider: string | null
  model: string | null
  retrieval: string | null
  elapsed_ms: number
  added: number
  dropped: { fabricated_url: number; duplicate: number; blacklist: number; off_whitelist: number; no_answer: number }
  error: string | null
}
export interface SimilarResult {
  task_id: string
  knowledge_points: string[]
  topic: string | null
  thresholds: { high: number; min_results: number; margin: number }
  bank: { matched_high: number; total_candidates: number; ms: number }
  items: SimilarItem[]
  fallback: SimilarFallback
  meta: { cached: boolean; ms: number; model_trace?: { role: string; model: string; ms: number }[] }
  notice: string
}

export interface ConfirmedStep {
  idx: number
  text: string
  latex: string | null
  included: boolean
  lines?: number[]
  marker?: string | null
}

export interface EditLog {
  at: string
  action:
    | 'edit_text'
    | 'edit_latex'
    | 'split'
    | 'merge'
    | 'reorder'
    | 'strike'
    | 'restore'
    | 'resolve_conflict'
  target: number
  detail: string
}

export interface ConfirmedSolution {
  confirm_id: string
  task_id: string
  confirmed_at: string
  version: number
  steps: ConfirmedStep[]
  student_note: string
  edits: EditLog[]
  excluded_marks: RemovedMark[]
  confirmed_by: string
  /** 人工修正后的题干（参与题库匹配） */
  stem?: string | null
  /** 复做确认指向的原批改 task_id */
  redo_of?: string | null
  source?: 'ocr' | 'copy'
  /** 多题子题 id（q1/q2…） */
  sub_id?: string | null
  /** T1：确认时定稿的知识标签 */
  knowledge_points?: string[]
}

/** 解题阶段（固定四类；无 stage 的旧题回退单一「解答」组） */
export type SolutionStage = '审题' | '转化' | '求解' | '检验'

export interface SolutionNode {
  node_id: string
  goal: string
  formula: string
  depends_on: string[]
  common_errors: ErrorLabel[]
  stage?: SolutionStage | ''
  summary?: string
}

export interface StandardSolution {
  method: string
  nodes: SolutionNode[]
  answer: string
  total_steps?: number
}

/** 批改结果里的 AI 步骤骨架（与 nodes 一一对应，idx 连续 1…N） */
export interface SkeletonStep {
  idx: number
  node_id?: string
  goal: string
  formula: string
  depends_on: string[]
  stage?: SolutionStage | ''
  summary?: string
  common_errors?: ErrorLabel[]
}

/** 批改页「对照核对」左侧：确认后的学生步骤快照 */
export interface OrigStep {
  idx: number
  text: string
  latex: string | null
  included: boolean
}

export interface LocateResult {
  hit: boolean
  question_id: string | null
  stem: string | null
  knowledge_points: string[]
  standard_solution: StandardSolution | null
  source: { type: 'bank' | 'user_upload' | 'model_solution' | 'web' | 'official_web'; url: string | null; license_note: string }
  meta: {
    notice: string | null
    matched_by: 'exact' | 'dual' | 'fingerprint' | 'manual' | 'none'
    score: number
    derivation: { text: string; latex: string | null }[]
    dual_retrieval: {
      enabled: boolean
      reason: string
      candidates: {
        source: string
        question_id: string
        score: number
        fingerprint_score?: number | null
        vector_score?: number | null
        agreed?: boolean
        stem_excerpt?: string
      }[]
      decision?: 'exact' | 'dual_confirmed' | 'needs_review' | 'miss' | 'degraded_single' | 'skipped' | 'manual_confirmed'
      channels?: {
        fingerprint?: { available: boolean; top1: number | null; top2: number | null; margin: number | null; pass: boolean }
        vector?: {
          available: boolean
          top1: number | null
          top2: number | null
          margin: number | null
          pass: boolean
          model?: string
        }
        agree?: boolean
      }
      manual_choice?: { at: string; source: 'self_built_bank' | 'user_pool'; question_id: string }
    }
    warnings?: string[]
  }
}

export interface GradeResult {
  task_id: string
  node_judgement: { node_id: string; verdict: string; evidence: string }[]
  overall: 'correct' | 'partial' | 'wrong' | 'unjudged'
  error_localization: {
    first_error_step: number | null
    step_text: string
    step_latex: string | null
    expected_action: string
    expected_formula: string
    student_action: string
    primary_label: ErrorLabel | null
    confidence: number
    basis: string
    followup_seeds: string[]
  }
  secondary_errors: { step: number; label: ErrorLabel }[]
  answer_latex: string
  method: string
  skeleton: SkeletonStep[]
  /** AI 答案总步数（应等于 skeleton.length；旧数据缺省时以渲染步数为准） */
  total_steps?: number
  /** 确认后的学生步骤快照（「对照核对」左侧数据源；旧数据可能缺省） */
  orig_steps?: OrigStep[]
  full_derivation_locked: boolean
  provenance: { question_id: string | null; source_type: 'bank' | 'model_solution' | 'official_web'; notice: string | null }
  /** T1：本题知识标签（确认时定稿） */
  knowledge_points?: string[]
  /** 用户标记的错误步骤序号（1…N）；不参与判分 */
  wrong_steps?: number[]
  meta: {
    model_trace: { role: string; model: string; ms: number }[]
    low_confidence: boolean
    /** 需求②：按学生自己的分步逐条判定（哪一步出错以此为准） */
    step_judgement?: StepAuditItem[]
    warnings?: string[]
  }
  student_free_note?: string
}

export interface StepAuditItem {
  step: number
  verdict: 'correct' | 'partial' | 'wrong' | 'unjudged'
  reason: string
  label: ErrorLabel | null
  node_id: string | null
  mode: 'rule' | 'verify' | 'compare'
}

export interface TaskState {
  task_id: string
  kind: 'recognize' | 'grade'
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  stage: string
  progress: number
  error: { code: string; message: string; hint?: string } | null
  result_ready: boolean
}

export interface Meta {
  mode: { mode: string; provider: string; models: Record<string, string> }
  is_mock: boolean
  error_labels: ErrorLabel[]
  samples: { sample_id: string; title: string; tag: string; image_url: string; question_id: string | null }[]
  bank: { math_questions: number; physics_questions?: number; exponential: number; logarithm: number }
  features: Record<string, boolean>
  dual_status?: {
    enabled: boolean
    vector_state: 'disabled' | 'configured' | 'building' | 'ready' | 'error'
    model: string
    index_count: number
    index_ready: boolean
    last_error: string | null
  }
}

export interface Question {
  question_id: string
  topic: string
  chapter: string
  stem: string
  knowledge_points: string[]
  standard_solution: StandardSolution
  difficulty: number
  source: { license_note: string }
  /* 题库规范 v1.1 扩展字段（可选） */
  options?: { key: string; text: string }[]
  figures?: { url: string; alt: string; caption?: string }[]
  analysis?: string
  question_type?: string
}

export interface GraphChapter {
  chapter: string
  book: string
  concepts: string[]
  formulas: string[]
  methods: string[]
  traps: string[]
}

export interface SubjectGraph {
  subject: 'math' | 'physics'
  title: string
  source: string
  verified: boolean
  lines: { line: string; desc: string; chapters: GraphChapter[] }[]
}

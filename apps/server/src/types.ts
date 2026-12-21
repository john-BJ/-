/**
 * 前后端共享的数据契约。
 *
 * 口径来源：技术说明 §9（JSON 契约）——「可加字段，不可删字段或改语义」。
 * 因此本文件所有 §9 定义字段保持原始 snake_case 命名与语义；
 * 本 MVP 新增的字段统一收敛在 `meta` / `ext` 命名空间下，不污染标准字段。
 */

/* ---------------------------------- 通用 ---------------------------------- */

import type { QuestionSubject, Topic } from './bank/topics'

export type { MathTopic, PhysicsTopic, QuestionSubject } from './bank/topics'
export type { Topic }

export type ErrorLabel =
  | '概念误用'
  | '条件遗漏'
  | '公式误用'
  | '符号错误'
  | '跳步'
  | '计算失误'
  | '审题偏差'

/** §10.1 错因主标签固定七选一，代码层用常量约束，避免自由文本流入统计 */
export const ERROR_LABELS: ErrorLabel[] = [
  '概念误用',
  '条件遗漏',
  '公式误用',
  '符号错误',
  '跳步',
  '计算失误',
  '审题偏差',
]

export type BBox = [number, number, number, number] // [x, y, w, h]，单位：图片像素

/* ------------------------------- §9.1 识别结果 ------------------------------ */

export type ChannelSource = 'ocr' | 'vision' | 'merged' | 'student'

export interface OcrBlock {
  id: string
  /** stem 印刷题干 / figure 图形 / table 表格 / note 其他 */
  type: 'stem' | 'figure' | 'table' | 'note'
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

/** §9.1 印刷体通道输出（含适配层标记） */
export interface OcrOutput {
  /** 非空表示 OCR 主通道不可用、走了视觉兜底 */
  fallback?: string
  /** 版面坐标来源：model 模型返回 / none 模型未返回（bbox 置零，不做估算） */
  layout_source?: 'model' | 'none'
  /** 置信度来源：model 模型返回 / none 未返回（conf 为中性占位） */
  conf_source?: 'model' | 'none'
  stem: OcrBlock[]
  formulas: OcrFormula[]
  layout: { regions: { kind: string; bbox: BBox }[] }
}

export interface VisionStep {
  idx: number
  text: string
  latex: string | null
  bbox: BBox | null
  readable: boolean
  conf: number
  /** verified 双通道一致 / conflict 存在冲突 / unreadable 无法辨认 */
  status: 'verified' | 'conflict' | 'unreadable'
}

export interface RemovedMark {
  idx: number
  reason: 'crossed_out' | 'draft' | 'margin'
  text: string
  bbox: BBox | null
}

/**
 * 学生逻辑步（需求②：先识别全部内容，再按学生自己的思路分步）。
 * 原始切片（VisionStep）保持不动，这里只描述「哪些切片属于同一步」，
 * 因此分步规则可回放、可复核，也不会丢识别原文。
 */
export interface LogicalStep {
  idx: number
  /** 组成这一步的原始切片序号（VisionStep.idx，从 1 开始，按书写顺序） */
  lines: number[]
  text: string
  latex: string | null
  bbox: BBox | null
  conf: number
  /** 识别到的分步标记：①/②、（1）、解、综上…；无标记为 null */
  marker: string | null
  /** 分步依据：rule=规则分步；ai=规则分步 + 模型复核 */
  by: 'rule' | 'ai'
}

export interface DiffItem {
  /** char 字符级 / formula 公式级 / slice 切片级（步骤粒度不一致） */
  level: 'char' | 'formula' | 'slice'
  step: number
  ocr: string | null
  vision: string | null
  status: 'verified' | 'conflict' | 'ocr_only' | 'vision_only'
}

export type QuestionType =
  | 'single_choice'
  | 'multi_choice'
  | 'fill_blank'
  | 'solution'
  | 'true_false'
  | 'unknown'

/** 多题切分后的子题（单题也包装为长度 1 的数组；旧记录无此字段时按单题处理） */
export interface SubQuestion {
  /** 稳定子题 id：q1、q2…（同一次识别内唯一） */
  sub_id: string
  /** 阅读顺序，1 起 */
  idx: number
  bbox: BBox | null
  stem_text: string
  stem_latex?: string | null
  question_type: QuestionType
  /** 选择题 2–8 个，key=A/B/C/D… */
  options?: { key: string; text: string }[]
  /** 解答题的手写步骤；选择题/填空题可为空 */
  steps: VisionStep[]
  removed_marks: RemovedMark[]
  logical_steps?: LogicalStep[]
  diff?: DiffItem[]
}

export interface RecognizeResult {
  task_id: string
  image_uri: string
  /** 多题识别结果：单题也填充长度 1；旧记录/旧 mock 可能缺省 */
  questions?: SubQuestion[]
  channel_ocr: {
    stem: OcrBlock[]
    formulas: OcrFormula[]
    layout: { regions: { kind: string; bbox: BBox }[] }
  }
  channel_vision: {
    steps: VisionStep[]
    removed_marks: RemovedMark[]
    /** 学生逻辑步：由 steps 按书写逻辑合并而来（需求②；未分步时为空数组） */
    logical_steps?: LogicalStep[]
  }
  diff: DiffItem[]
  /** 追加字段（不删不改 §9 语义） */
  meta: {
    provider_mode: 'mock' | 'live'
    ocr_conf_avg: number
    vision_conf_avg: number
    low_confidence: boolean
    warnings: string[]
    model_trace: { role: string; model: string; ms: number }[]
    /** 识别期预取（官方题源检索 + 模型解答）的实时状态 */
    prefetch?: PrefetchSnapshot
    /** 识别期知识标签快照（T1） */
    knowledge_tags?: KnowledgeTagResult
    /** 演示样本的节点级判分标注；真实模式为 null（由判分模型输出） */
    oracle: {
      node_id: string
      step: number | null
      verdict: 'correct' | 'partial' | 'wrong' | 'missing'
    }[] | null
    /** 非空表示印刷体主通道不可用，已用视觉模型兜底 */
    ocr_fallback?: string | null
    /** 版面坐标来源：model 模型返回 / none 模型未返回（bbox 置零，不做估算） */
    ocr_layout?: 'model' | 'none'
    /** 置信度来源：model 模型返回 / none 未返回（conf 为中性占位，不代表真实置信度） */
    ocr_conf_source?: 'model' | 'none'
  }
}

/* ---------------------- 官方题源与识别期预取（需求①） ---------------------- */

/** 单次官方解答检索的结论：found=false 也要给出「查了哪些站、为什么没拿到」 */
export interface OfficialSolutionHit {
  found: boolean
  /** 命中的权威站点域名（如 zxxk.com） */
  site: string | null
  site_name: string | null
  url: string | null
  title: string | null
  answer: string | null
  solution: StandardSolution | null
  derivation: { text: string; latex: string | null }[]
  /** 官方页面的解析文字（可选；功能二直接答案解析复用） */
  analysis?: string | null
  /** 命中站点的优先级（1 起，越小越优先） */
  priority?: number | null
  /** 模型对「页面是否同一道题 + 抽取是否完整」的自评置信度 */
  confidence: number
  checked_at: string
  /** 逐候选页的处置记录，便于排查「明明有原题却没抓回来」 */
  attempts: {
    url: string
    site: string
    priority?: number
    outcome: 'same_question' | 'not_same' | 'blocked' | 'empty' | 'error' | 'budget_exhausted' | 'no_adapter'
    note?: string
  }[]
  /** 本次尝试过的站点名（按优先级顺序） */
  sites_tried?: string[]
  notice: string
  /** 检索是否真正发出（配置关闭时为 false，禁止伪造成「查过但没有」） */
  enabled: boolean
}

/* ---------------------- 选择题/填空题：直接答案 + 解析 ---------------------- */

export type DirectAnswerSourceType = 'bank' | 'user_upload' | 'official_web' | 'model_solution'

/** 对外响应字段白名单：禁止包含 nodes / skeleton / derivation / steps */
export interface DirectAnswerResult {
  sub_id: string
  question_type: QuestionType
  stem: string
  options: { key: string; text: string }[]
  answer: string
  analysis: string
  knowledge_points: string[]
  source: {
    type: DirectAnswerSourceType
    url: string | null
    license_note: string
    site_name?: string | null
  }
  notice: string | null
  confidence: number
  created_at: string
}

export interface DirectAnswerRec extends DirectAnswerResult {
  answer_id: string
  task_id: string
  owner_id: string
}

/** 识别期预取快照：官方解答与模型解答两路并行，确认页/批改页随时可读 */
export interface PrefetchSnapshot {
  status: 'skipped' | 'running' | 'done' | 'failed'
  /** 检索用的题面（取自 AI 识别结果，缺失时回退印刷体通道） */
  query_stem: string
  official: {
    state: 'skipped' | 'running' | 'found' | 'miss' | 'failed'
    site: string | null
    /** 命中站点显示名（学科网 / 菁优网…） */
    site_name?: string | null
    /** 命中站点优先级 */
    priority?: number | null
    url: string | null
    ms: number
    notice: string | null
  } | null
  model: {
    state: 'skipped' | 'running' | 'ready' | 'failed'
    ms: number
    self_check: string | null
  } | null
}

/* ------------------------- 学生步骤级判分（需求②） ------------------------- */

export interface StepAuditItem {
  /** 学生逻辑步序号（1 起，按学生自己的分步） */
  step: number
  verdict: 'correct' | 'partial' | 'wrong' | 'unjudged'
  /** 判定依据原文（喂给前端展示，不加工成判词） */
  reason: string
  label: ErrorLabel | null
  /** 对齐到的标准解节点；无对应节点为 null */
  node_id: string | null
  mode: 'rule' | 'verify' | 'compare'
}

/* ---------------------------- §9.2 ConfirmedSolution --------------------------- */

export interface ConfirmedStep {
  idx: number
  text: string
  latex: string | null
  included: boolean
  /** 该逻辑步由哪些识别切片合并而来（追溯用；手动补步为空） */
  lines?: number[]
  /** 学生书写里的分步标记（①②、综上…），无则为 null */
  marker?: string | null
}


export interface EditLog {
  at: string
  action: 'edit_text' | 'edit_latex' | 'split' | 'merge' | 'reorder' | 'strike' | 'restore' | 'resolve_conflict'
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
  /** 追加字段：留痕 */
  edits: EditLog[]
  excluded_marks: RemovedMark[]
  confirmed_by: string
  /** 确认后的题干（可人工修正）；为空时回退到识别通道原文，参与题库匹配 */
  stem?: string | null
  /** 复做确认：指向原批改 task_id，用于放行"同题复做"的判题校验（BUG-R01） */
  redo_of?: string | null
  /** 确认来源：ocr=常规链路，copy=复制错题（题干预填、只补步骤） */
  source?: 'ocr' | 'copy'
  /** 多题子题 id（q1/q2…）；旧单题为空 */
  sub_id?: string | null
  /** T1：确认时定稿的知识标签（受控词表规范名，1–5 个） */
  knowledge_points?: string[]
}

/* ------------------------------ §9.3 题目定位 ------------------------------- */

/** 解题阶段（固定四类；旧数据无 stage 时前端回退单一「解答」组） */
export type SolutionStage = '审题' | '转化' | '求解' | '检验'
export const SOLUTION_STAGES: SolutionStage[] = ['审题', '转化', '求解', '检验']

export interface SolutionNode {
  node_id: string
  goal: string
  formula: string
  depends_on: string[]
  common_errors: ErrorLabel[]
  /** V4：写对什么算过这一步（判题前置，无判据不判分） */
  pass_criteria?: string
  /** V4：变异槽预置（费曼提问取材） */
  mutation_candidates?: { op: string; from: string; to: string }[]
  /** V4：反例槽预置 */
  misconceptions?: { id: string; claim: string }[]
  /** 题库导入：英文错因枚举原值（展示用中文七类，原值留痕，不改语义） */
  common_errors_raw?: string[]
  /** 可选：步骤所属阶段（旧题/旧数据无此字段时为空串，运行时视为空） */
  stage?: SolutionStage | ''
  /** 可选：一句白话概括（≤30 字） */
  summary?: string
}

export interface StandardSolution {
  method: string
  nodes: SolutionNode[]
  answer: string // LaTeX
  /** 可选：总步数（应等于 nodes.length；旧数据缺省时运行时按 nodes.length 补齐） */
  total_steps?: number
}

export interface Question {
  question_id: string
  subject: QuestionSubject
  topic: Topic
  chapter: string
  stem: string // 含 $...$ 的富文本
  stem_plain: string // 供试卷图渲染的纯文本（支持 ^{} _{}）
  knowledge_points: string[]
  standard_solution: StandardSolution
  full_derivation: { text: string; latex: string | null }[]
  difficulty: 1 | 2 | 3
  source: { type: 'self_built' | 'textbook' | 'exam' | 'other'; url: string | null; license_note: string }
  /* 题库规范 v1.1 扩展字段（可选，导入器原样落库；站点逻辑不依赖） */
  question_type?: 'single_choice' | 'multi_choice' | 'fill_blank' | 'solution' | 'true_false'
  options?: { key: string; text: string }[]
  figures?: { url: string; alt: string; caption?: string }[]
  analysis?: string
  error_labels?: ErrorLabel[]
  tags?: string[]
  is_exam_question?: boolean
  review_status?: 'new' | 'learning' | 'reviewing' | 'mastered'
  created_at?: string
  updated_at?: string
  /** 题库导入：顶层答案（题库规范 v1.2 字段，站点渲染用 standard_solution.answer） */
  answer?: string
  /** 题库导入：英文错因枚举原值（error_labels 已映射为中文七类） */
  error_labels_raw?: string[]
  schema_version?: string
  /** 题库导入：弃用标记（不物理删除） */
  status?: 'active' | 'archived'
}

/** 题库规范 v1.1 §4.4：一个 topic 对应讲义一个连续单元（数学 16 + 物理 89，见 bank/topics.ts） */

export interface LocateResult {
  hit: boolean
  question_id: string | null
  stem: string | null
  knowledge_points: string[]
  standard_solution: StandardSolution | null
  source: {
    /** official_web=权威题库（按优先级：学科网/菁优网/组卷网等）抓取到的官方解答 */
    type: 'bank' | 'user_upload' | 'model_solution' | 'web' | 'official_web'
    url: string | null
    license_note: string
  }
  /** 追加字段 */
  meta: {
    notice: string | null
    /** exact=题干指纹完全相同；dual=双路一致命中；fingerprint=文本相似兜底；manual=学生从候选确认；none=未命中 */
    matched_by: 'exact' | 'dual' | 'fingerprint' | 'manual' | 'none'
    score: number
    /** 完整推导正文：批改页「解锁」后才由独立接口返回给前端 */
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
      /** 双路判定结果（旧数据缺省时由前端回退旧 reason） */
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
    /** normalizeNodes 适配器记录的修正告警（字段缺失/断链等） */
    warnings?: string[]
  }
}

/* ------------------------------ §9.4 首次批改 ------------------------------- */

export interface NodeJudgement {
  node_id: string
  verdict: 'correct' | 'partial' | 'missing' | 'wrong' | 'unjudged' | 'no_rubric'
  evidence: string
  /** V4：rule | verify | compare */
  judge_mode?: string
}

export interface ErrorLocalization {
  first_error_step: number | null
  step_text: string
  /** 追加字段：学生该步的公式（LaTeX），与 step_text 分开展示避免公式被当普通文本 */
  step_latex: string | null
  expected_action: string
  /** 追加字段：标准写法（LaTeX） */
  expected_formula: string
  student_action: string
  primary_label: ErrorLabel | null
  confidence: number
  basis: string
  followup_seeds: string[]
}

export interface SecondaryError {
  step: number
  label: ErrorLabel
}

export interface GradeResult {
  task_id: string
  node_judgement: NodeJudgement[]
  overall: 'correct' | 'partial' | 'wrong' | 'unjudged'
  error_localization: ErrorLocalization
  secondary_errors: SecondaryError[]
  /** §8.3 交付面所需（追加字段，语义取自 standard_solution） */
  answer_latex: string
  method: string
  skeleton: {
    idx: number
    node_id?: string
    goal: string
    formula: string
    depends_on: string[]
    stage?: SolutionStage | ''
    summary?: string
    common_errors?: ErrorLabel[]
  }[]
  /** 可选：AI 答案总步数（应等于 skeleton.length） */
  total_steps?: number
  /** 可选：确认后的学生步骤快照（批改页「对照核对」左侧数据源） */
  orig_steps?: { idx: number; text: string; latex: string | null; included: boolean }[]
  /** 完整推导默认收起：此处只给可用性标记，正文走独立接口 */
  full_derivation_locked: boolean
  provenance: {
    question_id: string | null
    source_type: 'bank' | 'model_solution' | 'official_web'
    notice: string | null
  }
  /** T1：本题知识标签（与确认时定稿一致；旧数据可能缺省） */
  knowledge_points?: string[]
  /** 可选：用户手动标记的错误步骤序号（1…N，即 node_id 数字号）；不参与判分 */
  wrong_steps?: number[]
  meta: {
    model_trace: { role: string; model: string; ms: number }[]
    low_confidence: boolean
    /** 学生步骤级判定（需求②：按学生自己的分步判定哪一步出错） */
    step_judgement?: StepAuditItem[]
    /** 适配器修正告警（normalizeNodes 等） */
    warnings?: string[]
  }
}

/* --------------------------------- 任务/上传 -------------------------------- */

/* ------------------------------ 知识标签（T1） ------------------------------ */

export type KnowledgeTagSource = 'bank_exact' | 'bank_similar' | 'model' | 'confirmed' | 'none'

/** 知识标签解析结果 / 识别期后台状态快照（state=running 时其余字段为占位） */
export interface KnowledgeTagResult {
  state: 'running' | 'ready' | 'failed' | 'skipped'
  knowledge_points: string[]
  tag_ids: string[]
  source: KnowledgeTagSource
  confidence: number
  notice: string | null
}

/* ------------------------- 类似题推荐（T3 / T4） ------------------------- */

export type SimilarConfidence = 'high' | 'medium' | 'low'

export interface SimilarItemSource {
  type: 'self_bank' | 'web'
  site: string | null
  title: string | null
  url: string | null
  fetched_at: string | null
  snippet?: string | null
}

/** 联网相似题页面上逐字核验过的标准答案（方案 B） */
export interface SimilarAnswer {
  /** 页面原文中逐字核验过的标准答案文本 */
  text: string
  /** 答案所在页面 URL（与 item.source.url 相同） */
  source_url: string
  site: string
  /** ISO 时间 */
  extracted_at: string
  /** true = quote 是页面原文子串 */
  verbatim_verified: boolean
  /** 支撑该答案的页面逐字片段（用于前端展示与人工复核），≤200 字 */
  quote: string
}

/** 同题多来源答案冲突时，落选方的答案记录 */
export interface SimilarAnswerAlternative {
  answer: string
  source_url: string
  site: string
}

export interface SimilarDroppedCounts {
  fabricated_url: number
  duplicate: number
  blacklist: number
  off_whitelist: number
  no_answer: number
}

export interface SimilarItem {
  /** 题库项 = question_id；联网项 = web:+sha1(url).slice(0,10) */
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
  source: SimilarItemSource
  verified: boolean
  /** 方案 B：从来源页逐字核验的标准答案（仅联网项可能带） */
  answer?: SimilarAnswer | null
  /** 方案 B：同题其他来源与此答案冲突时，落选来源记录 */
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
  dropped: SimilarDroppedCounts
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

/* --------------------------------- 任务/上传 -------------------------------- */

export type TaskStatus = 'queued' | 'running' | 'succeeded' | 'failed'

export interface TaskState {
  task_id: string
  kind: 'recognize' | 'grade'
  owner_id: string
  status: TaskStatus
  stage: string
  progress: number
  error: { code: string; message: string; hint?: string } | null
  created_at: string
  updated_at: string
  usage: { calls: { role: string; model: string; ms: number }[]; total_ms: number }
}

export interface UploadMeta {
  image_id: string
  image_uri: string
  width: number
  height: number
  bytes: number
  sha256: string
  phash: string | null
  mime: string
  dedup_hit: boolean
  duplicate_of: string | null
  sample_id: string | null
}

/* ---------------------------------- 用户 ---------------------------------- */

export interface PublicUser {
  user_id: string
  username: string
  display_name: string
}

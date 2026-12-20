/**
 * 题库专题枚举（数学 + 物理），供类型、加载器与导入校验共用。
 *
 * 数学 16 个专题对应 `docs/question-bank-data-spec.md` §4.4；
 * 物理 89 个专题对应 2026 届高一（暑假/秋季 25 讲、寒假 15 讲、春季 16 讲）与高二上 33 讲，
 * 顺序即讲义推进顺序（也用作题库页物理专题下拉顺序）。
 */

export const MATH_TOPICS = [
  'bridging',
  'set',
  'logic',
  'quadratic',
  'mean-inequality',
  'function-concept',
  'function-range',
  'monotonicity',
  'parity',
  'power-function',
  'exponential',
  'logarithm',
  'complex',
  'vector',
  'triangle',
  'solid-geometry',
] as const

export const PHYSICS_TOPICS = [
  // 高一 第 1–25 讲
  'physics-foundation',
  'motion-description',
  'motion-graph',
  'motion-formula',
  'free-fall',
  'braking',
  'pursuit-meeting',
  'average-speed',
  'gravity',
  'elastic-direction',
  'hooke-law',
  'friction-basic',
  'friction-advanced',
  'force-parallelogram',
  'orthogonal-decomposition',
  'static-equilibrium',
  'dynamic-equilibrium',
  'whole-isolation',
  'newton-laws',
  'instantaneity',
  'overweight',
  'connected-bodies',
  'conveyor-belt',
  'block-board',
  'final-review',
  // 寒假 第 1–15 讲
  'curvilinear-motion',
  'motion-composition',
  'projectile-basic',
  'projectile-advanced',
  'projectile-comprehensive',
  'circular-motion-basic',
  'circular-motion-advanced',
  'work-power',
  'locomotive-start',
  'kinetic-energy-basic',
  'kinetic-energy-advanced',
  'mechanical-energy-conservation',
  'connected-body-energy',
  'vertical-circle-basic',
  'vertical-circle-advanced',
  // 春季 第 1–16 讲
  'kepler-laws',
  'universal-gravitation',
  'gravitation-calculation',
  'high-low-orbit',
  'elliptic-transfer-orbit',
  'binary-stars',
  'multi-star-lagrange',
  'gravity-gap-cosmic-velocity',
  'midterm-review',
  'impulse-momentum',
  'momentum-conservation',
  'recoil-human-boat-model',
  'momentum-energy-comprehensive-1',
  'momentum-energy-comprehensive-2',
  'momentum-energy-comprehensive-3',
  'spring-final-review',
  // 高二上 第 1–33 讲
  'electromagnetism-mechanics-review',
  'electric-charge-electrification',
  'coulomb-law-electric-field',
  'coulomb-law-1',
  'coulomb-law-2',
  'electric-work-potential',
  'electric-field-lines-1',
  'electric-field-lines-2',
  'acceleration-deflection-oscilloscope',
  'electric-composite-field',
  'electric-field-calculation-1',
  'electric-field-calculation-2',
  'capacitor',
  'current-circuit-basics',
  'resistivity-resistance-law',
  'series-parallel-diversion',
  'ohm-law-electric-energy',
  'closed-circuit-ohm-law',
  'dynamic-circuit-analysis',
  'complex-circuit-simplification',
  'circuit-experiment-1',
  'circuit-experiment-2',
  'magnetic-field-basics',
  'electromagnetic-induction-basics',
  'ampere-force-left-hand',
  'lorentz-force-motion-1',
  'lorentz-force-motion-2',
  'lorentz-force-motion-3',
  'electromagnetic-spliced-field-1',
  'electromagnetic-spliced-field-2',
  'cyclotron',
  'magnetohydrodynamics-hall-effect',
  'electromagnetic-composite-field',
] as const

export const ALL_TOPICS = [...MATH_TOPICS, ...PHYSICS_TOPICS] as const

export const TOPIC_SET: Set<string> = new Set<string>(ALL_TOPICS)

export type MathTopic = (typeof MATH_TOPICS)[number]
export type PhysicsTopic = (typeof PHYSICS_TOPICS)[number]
export type Topic = MathTopic | PhysicsTopic
export type QuestionSubject = 'math' | 'physics'

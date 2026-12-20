import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/api'
import { MathText, RichText, Tex } from '../components/Tex'
import { Badge, Banner, EmptyState, PanelHead, Spinner } from '../components/ui'
import type { Question, SubjectGraph } from '../lib/types'

type Tab = 'math' | 'physics' | 'bank'

/** 数学题库专题标签（规范 v1.1 §4.4；triangle 同时容纳「三角函数」与「解三角形」两个 chapter） */
const MATH_TOPIC_LABEL: Record<string, string> = {
  bridging: '初高衔接',
  set: '集合',
  logic: '逻辑用语',
  quadratic: '三个二次',
  'mean-inequality': '均值不等式',
  'function-concept': '函数定义',
  'function-range': '值域',
  monotonicity: '单调性',
  parity: '奇偶性',
  'power-function': '幂函数',
  exponential: '指数函数',
  logarithm: '对数函数',
  complex: '复数',
  vector: '平面向量',
  triangle: '三角',
  'solid-geometry': '立体几何',
}
const MATH_TOPIC_ORDER = Object.keys(MATH_TOPIC_LABEL)

/** 物理题库专题标签（按讲义推进顺序：高一 25 讲 → 寒假 15 讲 → 春季 16 讲 → 高二上 33 讲，共 89 个） */
const PHYSICS_TOPIC_LABEL: Record<string, string> = {
  'physics-foundation': '小初数学物理基础',
  'motion-description': '运动的描述',
  'motion-graph': '匀变速运动图像',
  'motion-formula': '匀变速直线运动公式',
  'free-fall': '自由落体与竖直上抛',
  braking: '刹车问题',
  'pursuit-meeting': '追及相遇问题',
  'average-speed': '平均速度问题',
  gravity: '重力、重心与重力加速度',
  'elastic-direction': '弹力的有无与方向',
  'hooke-law': '胡克定律',
  'friction-basic': '摩擦力基础分析',
  'friction-advanced': '摩擦力进阶',
  'force-parallelogram': '力的合成与分解·平行四边形法则',
  'orthogonal-decomposition': '力的合成与分解·正交分解',
  'static-equilibrium': '静态平衡',
  'dynamic-equilibrium': '动态平衡',
  'whole-isolation': '整体法与隔离法',
  'newton-laws': '牛顿运动定律与单位制',
  instantaneity: '瞬时性问题',
  overweight: '超重与失重',
  'connected-bodies': '连接体内力问题',
  'conveyor-belt': '传送带问题',
  'block-board': '板块问题',
  'final-review': '期末复习（上学期）',
  'curvilinear-motion': '曲线运动基本知识',
  'motion-composition': '运动的合成与分解',
  'projectile-basic': '抛体运动（一）',
  'projectile-advanced': '抛体运动（二）',
  'projectile-comprehensive': '抛体运动（三）',
  'circular-motion-basic': '圆周运动（一）',
  'circular-motion-advanced': '圆周运动（二）',
  'work-power': '功与功率',
  'locomotive-start': '机车启动问题',
  'kinetic-energy-basic': '动能与动能定理（一）',
  'kinetic-energy-advanced': '动能与动能定理（二）',
  'mechanical-energy-conservation': '机械能守恒定律',
  'connected-body-energy': '连接体问题方法总结',
  'vertical-circle-basic': '动能定理和竖直圆（一）',
  'vertical-circle-advanced': '动能定理和竖直圆（二）',
  'kepler-laws': '开普勒定律与行星运动',
  'universal-gravitation': '万有引力定律及黄金代换',
  'gravitation-calculation': '万有引力基本计算',
  'high-low-orbit': '高低轨问题',
  'elliptic-transfer-orbit': '椭圆及变轨问题',
  'binary-stars': '双星问题',
  'multi-star-lagrange': '多星问题与拉格朗日点',
  'gravity-gap-cosmic-velocity': '差补问题及宇宙速度',
  'midterm-review': '期中复习',
  'impulse-momentum': '动量、冲量、动量定理',
  'momentum-conservation': '动量守恒定律基础',
  'recoil-human-boat-model': '反冲问题与人船模型',
  'momentum-energy-comprehensive-1': '动量能量综合（一）',
  'momentum-energy-comprehensive-2': '动量能量综合（二）',
  'momentum-energy-comprehensive-3': '动量能量综合（三）',
  'spring-final-review': '期末复习（下学期）',
  'electromagnetism-mechanics-review': '电磁学中的力学（串讲）',
  'electric-charge-electrification': '电性、电量及起电方式',
  'coulomb-law-electric-field': '库仑定律及场强',
  'coulomb-law-1': '库仑定律题型（一）',
  'coulomb-law-2': '库仑定律题型（二）',
  'electric-work-potential': '电功、电势能、电势与电势差',
  'electric-field-lines-1': '电场线与等势面（一）',
  'electric-field-lines-2': '电场线与等势面（二）',
  'acceleration-deflection-oscilloscope': '加速场、偏转场和示波器',
  'electric-composite-field': '开放场、复合场及等效重力法',
  'electric-field-calculation-1': '电场计算综合训练（一）',
  'electric-field-calculation-2': '电场计算综合训练（二）',
  capacitor: '电容器专题',
  'current-circuit-basics': '电源、电流及电路基础',
  'resistivity-resistance-law': '电阻率与电阻定律',
  'series-parallel-diversion': '串联、并联和分流分压',
  'ohm-law-electric-energy': '欧姆定律及电能电功',
  'closed-circuit-ohm-law': '闭合电路欧姆定律',
  'dynamic-circuit-analysis': '动态电路分析',
  'complex-circuit-simplification': '复杂电路化简',
  'circuit-experiment-1': '电路实验（一）',
  'circuit-experiment-2': '电路实验（二）',
  'magnetic-field-basics': '磁场初步',
  'electromagnetic-induction-basics': '电磁感应初步',
  'ampere-force-left-hand': '安培力与左手定则',
  'lorentz-force-motion-1': '洛伦兹力与带电粒子运动（一）',
  'lorentz-force-motion-2': '洛伦兹力与带电粒子运动（二）',
  'lorentz-force-motion-3': '洛伦兹力与带电粒子运动（三）',
  'electromagnetic-spliced-field-1': '电磁拼接场（一）',
  'electromagnetic-spliced-field-2': '电磁拼接场（二）',
  cyclotron: '回旋加速器',
  'magnetohydrodynamics-hall-effect': '磁流体与霍尔效应',
  'electromagnetic-composite-field': '电磁复合场',
}
const PHYSICS_TOPIC_ORDER = Object.keys(PHYSICS_TOPIC_LABEL)
const PAGE_SIZE = 12

export function BankView() {
  const [tab, setTab] = useState<Tab>('math')
  const [bankSubject, setBankSubject] = useState<'math' | 'physics'>('math')
  const [graph, setGraph] = useState<Record<string, SubjectGraph>>({})
  const [questions, setQuestions] = useState<Question[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [topic, setTopic] = useState<string>('all')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [topics, setTopics] = useState<Record<string, number>>({})
  const [bankMeta, setBankMeta] = useState<{ ok: boolean; count: number; loaded_at: string | null } | null>(null)
  const anchorRef = useRef<HTMLDivElement>(null)
  const filtersRef = useRef<HTMLDivElement>(null)
  const firstScroll = useRef(true)

  // 翻页或换专题后把视野带回列表顶部，别停在页脚看不到新题
  useEffect(() => {
    if (tab !== 'bank') return
    if (firstScroll.current) {
      firstScroll.current = false
      return
    }
    anchorRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [tab, topic, page])

  // 选中的专题标签可能落在横向滚动区外，滚动到中间让当前筛选可见
  useEffect(() => {
    if (tab !== 'bank') return
    filtersRef.current?.querySelector('.chip[aria-pressed="true"]')?.scrollIntoView({ inline: 'center', block: 'nearest' })
  }, [tab, topic])

  useEffect(() => {
    let alive = true
    setLoading(true)
    const jobs: Promise<unknown>[] = []
    if (!graph.math) {
      jobs.push(api.graph('math').then((g) => alive && setGraph((s) => ({ ...s, math: g }))))
    }
    if (!graph.physics) {
      jobs.push(api.graph('physics').then((g) => alive && setGraph((s) => ({ ...s, physics: g }))))
    }
    Promise.all(jobs)
      .catch(() => undefined)
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 题库分页拉取：只在「题库」页签、且筛选/页码变化时请求
  useEffect(() => {
    if (tab !== 'bank') return
    let alive = true
    setLoading(true)
    api
      .questions({ subject: bankSubject, topic: topic === 'all' ? undefined : topic, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE })
      .then((r) => {
        if (!alive) return
        setQuestions(r.items)
        setTotal(r.total)
        if (r.topics) setTopics(r.topics)
        setBankMeta((prev) => prev ?? { ok: true, count: r.total, loaded_at: null })
      })
      .catch(() => alive && setQuestions([]))
      .finally(() => alive && setLoading(false))
    return () => {
      alive = false
    }
  }, [tab, bankSubject, topic, page])

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const switchTopic = (t: string) => {
    setTopic(t)
    setPage(1)
  }
  const switchSubject = (s: 'math' | 'physics') => {
    if (s === bankSubject) return
    setBankSubject(s)
    setTopic('all')
    setPage(1)
    setTopics({})
    setQuestions(null)
    setTotal(0)
  }
  const topicLabels = bankSubject === 'math' ? MATH_TOPIC_LABEL : PHYSICS_TOPIC_LABEL
  const topicOrder = bankSubject === 'math' ? MATH_TOPIC_ORDER : PHYSICS_TOPIC_ORDER

  return (
    <div className="panel">
      <div className="bank-head">
        <PanelHead eyebrow="Knowledge" title="知识脉络与题库" sub="数学依据教材知识图谱整理" />
        <div className="seg" style={{ marginLeft: 'auto' }}>
          <button aria-pressed={tab === 'math'} onClick={() => setTab('math')}>
            数学脉络
          </button>
          <button aria-pressed={tab === 'physics'} onClick={() => setTab('physics')}>
            物理脉络
          </button>
          <button aria-pressed={tab === 'bank'} onClick={() => setTab('bank')}>
            题库
          </button>
        </div>
      </div>

      {loading && (
        <div className="hint">
          <Spinner /> 加载中…
        </div>
      )}

      {(tab === 'math' || tab === 'physics') && (
        <>
          {graph[tab] && !graph[tab].verified && (
            <Banner tone="warn">
              物理脉络尚无教材资料支撑，当前按人教 2019 版通用目录自拟，仅作学科导航，不参与判题。
              提供教材/提纲后可替换为正式版本。
            </Banner>
          )}
          {graph[tab]?.lines.map((line) => (
            <details key={line.line} className="line-block" open={tab === 'math' && line.line.includes('函数')}>
              <summary>
                <span className="idx">{line.line}</span>
                <span>{line.desc}</span>
                <span className="desc">{line.chapters.length} 章</span>
              </summary>
              {line.chapters.map((c) => (
                <div key={c.chapter} className="chapter">
                  <h4>
                    {c.chapter}
                    <span className="book">{c.book}</span>
                  </h4>
                  <ul>
                    {c.concepts.map((x) => (
                      <li key={x}>{x}</li>
                    ))}
                  </ul>
                  {c.formulas.length > 0 && (
                    <div style={{ marginTop: 6 }}>
                      {c.formulas.map((f) => (
                        <div key={f} className="hint" style={{ color: 'var(--ink-2)' }}>
                          · <Tex latex={f} />
                        </div>
                      ))}
                    </div>
                  )}
                  {c.methods.length > 0 && (
                    <div className="hint" style={{ marginTop: 6 }}>
                      方法：{c.methods.join(' / ')}
                    </div>
                  )}
                  {c.traps.length > 0 && <div className="traps">易错：{c.traps.join('；')}</div>}
                </div>
              ))}
            </details>
          ))}
          {!graph[tab] && !loading && <EmptyState title="暂无脉络数据" />}
        </>
      )}

      {tab === 'bank' && (
        <>
          {/* 翻页/换专题后把视野拉回这里：既能看到当前筛选，也能看到新一页的第一题 */}
          <div ref={anchorRef}>
            <div className="row" style={{ alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' }}>
              <div className="seg" role="group" aria-label="题库学科">
                <button aria-pressed={bankSubject === 'math'} onClick={() => switchSubject('math')}>
                  数学题库
                </button>
                <button aria-pressed={bankSubject === 'physics'} onClick={() => switchSubject('physics')}>
                  物理题库
                </button>
              </div>
              <span className="hint">
                {bankSubject === 'math' ? '数学 16 个专题 · 1001 题' : '物理 89 个专题 · 1626 题（高一 25 讲 + 寒假 15 讲 + 春季 16 讲 + 高二上 33 讲）'}
              </span>
            </div>
            <Banner tone="info">
              共 {total} 道题
              {topic !== 'all' ? `（${topicLabels[topic] ?? topic} ${topics[topic] ?? 0} 道）` : ''}，
              带标准解节点、易错标签与解析；题库内容只作溯源印证。
              {bankMeta && !bankMeta.ok && ' 题库文件当前未成功加载，请检查 BANK_FILE。'}
            </Banner>

            {/* 数学：横向滚动专题标签；物理 89 个专题用下拉避免标签条过长 */}
            <div className="bank-filters" ref={filtersRef}>
              {bankSubject === 'math' ? (
                <>
                  <button className="chip" aria-pressed={topic === 'all'} onClick={() => switchTopic('all')}>
                    全部 <span className="num">{Object.values(topics).reduce((a, b) => a + b, 0) || total}</span>
                  </button>
                  {topicOrder.filter((t) => (topics[t] ?? 0) > 0).map((t) => (
                    <button key={t} className="chip" aria-pressed={topic === t} onClick={() => switchTopic(t)}>
                      {topicLabels[t]} <span className="num">{topics[t]}</span>
                    </button>
                  ))}
                </>
              ) : (
                <label className="row" style={{ alignItems: 'center', gap: 8 }}>
                  <span className="hint">专题筛选</span>
                  <select
                    aria-label="物理专题筛选"
                    value={topic}
                    onChange={(e) => switchTopic(e.target.value)}
                    style={{
                      border: '1px solid var(--line)',
                      borderRadius: 8,
                      padding: '6px 10px',
                      background: '#fffdf8',
                      color: 'var(--ink)',
                      fontSize: 13,
                      maxWidth: '100%',
                    }}
                  >
                    <option value="all">全部专题（{Object.values(topics).reduce((a, b) => a + b, 0) || total} 题）</option>
                    {topicOrder.filter((t) => (topics[t] ?? 0) > 0).map((t) => (
                      <option key={t} value={t}>
                        {topicLabels[t]}（{topics[t]} 题）
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>

          <div className="bank-list">
            {questions?.map((q) => (
              <div key={q.question_id} className="q-card">
                <div className="spread">
                  <span className="qid">{q.question_id}</span>
                  <div className="row">
                    <Badge tone={q.topic === 'exponential' ? 'accent' : 'info'}>{topicLabels[q.topic] ?? q.topic}</Badge>
                    <Badge tone="neutral">难度 {'★'.repeat(q.difficulty)}</Badge>
                  </div>
                </div>
                <div className="q-stem">
                  <RichText text={q.stem} />
                </div>
                {q.figures?.map((f, i) => (
                  <figure key={i} className="q-figure">
                    <img src={f.url} alt={f.alt} />
                    {f.caption && <figcaption>{f.caption}</figcaption>}
                  </figure>
                ))}
                {q.options && q.options.length > 0 && (
                  <div className="q-options">
                    {q.options.map((o) => (
                      <div key={o.key}>
                        <b>{o.key}.</b> <RichText text={o.text} />
                      </div>
                    ))}
                  </div>
                )}
                <details className="q-solution">
                  <summary className="hint">
                    方法：{q.standard_solution.method} · 答案：<MathText text={q.standard_solution.answer} />
                  </summary>
                  {q.standard_solution.nodes.map((n) => (
                    <div key={n.node_id} className="node-row">
                      <span className="nid">{n.node_id}</span>
                      <div>
                        <div>{n.goal}</div>
                        <div style={{ color: 'var(--ink-3)' }}>
                          <MathText text={n.formula} />
                        </div>
                      </div>
                    </div>
                  ))}
                  {q.analysis && (
                    <div className="hint" style={{ marginTop: 6, lineHeight: 1.7 }}>
                      解析：<RichText text={q.analysis} />
                    </div>
                  )}
                  <div className="hint" style={{ marginTop: 6 }}>
                    知识点：{q.knowledge_points.join(' · ')} · {q.source.license_note}
                  </div>
                </details>
              </div>
            ))}
          </div>

          {!questions?.length && !loading && <EmptyState title="该专题暂无题目" />}

          {total > PAGE_SIZE && (
            <div className="pager">
              <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                上一页
              </button>
              <span className="hint">
                第 {page} / {totalPages} 页 · 共 {total} 题
              </span>
              <button
                className="btn btn-ghost btn-sm"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                下一页
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}


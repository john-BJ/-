import { useEffect, useState } from 'react'
import { logout, platformMode, requestIdentityLogin, restoreSession, subscribeIdentity, type PublicUser } from './lib/api'
import { useFlow } from './store/useFlow'
import { LoginView } from './pages/LoginView'
import { UploadView } from './pages/UploadView'
import { RecognizeView } from './pages/RecognizeView'
import { ConfirmView } from './pages/ConfirmView'
import { GradeView } from './pages/GradeView'
import { BankView } from './pages/BankView'
import { LedgerView } from './pages/LedgerView'
import { ReviewView } from './pages/ReviewView'
import { FeynmanView } from './pages/FeynmanView'
import { ReviewResultView } from './pages/ReviewResultView'
import { SettingsPanel } from './components/SettingsPanel'
import { useLayoutTier } from './features/responsive/useLayoutTier'
import { Badge, Banner, Spinner, Stepper } from './components/ui'

const STEPS = ['拍照上传', '双通道识别', '回显确认', '首次批改']
type View = 'flow' | 'ledger' | 'review' | 'feynman' | 'bank'

export default function App() {
  const [user, setUser] = useState<PublicUser | null>(null)
  const [version, setVersion] = useState(0)
  const [sessionError, setSessionError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    let sequence = 0
    async function sync(changed: boolean) {
      const current = ++sequence
      if (changed) { setUser(null); setVersion((value) => value + 1) }
      setSessionError(null)
      try {
        const next = await restoreSession()
        if (live && sequence === current) setUser(next)
      } catch (error) {
        if (live && sequence === current && !(error instanceof DOMException && error.name === 'AbortError')) {
          setSessionError(error instanceof Error ? error.message : '会话读取失败，可稍后重试')
        }
      }
    }
    const unsubscribe = subscribeIdentity(() => { void sync(true) })
    void sync(false)
    return () => { live = false; sequence++; unsubscribe() }
  }, [])
  return <Lesson key={version} user={user} setUser={setUser} sessionError={sessionError} />
}

function Lesson({ user, setUser, sessionError }: { user: PublicUser | null; setUser: (user: PublicUser | null) => void; sessionError: string | null }) {
  useLayoutTier()
  const flow = useFlow()
  const { state } = flow
  const [view, setView] = useState<View>('flow')
  const [feynmanGradeId, setFeynmanGradeId] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  useEffect(() => { void flow.bootstrap() }, [flow.bootstrap])

  function handleLogout() {
    if (platformMode) { requestIdentityLogin(); return }
    logout()
    flow.reset()
    setUser(null)
    setSettingsOpen(false)
    setView('flow')
  }
  function openFeynman(id: string) { setFeynmanGradeId(id); setView('feynman') }
  function startRedo(id: string) { flow.startRedo(id); setView('flow') }
  const stepIndex = state.phase === 'recognizing' ? 1 : state.phase === 'confirming' ? 2 : ['grading', 'graded', 'reviewed'].includes(state.phase) ? 3 : 0

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="brand-mark">错</span><div className="brand-text"><h1>错题本 · 费曼融合</h1><p>V4 · 诊断 + 掌握度验证</p></div></div>
        <nav className="tabs" role="tablist">
          <button aria-selected={view === 'flow'} onClick={() => setView('flow')}>批改台</button>
          <button aria-selected={view === 'ledger'} onClick={() => setView('ledger')}>台账</button>
          <button aria-selected={view === 'review'} onClick={() => setView('review')}>今日复习</button>
          <button aria-selected={view === 'bank'} onClick={() => setView('bank')}>知识脉络</button>
        </nav>
        <span className={`mode-chip${state.meta?.is_mock ? '' : ' live'}`} title={state.meta?.mode.provider}><i className="dot" />{state.meta ? state.meta.is_mock ? '演示模式' : '真实模型' : '连接中'}</span>
        {user ? <button className="user-chip" onClick={() => setSettingsOpen(true)} title="账号与设置"><span className="avatar-sm">{user.display_name.slice(0, 1)}</span><span className="user-name">{user.display_name}</span></button> : platformMode ? <button className="btn" onClick={requestIdentityLogin}>登录</button> : null}
      </header>
      <main className="shell">
        {(sessionError || state.sessionError) && <Banner tone="err">{sessionError || state.sessionError}</Banner>}
        {view === 'bank' && <BankView />}
        {view !== 'bank' && !user && <LoginView onAuthed={setUser} />}
        {user && view === 'ledger' && <LedgerView onFeynman={openFeynman} onRedo={startRedo} onOpenRecord={openFeynman} />}
        {user && view === 'review' && <ReviewView onRedo={startRedo} onOpenRecord={openFeynman} />}
        {user && view === 'feynman' && feynmanGradeId && <FeynmanView gradeTaskId={feynmanGradeId} onBack={() => setView('ledger')} />}
        {user && view === 'flow' && <>
          {state.redoOf && <Banner tone="info"><Badge tone="accent">复做模式</Badge> 识别确认后按节点逐条判题。<button className="btn btn-sm" onClick={flow.reset}>退出复做</button></Banner>}
          <Stepper steps={STEPS} current={stepIndex} />
          {state.phase === 'boot' && <div className="panel"><Spinner /> 正在加载…</div>}
          {state.phase === 'upload' && <UploadView flow={flow} />}
          {state.phase === 'recognizing' && <RecognizeView flow={flow} />}
          {state.phase === 'grading' && <div className="panel progress-wrap" style={{ textAlign: 'center' }}><div className="progress-hero"><div className="eyebrow">{state.redoOf ? 'Review' : 'Grading'}</div><h2>{state.redoOf ? '复做判题中' : '批改中'}</h2><p>{state.stageText || '正在处理'}</p></div><div className="bar"><i style={{ width: `${state.task?.progress ?? 20}%` }} /></div><div className="hint"><Spinner /> 已确认 v{state.confirm?.version ?? 1}</div></div>}
          {state.phase === 'confirming' && <ConfirmView flow={flow} />}
          {state.phase === 'graded' && state.grade && <GradeView flow={flow} onFeynman={openFeynman} onRedo={startRedo} />}
          {state.phase === 'reviewed' && <ReviewResultView flow={flow} onBack={() => setView('review')} />}
        </>}
      </main>
      <footer className="footnote">拍照 → 双通道识别 → 回显确认 → 定位与批改 → 复习判题 → 费曼重讲</footer>
      {user && <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} user={user} onLogout={handleLogout} />}
    </div>
  )
}

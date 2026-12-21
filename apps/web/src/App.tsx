import { useEffect, useRef, useState } from 'react'
import { api, getActiveProfileId, logout, restoreSession, setActiveProfile, type Profile, type PublicUser } from './lib/api'
import { navigate, useRoute } from './lib/router'
import { useFlow } from './store/useFlow'
import { LoginView } from './pages/LoginView'
import { UploadView } from './pages/UploadView'
import { RecognizeView } from './pages/RecognizeView'
import { ConfirmView } from './pages/ConfirmView'
import { GradeView } from './pages/GradeView'
import { BankView } from './pages/BankView'
import { LedgerView } from './pages/LedgerView'
import { LedgerDetailView } from './pages/LedgerDetailView'
import { ReviewView } from './pages/ReviewView'
import { FeynmanView } from './pages/FeynmanView'
import { ReviewResultView } from './pages/ReviewResultView'
import { CopyView } from './pages/CopyView'
import { MultiResultView } from './pages/MultiResultView'
import { SettingsPanel } from './components/SettingsPanel'
import { TermsGate } from './components/TermsGate'
import { LocateChoiceCard } from './components/LocateChoiceCard'
import { ProfileSwitcher } from './components/ProfileSwitcher'
import { ProfileManager } from './components/ProfileManager'
import { useLayoutTier } from './features/responsive/useLayoutTier'
import { Badge, Banner, Spinner, Stepper } from './components/ui'
import { CalendarIcon, CameraIcon, CompassIcon, ListIcon } from './components/Icons'

const STEPS = ['拍题', '识别', '确认', '批改']

export default function App() {
  useLayoutTier()
  const flow = useFlow()
  const { state } = flow
  const route = useRoute()
  const [user, setUser] = useState<PublicUser | null>(null)
  const [ready, setReady] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [activeProfileId, setActiveProfileIdState] = useState('')
  const [defaultProfileId, setDefaultProfileId] = useState('')
  const [profilesReady, setProfilesReady] = useState(false)
  const [profileManagerOpen, setProfileManagerOpen] = useState(false)
  const [profileNotice, setProfileNotice] = useState<string | null>(null)
  /** null=未知/无需门槛；false=协议版本落后，需重新勾选 */
  const [termsOk, setTermsOk] = useState<boolean | null>(null)
  const booted = useRef(false)

  /** 拉取未归档档案并按「本地记住的 id → 默认档案」确定 activeProfileId（设置到 api 层后才渲染业务页） */
  async function loadProfiles(showNotice = false) {
    const res = await api.profilesList(false)
    const list = res.items ?? []
    const remembered = getActiveProfileId()
    const hitRemembered = remembered ? list.find((p) => p.profile_id === remembered) : undefined
    const chosen = hitRemembered ?? list.find((p) => p.profile_id === res.default_profile_id) ?? list[0]
    if (showNotice && remembered && !hitRemembered) {
      setProfileNotice('上次使用的学习档案已不可用，已切换到默认档案。')
    }
    setProfiles(list)
    setDefaultProfileId(res.default_profile_id ?? '')
    if (chosen) {
      setActiveProfile(chosen.profile_id)
      setActiveProfileIdState(chosen.profile_id)
    } else {
      setActiveProfile(null)
      setActiveProfileIdState('')
    }
    setProfilesReady(true)
    return chosen
  }

  useEffect(() => {
    if (booted.current) return
    booted.current = true
    restoreSession()
      .then(async (u) => {
        setUser(u)
        if (!u) {
          setProfilesReady(true)
          return
        }
        try {
          await loadProfiles(true)
        } catch {
          setProfilesReady(true)
        }
        try {
          const me = await api.me()
          setTermsOk(me.terms.accepted)
        } catch {
          setTermsOk(true)
        }
      })
      .finally(() => setReady(true))
    void flow.bootstrap()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 登录成功后：先取档案确定 activeProfileId，再由主界面按 key 挂载业务页（避免旧档案请求串写） */
  async function handleAuthed(u: PublicUser) {
    setUser(u)
    setProfilesReady(false)
    setProfileNotice(null)
    setTermsOk(null)
    try {
      await loadProfiles(true)
      const me = await api.me()
      setTermsOk(me.terms.accepted)
    } catch {
      setTermsOk(true)
      setProfilesReady(true)
    }
  }

  // 批改完成后把 task_id 写进 URL：刷新/分享都能回到这道题（BUG-17）
  useEffect(() => {
    if (state.phase === 'graded' && state.grade?.task_id && route.name === 'flow') {
      navigate(`/grade/${state.grade.task_id}`, { silent: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.phase, state.grade?.task_id])

  // 确认页有未提交编辑时，切换视图先确认（BUG-17）
  const confirmDirty = state.phase === 'confirming'
  const guard = (fn: () => void) => {
    if (confirmDirty && !window.confirm('确认页还有未提交的修改，离开将丢失。确定离开？')) return
    fn()
  }

  useEffect(() => {
    if (!confirmDirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [confirmDirty])

  function handleLogout() {
    void logout()
    flow.reset()
    setUser(null)
    setTermsOk(null)
    setSettingsOpen(false)
    setProfileManagerOpen(false)
    setProfiles([])
    setActiveProfileIdState('')
    setDefaultProfileId('')
    setActiveProfile(null)
    setProfileNotice(null)
    navigate('/flow', { replace: true })
  }

  /** 上传/识别/确认/定位候选确认/批改期间禁止切换档案（含未提交编辑），并提示用户 */
  const flowBusy =
    Boolean(state.uploading) ||
    state.phase === 'recognizing' ||
    state.phase === 'confirming' ||
    state.phase === 'locating' ||
    state.phase === 'grading'

  function handleSwitchProfile(id: string) {
    if (!id || id === activeProfileId) return
    if (flowBusy) {
      setProfileNotice('当前有正在上传、识别、确认或批改中的题目，请完成或退出后再切换学习档案。')
      return
    }
    setActiveProfile(id)
    setActiveProfileIdState(id)
    setProfileManagerOpen(false)
    setProfileNotice(null)
    flow.reset()
    navigate('/flow', { replace: true })
  }

  function switchToDefaultProfile() {
    const def = profiles.find((p) => p.profile_id === defaultProfileId) ?? profiles.find((p) => p.is_default) ?? profiles[0]
    if (!def) return
    setActiveProfile(def.profile_id)
    setActiveProfileIdState(def.profile_id)
    setProfileManagerOpen(false)
    flow.reset()
    navigate('/flow', { replace: true })
  }

  const tab = route.name === 'ledger-detail' ? 'ledger' : route.name === 'grade' ? 'flow' : route.name

  const stepIndex =
    state.phase === 'upload'
      ? 0
      : state.phase === 'recognizing'
        ? 1
        : state.phase === 'multi' || state.phase === 'confirming' || state.phase === 'locating'
          ? 2
          : state.phase === 'grading' || state.phase === 'graded' || state.phase === 'reviewed'
            ? 3
            : 0

  if (!ready) {
    return (
      <div className="boot-screen">
        <Spinner /> <span className="hint">正在连接服务端…</span>
      </div>
    )
  }

  if (!user) {
    return (
      <>
        <header className="topbar">
          <div className="brand">
            <span className="brand-mark">错</span>
            <div className="brand-text">
              <h1>错题本 · 费曼融合</h1>
              <p>拍照诊断错题 · 复习验证掌握</p>
            </div>
          </div>
          {state.meta?.is_mock && (
            <span className="mode-chip" style={{ marginLeft: 'auto' }}>
              <i className="dot" />
              演示模式
            </span>
          )}
        </header>
        <main className="shell">
          <LoginView onAuthed={(u) => void handleAuthed(u)} />
        </main>
        <footer className="footnote">
          拍照 → 识别 → 确认 → 定位批改 → 艾宾浩斯复习 → 费曼两轮 → PDF 归档
        </footer>
      </>
    )
  }

  if (user && termsOk === false) {
    return (
      <TermsGate
        onAccepted={() => setTermsOk(true)}
        onLogout={handleLogout}
      />
    )
  }

  // 档案未确定前不渲染业务页：避免首屏请求带错/漏 X-Profile-Id
  if (user && !profilesReady) {
    return (
      <div className="boot-screen">
        <Spinner /> <span className="hint">正在加载学习档案…</span>
      </div>
    )
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">错</span>
          <div className="brand-text">
            <h1>错题本 · 费曼融合</h1>
            <p>拍照诊断错题 · 复习验证掌握</p>
          </div>
        </div>

        <nav className="tabs" role="tablist">
          <button aria-selected={tab === 'flow'} onClick={() => guard(() => navigate('/flow'))}>
            批改台
          </button>
          <button aria-selected={tab === 'ledger'} onClick={() => guard(() => navigate('/ledger'))}>
            台账
          </button>
          <button aria-selected={tab === 'review'} onClick={() => guard(() => navigate('/review'))}>
            今日复习
          </button>
          <button aria-selected={tab === 'bank'} onClick={() => guard(() => navigate('/bank'))}>
            知识脉络
          </button>
        </nav>

        {state.meta?.is_mock && (
          <span className="mode-chip" title={state.meta.mode.provider}>
            <i className="dot" />
            演示模式
          </span>
        )}

        <ProfileSwitcher
          profiles={profiles}
          activeProfileId={activeProfileId}
          busy={flowBusy}
          onSwitch={handleSwitchProfile}
          onManage={() => setProfileManagerOpen(true)}
        />

        <button className="user-chip" onClick={() => setSettingsOpen(true)} title="账号与设置">
          <span className="avatar-sm">{user.display_name.slice(0, 1)}</span>
          <span className="user-name">{user.display_name}</span>
        </button>
      </header>

      <main className="shell" key={activeProfileId}>
        {profileNotice && (
          <Banner tone="warn">
            {profileNotice}
            <button className="btn btn-sm" style={{ marginLeft: 10 }} onClick={() => setProfileNotice(null)}>
              知道了
            </button>
          </Banner>
        )}
        {state.sessionError && <Banner tone="err">服务端连接失败：{state.sessionError}</Banner>}

        {route.name === 'bank' && <BankView />}

        {route.name === 'ledger' && (
          <LedgerView
            onDetail={(id) => navigate(`/ledger/${id}`)}
            onGrade={(id) => navigate(`/grade/${id}`)}
            onFeynman={(id) => navigate(`/feynman/${id}`)}
            onRedo={(id) => {
              flow.startRedo(id)
              navigate('/flow')
            }}
            onCopy={(id) => navigate(`/copy/${id}`)}
          />
        )}

        {route.name === 'ledger-detail' && (
          <LedgerDetailView
            gradeTaskId={route.id}
            onBack={() => navigate('/ledger')}
            onGrade={() => navigate(`/grade/${route.id}`)}
            onFeynman={() => navigate(`/feynman/${route.id}`)}
            onRedo={() => {
              flow.startRedo(route.id)
              navigate('/flow')
            }}
            onCopy={() => navigate(`/copy/${route.id}`)}
          />
        )}

        {route.name === 'copy' && (
          <CopyView
            gradeTaskId={route.id}
            onBack={() => navigate('/ledger')}
            onDetail={(id) => navigate(`/ledger/${id}`)}
          />
        )}

        {route.name === 'review' && (
          <ReviewView
            onGrade={(id) => navigate(`/grade/${id}`)}
            onRedo={(id) => {
              flow.startRedo(id)
              navigate('/flow')
            }}
          />
        )}

        {route.name === 'feynman' && (
          <FeynmanView gradeTaskId={route.id} onBack={() => navigate(`/ledger/${route.id}`)} />
        )}

        {route.name === 'grade' && (
          <GradePage
            id={route.id}
            flow={flow}
            onBack={() => navigate('/ledger')}
            onFeynman={(id) => navigate(`/feynman/${id}`)}
            onRedo={(id) => {
              flow.startRedo(id)
              navigate('/flow')
            }}
          />
        )}

        {route.name === 'flow' && (
          <>
            {state.redoOf && (
              <Banner tone="info">
                <Badge tone="accent">复做模式</Badge> 这次是复习复做：识别确认后按<b>节点逐条判题</b>，不再做首次批改。
                <button className="btn btn-sm" style={{ marginLeft: 10 }} onClick={flow.reset}>
                  退出复做
                </button>
              </Banner>
            )}
            <Stepper steps={STEPS} current={stepIndex} />

            {state.phase === 'boot' && (
              <div className="panel" style={{ textAlign: 'center', padding: 60 }}>
                <Spinner /> <span className="hint">正在加载…</span>
              </div>
            )}

            {state.phase === 'upload' && <UploadView flow={flow} />}
            {state.phase === 'recognizing' && <RecognizeView flow={flow} />}

            {state.phase === 'grading' && (
              <div className="panel progress-wrap" style={{ textAlign: 'center' }}>
                <div className="progress-hero">
                  <div className="eyebrow">{state.redoOf ? '复做判题' : '首次批改'}</div>
                  <h2>{state.redoOf ? '复做判题中' : '批改中'}</h2>
                  <p>{state.stageText || '正在处理'}</p>
                </div>
                <div className="bar">
                  <i style={{ width: `${state.task?.progress ?? 20}%` }} />
                </div>
                <div className="hint">
                  <Spinner /> 已确认 v{state.confirm?.version ?? 1}
                </div>
              </div>
            )}

            {state.phase === 'multi' && <MultiResultView flow={flow} />}
            {state.phase === 'confirming' && <ConfirmView flow={flow} />}
            {state.phase === 'locating' && state.locate && <LocateChoiceCard flow={flow} />}
            {state.phase === 'graded' && state.grade && (
              <GradeView
                flow={flow}
                onFeynman={(id) => navigate(`/feynman/${id}`)}
                onRedo={(id) => {
                  flow.startRedo(id)
                  navigate('/flow')
                }}
              />
            )}
            {state.phase === 'reviewed' && (
              <ReviewResultView flow={flow} onBack={() => navigate('/review')} />
            )}
          </>
        )}
      </main>

      <nav className="tabbar" aria-label="主导航">
        <button
          className={tab === 'flow' ? 'active' : ''}
          aria-current={tab === 'flow' ? 'page' : undefined}
          onClick={() => guard(() => navigate('/flow'))}
        >
          <CameraIcon size={20} />
          <span>批改台</span>
        </button>
        <button
          className={tab === 'ledger' ? 'active' : ''}
          aria-current={tab === 'ledger' ? 'page' : undefined}
          onClick={() => guard(() => navigate('/ledger'))}
        >
          <ListIcon size={20} />
          <span>台账</span>
        </button>
        <button
          className={tab === 'review' ? 'active' : ''}
          aria-current={tab === 'review' ? 'page' : undefined}
          onClick={() => guard(() => navigate('/review'))}
        >
          <CalendarIcon size={20} />
          <span>今日复习</span>
        </button>
        <button
          className={tab === 'bank' ? 'active' : ''}
          aria-current={tab === 'bank' ? 'page' : undefined}
          onClick={() => guard(() => navigate('/bank'))}
        >
          <CompassIcon size={20} />
          <span>知识脉络</span>
        </button>
      </nav>

      <footer className="footnote">
        拍下错题 → 识别与确认 → 定位首错步 → 艾宾浩斯复习 → 费曼两轮重讲 → PDF 归档
      </footer>
      {state.toast && (
        <div className="toast" role="status">
          {state.toast}
        </div>
      )}

      <SettingsPanel
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        user={user}
        activeProfile={profiles.find((p) => p.profile_id === activeProfileId) ?? null}
        onLogout={handleLogout}
      />
      <ProfileManager
        open={profileManagerOpen}
        onClose={() => setProfileManagerOpen(false)}
        activeProfileId={activeProfileId}
        defaultProfileId={defaultProfileId}
        onChanged={async () => {
          await loadProfiles(false)
        }}
        onSwitchToDefault={switchToDefaultProfile}
      />
    </div>
  )
}

/** 直达/刷新进入批改结果：先按 task_id 复原，再复用同一个只读批改视图 */
function GradePage({
  id,
  flow,
  onBack,
  onFeynman,
  onRedo,
}: {
  id: string
  flow: ReturnType<typeof useFlow>
  onBack: () => void
  onFeynman: (id: string) => void
  onRedo: (id: string) => void
}) {
  const loaded = flow.state.grade?.task_id === id
  useEffect(() => {
    if (!loaded) void flow.hydrateFromTask(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  if (!loaded) {
    return (
      <div className="panel" style={{ textAlign: 'center', padding: 50 }}>
        {flow.state.error ? (
          <Banner tone="err">{flow.state.error.detail ?? flow.state.error.title}</Banner>
        ) : (
          <>
            <Spinner /> <span className="hint">正在加载批改结果…</span>
          </>
        )}
        <div className="row" style={{ justifyContent: 'center', marginTop: 12 }}>
          <button className="btn" onClick={onBack}>
            回台账
          </button>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="row" style={{ marginBottom: 10 }}>
        <button className="btn btn-sm" onClick={onBack}>
          ← 返回台账
        </button>
        <span className="hint">这是已保存的批改记录，仅供回看。</span>
      </div>
      <GradeView flow={flow} onFeynman={onFeynman} onRedo={onRedo} />
    </>
  )
}

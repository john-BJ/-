import { useState } from 'react'
import { ApiError, loginDemo, loginWithPassword, registerAccount, platformMode, requestIdentityLogin, type PublicUser } from '../lib/api'
import { Banner, Spinner } from '../components/ui'

export function LoginView({ onAuthed }: { onAuthed: (user: PublicUser) => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onAuthed(mode === 'login' ? await loginWithPassword(email.trim(), password) : await registerAccount(email.trim(), password, name))
    } catch (failure) { setError((failure as ApiError).message) } finally { setBusy(false) }
  }
  async function demo() {
    setBusy(true)
    setError(null)
    try { onAuthed(await loginDemo()) } catch (failure) { setError((failure as ApiError).message) } finally { setBusy(false) }
  }

  return <div className="auth-wrap">
    <section className="auth-card">
      <div className="auth-brand"><span className="brand-mark">错</span><div><h1>错题本 · 费曼融合</h1><p className="hint">识别结果需由你确认后才进入批改</p></div></div>
      {platformMode ? <>
        <p>上传图片、读取错题和提交讲解前，请确认学生身份。</p>
        <button className="btn btn-primary btn-lg btn-block" onClick={requestIdentityLogin}>选择学生身份</button>
        <p className="hint">关闭身份框后仍可查看知识脉络；再次点击可继续登录。</p>
      </> : <>
        <div className="seg auth-seg"><button aria-pressed={mode === 'login'} onClick={() => setMode('login')}>登录</button><button aria-pressed={mode === 'register'} onClick={() => setMode('register')}>注册</button></div>
        {error && <Banner tone="err">{error}</Banner>}
        <form onSubmit={submit} className="stack" style={{ gap: 12 }}>
          {mode === 'register' && <label className="field-block"><span className="field-label">昵称（可选）</span><input className="field" value={name} maxLength={20} onChange={(event) => setName(event.target.value)} /></label>}
          <label className="field-block"><span className="field-label">邮箱</span><input className="field" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
          <label className="field-block"><span className="field-label">密码</span><input className="field" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={6} value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          <button className="btn btn-primary btn-lg btn-block" disabled={busy} type="submit">{busy && <Spinner />}{mode === 'login' ? '登录' : '创建账号'}</button>
        </form>
        <div className="auth-divider"><span>或</span></div>
        <button className="btn btn-block" onClick={() => void demo()} disabled={busy}>用演示账号体验（demo@cuoti.local）</button>
        <p className="hint">每个账号的错题、确认结果、批改记录互相隔离。</p>
      </>}
    </section>
    <aside className="auth-side"><div className="eyebrow">学习流程</div><h2>一道错题，逐步核对</h2><ol className="auth-steps"><li><b>① 拍照上传</b><span>校正、压缩并保存图片</span></li><li><b>② 双通道识别</b><span>识别印刷题干与手写过程</span></li><li><b>②b 回显确认</b><span>逐条核对并裁定冲突</span></li><li><b>③④ 定位与批改</b><span>题库优先，未命中时标注模型独立解答</span></li></ol></aside>
  </div>
}

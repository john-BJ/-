import { useEffect, useState } from 'react'
import {
  api,
  ApiError,
  checkUsername,
  loginWithPassword,
  registerAccount,
  USERNAME_RE,
  type PublicUser,
  type TermsDoc,
} from '../lib/api'
import type { Meta } from '../lib/types'
import { Banner, Spinner } from '../components/ui'
import { Modal } from '../components/Modal'

type Mode = 'login' | 'register'

type NameCheck = {
  status: 'idle' | 'checking' | 'ok' | 'taken' | 'invalid' | 'error'
  msg?: string
}

export function LoginView({ onAuthed }: { onAuthed: (u: PublicUser) => void }) {
  const [mode, setMode] = useState<Mode>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [password2, setPassword2] = useState('')
  const [name, setName] = useState('')
  const [nameCheck, setNameCheck] = useState<NameCheck>({ status: 'idle' })
  const [busy, setBusy] = useState<'form' | 'demo' | null>(null)
  const [error, setError] = useState<{ msg: string; hint?: string } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [meta, setMeta] = useState<Meta | null>(null)
  const [terms, setTerms] = useState<TermsDoc | null>(null)
  const [termsError, setTermsError] = useState<string | null>(null)
  const [accepted, setAccepted] = useState(false)
  const [showTerms, setShowTerms] = useState(false)

  useEffect(() => {
    api
      .meta()
      .then(setMeta)
      .catch(() => undefined)
    api
      .terms()
      .then(setTerms)
      .catch((e) => setTermsError(e instanceof Error ? e.message : '协议加载失败'))
  }, [])

  /** 注册模式：账户名输入完成（防抖 350ms）后自动检测是否已被占用 */
  useEffect(() => {
    if (mode !== 'register') return
    const u = username.trim()
    if (!u) {
      setNameCheck({ status: 'idle' })
      return
    }
    if (!USERNAME_RE.test(u)) {
      setNameCheck({
        status: 'invalid',
        msg: u.length < 6 ? '账户名至少 6 位' : u.length > 15 ? '账户名最多 15 位' : '仅可包含中文、字母、数字或下划线',
      })
      return
    }
    setNameCheck({ status: 'checking', msg: '正在检测账户名是否可用…' })
    let cancelled = false
    const timer = setTimeout(() => {
      checkUsername(u)
        .then((r) => {
          if (cancelled) return
          if (!r.valid) setNameCheck({ status: 'invalid', msg: r.reason ?? '账户名不符合要求' })
          else if (r.available) setNameCheck({ status: 'ok', msg: '该账户名可用' })
          else setNameCheck({ status: 'taken', msg: r.reason ?? '该账户名已被占用，请换一个' })
        })
        .catch(() => {
          if (!cancelled) setNameCheck({ status: 'error', msg: '暂时无法检测账户名，提交时会再次校验' })
        })
    }, 350)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [username, mode])

  /** 登录/注册即勾选：未同意则不提交任何凭据 */
  function guardConsent(): boolean {
    if (!accepted) {
      setError({
        msg: '请先阅读并勾选同意《用户服务协议》',
        hint: '协议包含题目入库与使用规则，未同意无法继续使用',
      })
      return false
    }
    if (!terms) {
      setError({ msg: termsError ?? '协议尚未加载，请刷新页面重试' })
      return false
    }
    return true
  }

  /** 注册前置校验：账户名合规、未被占用、两次密码一致 */
  function guardRegister(): boolean {
    const u = username.trim()
    if (!USERNAME_RE.test(u)) {
      setError({
        msg: '账户名需为 6–15 位，仅可包含中文、字母、数字或下划线',
        hint: '例如：xiaoming_01',
      })
      return false
    }
    if (nameCheck.status === 'taken') {
      setError({ msg: '该账户名已被占用，请换一个', hint: '换一个账户名后会自动重新检测' })
      return false
    }
    if (password.length < 6) {
      setError({ msg: '密码至少 6 位' })
      return false
    }
    if (password !== password2) {
      setError({ msg: '两次输入的密码不一致', hint: '请重新确认第二次输入的密码' })
      return false
    }
    return true
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setNotice(null)
    if (!guardConsent()) return
    if (mode === 'register' && !guardRegister()) return
    setBusy('form')
    try {
      const consent = { terms_version: terms!.version, accepted: true }
      if (mode === 'login') {
        const signed = await loginWithPassword(username.trim(), password, consent)
        const { terms: _t, ...user } = signed
        onAuthed(user as PublicUser)
      } else {
        const r = await registerAccount(username.trim(), password, password2, name, consent)
        // 注册成功不自动登录：切到登录入口并预填账户名，由用户用账户名 + 密码登录
        setNotice(r.message ?? '注册成功，请使用该账户名登录')
        setPassword('')
        setPassword2('')
        setName('')
        setNameCheck({ status: 'idle' })
        setMode('login')
      }
    } catch (err) {
      const e2 = err as ApiError
      setError({ msg: e2.message ?? '操作失败', hint: e2.hint })
      if (mode === 'register' && e2.code === 'USERNAME_TAKEN') {
        setNameCheck({ status: 'taken', msg: '该账户名已被占用，请换一个' })
      }
    } finally {
      setBusy(null)
    }
  }

  async function demo() {
    setError(null)
    if (!guardConsent()) return
    setBusy('demo')
    try {
      const signed = await loginWithPassword('demo123', 'demo1234', {
        terms_version: terms!.version,
        accepted: true,
      })
      const { terms: _t, ...user } = signed
      onAuthed(user as PublicUser)
    } catch (err) {
      setError({ msg: (err as ApiError).message ?? '演示账号登录失败' })
    } finally {
      setBusy(null)
    }
  }

  const pwdMismatch = mode === 'register' && password2.length > 0 && password !== password2
  const nameCheckColor =
    nameCheck.status === 'ok'
      ? 'var(--ok, #2f6f4e)'
      : nameCheck.status === 'taken' || nameCheck.status === 'invalid'
        ? 'var(--danger, #b3261e)'
        : 'var(--text-muted, #6b665c)'

  return (
    <div className="auth-wrap">
      <section className="auth-card">
        <div className="auth-brand">
          <span className="brand-mark">错</span>
          <div>
            <h1>错题本 · 费曼融合</h1>
            <p className="hint">错题 × 费曼融合</p>
          </div>
        </div>

        <div className="seg auth-seg">
          <button
            aria-pressed={mode === 'login'}
            onClick={() => {
              setMode('login')
              setError(null)
            }}
          >
            登录
          </button>
          <button
            aria-pressed={mode === 'register'}
            onClick={() => {
              setMode('register')
              setError(null)
              setNotice(null)
            }}
          >
            注册
          </button>
        </div>

        {notice && <Banner tone="ok">{notice}</Banner>}
        {termsError && !terms && (
          <Banner tone="warn">协议文本未就绪：{termsError}（请部署方补齐 docs/legal）</Banner>
        )}
        {error && (
          <Banner tone="err">
            {error.msg}
            {error.hint && (
              <div className="hint" style={{ marginTop: 4 }}>
                {error.hint}
              </div>
            )}
          </Banner>
        )}

        <form onSubmit={submit} className="stack" style={{ gap: 12 }}>
          <label className="field-block">
            <span className="field-label">账户名{mode === 'register' ? '（6–15 位）' : ''}</span>
            <input
              className="field"
              type="text"
              autoComplete="username"
              required
              maxLength={15}
              value={username}
              placeholder={mode === 'register' ? '6–15 位中文、字母、数字或下划线' : '请输入注册时的账户名'}
              onChange={(e) => setUsername(e.target.value)}
            />
            {mode === 'register' && nameCheck.status !== 'idle' && (
              <div className="hint" style={{ marginTop: 4, color: nameCheckColor }}>
                {nameCheck.status === 'ok' ? '✓ ' : nameCheck.status === 'taken' || nameCheck.status === 'invalid' ? '✗ ' : ''}
                {nameCheck.msg}
              </div>
            )}
          </label>

          {mode === 'register' && (
            <label className="field-block">
              <span className="field-label">昵称（可选）</span>
              <input
                className="field"
                value={name}
                maxLength={20}
                placeholder="怎么称呼你"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
          )}

          <label className="field-block">
            <span className="field-label">密码</span>
            <input
              className="field"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              required
              minLength={6}
              value={password}
              placeholder="至少 6 位"
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>

          {mode === 'register' && (
            <label className="field-block">
              <span className="field-label">确认密码</span>
              <input
                className="field"
                type="password"
                autoComplete="new-password"
                required
                minLength={6}
                value={password2}
                placeholder="再输入一次密码"
                onChange={(e) => setPassword2(e.target.value)}
              />
              {pwdMismatch && (
                <div className="hint" style={{ marginTop: 4, color: 'var(--danger, #b3261e)' }}>
                  ✗ 两次输入的密码不一致
                </div>
              )}
            </label>
          )}

          <label className="checkline">
            <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
            <span>
              我已阅读并同意
              <button type="button" className="link-btn" onClick={() => setShowTerms(true)}>
                《用户服务协议》
              </button>
              （含<strong>题目入库与使用规则</strong>：未命中原题时会写入题库，供全站复用）
            </span>
          </label>

          <button
            className="btn btn-primary btn-lg btn-block"
            disabled={busy !== null || !accepted}
            type="submit"
          >
            {busy === 'form' ? <Spinner /> : null}
            {mode === 'login' ? '登录' : '注册并创建账号'}
          </button>
        </form>

        <div className="auth-divider">
          <span>或</span>
        </div>

        <button className="btn btn-block" onClick={() => void demo()} disabled={busy !== null || !accepted}>
          {busy === 'demo' ? <Spinner /> : null}
          用演示账号体验（demo123）
        </button>

        <p className="hint" style={{ marginTop: 14, lineHeight: 1.7 }}>
          每个账号的错题、确认结果、批改记录互相隔离；换设备登录后数据从服务端读取。
          注册请填写 6–15 位账户名并两次输入密码；登录只需账户名和密码，无需邮箱。
        </p>
      </section>

      <aside className="auth-side">
        <div className="eyebrow">What you get</div>
        <h2>一道错题，四步走完</h2>
        <ol className="auth-steps">
          <li>
            <b>① 拍照上传</b>
            <span>EXIF 校正、降采样、感知哈希去重后归档</span>
          </li>
          <li>
            <b>② 双通道识别</b>
            <span>DeepSeek-OCR 转写版面文字，GLM-5.3-Flash 读手写过程</span>
          </li>
          <li>
            <b>②b 回显确认</b>
            <span>左图右文逐条核对，冲突必须裁定，确认后才生效</span>
          </li>
          <li>
            <b>③④ 定位与批改</b>
            <span>题库优先，未命中走模型自解并明确标注</span>
          </li>
        </ol>
        <div className="auth-note">
          <div className="row" style={{ gap: 8 }}>
            <span className={`mode-chip${meta?.is_mock ? '' : ' live'}`}>
              <i className="dot" />
              {meta ? (meta.is_mock ? '演示模式' : '真实模型') : '连接中'}
            </span>
            <span className="hint">存储：服务端 · 多用户隔离</span>
          </div>
          <p className="hint" style={{ marginTop: 8 }}>
            已实现 ①–⑥ 与错题台账；PDF 归档与整卷导入暂未开放。
          </p>
        </div>
      </aside>

      <Modal
        open={showTerms && Boolean(terms)}
        onClose={() => setShowTerms(false)}
        title={`用户服务协议 · ${terms?.version ?? ''}`}
        subtitle={
          terms
            ? `生效日期 ${terms.effective_at}${terms.operator ? ` · ${terms.operator}` : ' · 运营主体待确认'}`
            : undefined
        }
      >
        <pre className="terms-body">{terms?.body_md ?? ''}</pre>
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
          <button
            className="btn btn-primary"
            onClick={() => {
              setAccepted(true)
              setShowTerms(false)
            }}
          >
            我已阅读并同意
          </button>
        </div>
      </Modal>
    </div>
  )
}

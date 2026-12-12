import { useEffect, useState } from 'react'
import {
  api,
  ApiError,
  loginWithPassword,
  registerAccount,
  type PublicUser,
  type TermsDoc,
} from '../lib/api'
import type { Meta } from '../lib/types'
import { Banner, Spinner } from '../components/ui'
import { Modal } from '../components/Modal'

type Mode = 'login' | 'register'

export function LoginView({ onAuthed }: { onAuthed: (u: PublicUser) => void }) {
  const [mode, setMode] = useState<Mode>('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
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

  /** 登录即勾选：未同意则不提交任何凭据 */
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

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    setNotice(null)
    if (!guardConsent()) return
    setBusy('form')
    try {
      const consent = { terms_version: terms!.version, accepted: true }
      if (mode === 'login') {
        const signed = await loginWithPassword(email.trim(), password, consent)
        const { terms: _t, ...user } = signed
        onAuthed(user as PublicUser)
      } else {
        // 注册不再自动登录：已注册与未注册返回同一响应，避免邮箱枚举（BUG-11）
        const r = await registerAccount(email.trim(), password, name, consent)
        setNotice(r.message ?? '注册请求已受理，请使用该邮箱登录')
        setMode('login')
      }
    } catch (err) {
      const e2 = err as ApiError
      setError({ msg: e2.message ?? '操作失败', hint: e2.hint })
    } finally {
      setBusy(null)
    }
  }

  async function demo() {
    setError(null)
    if (!guardConsent()) return
    setBusy('demo')
    try {
      const signed = await loginWithPassword('demo@cuoti.local', 'demo1234', {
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
          <button aria-pressed={mode === 'login'} onClick={() => setMode('login')}>
            登录
          </button>
          <button aria-pressed={mode === 'register'} onClick={() => setMode('register')}>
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
            {error.hint && <div className="hint" style={{ marginTop: 4 }}>{error.hint}</div>}
          </Banner>
        )}

        <form onSubmit={submit} className="stack" style={{ gap: 12 }}>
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
            <span className="field-label">邮箱</span>
            <input
              className="field"
              type="email"
              autoComplete="email"
              required
              value={email}
              placeholder="you@example.com"
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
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
            {mode === 'login' ? '登录' : '创建账号'}
          </button>
        </form>

        <div className="auth-divider">
          <span>或</span>
        </div>

        <button className="btn btn-block" onClick={() => void demo()} disabled={busy !== null || !accepted}>
          {busy === 'demo' ? <Spinner /> : null}
          用演示账号体验（demo@cuoti.local）
        </button>

        <p className="hint" style={{ marginTop: 14, lineHeight: 1.7 }}>
          每个账号的错题、确认结果、批改记录互相隔离；换设备登录后数据从服务端读取。
          演示账号里预置了 8 条标注样本，登录后点「演示样本」即可跑通全流程。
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

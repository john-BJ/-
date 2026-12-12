import { useEffect, useState } from 'react'
import { api, type TermsDoc } from '../lib/api'
import { Banner, PanelHead, Spinner } from './ui'

/**
 * 协议升级门槛（A3）
 *
 * 老用户的同意版本落后于当前版本时，登录后先过这一关：
 * 必须重新阅读并勾选同意，才允许进入应用（服务端记录版本与时间）。
 */
export function TermsGate({ onAccepted, onLogout }: { onAccepted: () => void; onLogout: () => void }) {
  const [doc, setDoc] = useState<TermsDoc | null>(null)
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api
      .terms()
      .then(setDoc)
      .catch((e) => setError(e instanceof Error ? e.message : '协议加载失败'))
  }, [])

  async function accept() {
    if (!doc) return
    setBusy(true)
    setError(null)
    try {
      await api.acceptTerms(doc.version, true)
      onAccepted()
    } catch (e) {
      setError(e instanceof Error ? e.message : '提交失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="shell">
      <div className="panel">
        <PanelHead eyebrow="Terms" title="用户协议已更新" sub="需要重新确认后才能继续使用" />
        {error && <Banner tone="err">{error}</Banner>}
        {!doc ? (
          <div className="hint">
            <Spinner /> 加载协议…
          </div>
        ) : (
          <>
            <pre className="terms-body">{doc.body_md}</pre>
            <label className="checkline">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              <span>
                我已阅读并同意《用户服务协议》v{doc.version}（生效日期 {doc.effective_at}）
              </span>
            </label>
            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 12 }}>
              <button className="btn" onClick={onLogout}>
                退出登录
              </button>
              <button className="btn btn-primary" disabled={!checked || busy} onClick={() => void accept()}>
                {busy ? <Spinner /> : null}
                {busy ? '提交中…' : '同意并继续'}
              </button>
            </div>
          </>
        )}
      </div>
    </main>
  )
}

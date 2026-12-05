import { useState } from 'react'
import { api, platformMode, type ModelsHealth, type PublicUser } from '../lib/api'
import { Modal } from './Modal'
import { Badge, Banner, Spinner } from './ui'

const STATUS_TEXT: Record<string, { tone: 'ok' | 'warn' | 'err' | 'neutral' | 'info'; text: string }> = {
  ok: { tone: 'ok', text: '连通' }, unconfigured: { tone: 'neutral', text: '未配置密钥' },
  failed: { tone: 'err', text: '连接失败' }, mock: { tone: 'warn', text: '演示模式' },
  unverified: { tone: 'info', text: '未验证' },
}
export function SettingsPanel({ open, onClose, user, onLogout }: { open: boolean; onClose: () => void; user: PublicUser; onLogout: () => void }) {
  const [health, setHealth] = useState<ModelsHealth | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function test() {
    setBusy(true)
    setError(null)
    try { setHealth(await api.modelsHealth()) } catch (failure) { setError(failure instanceof Error ? failure.message : '测试失败') } finally { setBusy(false) }
  }
  return <Modal open={open} onClose={onClose} title="设置" subtitle="身份与模型连接">
    <div className="stack" style={{ gap: 18 }}>
      <section><div className="field-label">当前身份</div><div className="account-card"><div className="avatar">{user.display_name.slice(0, 1)}</div><div><div>{user.display_name}</div>{user.email && <div className="hint mono">{user.email}</div>}{user.kind === 'guest' && <div className="hint">访客</div>}</div><Badge tone="neutral">个人记录</Badge></div></section>
      <section>
        <div className="spread"><div className="field-label">模型连接</div><button className="btn btn-sm" onClick={() => void test()} disabled={busy}>{busy && <Spinner />}{busy ? '测试中…' : '测试连接'}</button></div>
        {error && <Banner tone="err">{error}</Banner>}
        {!health && !error && <div className="hint">{platformMode ? '点击测试连接会向宿主模型服务发送一次测试请求。' : '密钥由服务端配置，点击可检查模型连接。'}</div>}
        {health && <><Banner tone={health.live_ready ? 'ok' : 'warn'}>{health.live_ready ? '模型服务可用' : '模型服务尚未通过检查'}</Banner><div className="provider-list">{health.providers.map((provider) => {
          const status = STATUS_TEXT[provider.status] ?? STATUS_TEXT.failed
          return <div key={provider.role} className="provider-row"><div><div>{provider.label}</div><div className="hint mono">{provider.model}</div>{provider.error && <div className="hint">{provider.error}</div>}</div><div><Badge tone={status.tone}>{status.text}</Badge>{provider.latency_ms != null && <div className="hint">{provider.latency_ms}ms</div>}</div></div>
        })}</div></>}
      </section>
      <section><div className="field-label">学习功能</div><div className="hint">拍照识别、回显确认、定位批改、错题台账、复习和费曼讲解。{platformMode && '当前使用文字作答。'}PDF 归档和同类题推荐尚未开放。</div></section>
      <section className="row" style={{ justifyContent: 'space-between' }}><span className="hint">{platformMode ? '可在宿主身份框中切换；退出由宿主处理。' : '退出后数据仍保留在服务端。'}</span><button className="btn" onClick={onLogout}>{platformMode ? '切换身份' : '退出登录'}</button></section>
    </div>
  </Modal>
}

import { useState } from 'react'
import { api, type ModelsHealth, type PublicUser } from '../lib/api'
import { Modal } from './Modal'
import { Badge, Banner, Spinner } from './ui'

export function SettingsPanel({ open, onClose, user, onLogout }: {
  open: boolean; onClose: () => void; user: PublicUser; onLogout: () => void
}) {
  const [health, setHealth] = useState<ModelsHealth | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function test() {
    setBusy(true); setError(null)
    try { setHealth(await api.modelsHealth()) }
    catch (e) { setError(e instanceof Error ? e.message : '测试失败') }
    finally { setBusy(false) }
  }
  return <Modal open={open} onClose={onClose} title="设置" subtitle="学生身份、模型连接与本轮范围">
    <div className="stack" style={{ gap: 18 }}>
      <section><div className="field-label">当前学生</div><div className="account-card">
        <div className="avatar">{user.display_name.slice(0, 1)}</div>
        <div style={{ minWidth: 0 }}><div style={{ fontWeight: 600 }}>{user.display_name}</div><div className="hint">宿主已确认的学生身份</div></div>
        <Badge tone="neutral">个人记录隔离</Badge>
      </div></section>
      <section>
        <div className="spread" style={{ marginBottom: 8 }}><div className="field-label">模型连接</div>
          <button className="btn btn-sm" onClick={() => void test()} disabled={busy}>{busy && <Spinner />}{busy ? '测试中…' : '测试连接'}</button>
        </div>
        {error && <Banner tone="err">{error}</Banner>}
        {!health && !error && <div className="hint">模型由宿主选择。测试会在当前请求内发送一次简短探活消息，不包含题目内容。</div>}
        {health && <>
          <Banner tone={health.live_ready ? 'ok' : 'warn'}>{health.live_ready ? '宿主模型服务可用' : '宿主模型请求未成功，请稍后重试'}</Banner>
          <div className="provider-list">{health.providers.map(provider => <div key={provider.role} className="provider-row">
            <div><div>{provider.label}</div>{provider.error && <div className="hint">{provider.error}</div>}</div>
            <Badge tone={provider.status === 'ok' ? 'ok' : 'err'}>{provider.status === 'ok' ? '连通' : '连接失败'}</Badge>
          </div>)}</div>
        </>}
      </section>
      <section><div className="field-label">本轮范围</div><div className="hint" style={{ lineHeight: 1.8 }}>
        拍照上传、双通道识别、回显确认、题目定位、首次批改、艾宾浩斯复习、费曼重讲及错题台账。
        PDF 归档、整卷导入和同类题推荐尚未开放。
      </div></section>
      <section className="row" style={{ justifyContent: 'space-between' }}><span className="hint">由宿主选择身份或退出，已保存记录保留在服务端。</span><button className="btn" onClick={onLogout}>切换身份或退出</button></section>
    </div>
  </Modal>
}

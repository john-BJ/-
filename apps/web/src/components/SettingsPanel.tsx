import { useState } from 'react'
import { api, requestStudentLogin, type ModelsHealth, type PublicUser } from '../lib/api'
import { Modal } from './Modal'
import { Badge, Banner, Spinner } from './ui'

export function SettingsPanel({ open, onClose, user }: { open: boolean; onClose: () => void; user: PublicUser; onLogout: () => void }) {
  const [health, setHealth] = useState<ModelsHealth | null>(null)
  const [busy, setBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function exportMine() {
    setExporting(true); setError(null)
    try {
      const data = await api.exportData()
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
      const anchor = document.createElement('a')
      anchor.href = url; anchor.download = `cuoti-export-${new Date().toISOString().slice(0, 10)}.json`; anchor.click()
      URL.revokeObjectURL(url)
    } catch (e) { setError(e instanceof Error ? e.message : '导出失败') } finally { setExporting(false) }
  }
  async function inspectModels() {
    setBusy(true); setError(null)
    try { setHealth(await api.modelsHealth()) } catch (e) { setError(e instanceof Error ? e.message : '读取失败') } finally { setBusy(false) }
  }
  return <Modal open={open} onClose={onClose} title="设置" subtitle="平台身份、模型与个人数据">
    <div className="stack" style={{ gap: 18 }}>
      <section><div className="field-label">当前学生</div><div className="account-card"><div className="avatar">{user.display_name.slice(0, 1)}</div><b>{user.display_name}</b><Badge tone="neutral">按所有者隔离</Badge></div></section>
      {error && <Banner tone="err">{error}</Banner>}
      <section>
        <div className="field-label">平台模型</div>
        <p className="hint">由平台授权及选择模型，无需填写 API Key。连接状态仅在实际业务请求中确认。</p>
        <button className="btn" onClick={() => void inspectModels()} disabled={busy}>{busy && <Spinner />}查看接入状态</button>
        {health && <div className="stack">{health.providers.map((provider) => <div key={provider.role}><b>{provider.label}</b> · {provider.model}<div className="hint">{provider.error}</div></div>)}</div>}
        <p className="hint">语音转写未提供，已停用录音入口；费曼讲解使用文字输入。</p>
      </section>
      <section><div className="field-label">数据</div><p className="hint">导出本人错题、复习与讲解记录。本机匿名草稿与服务端登录记录隔离，不自动认领。</p><button className="btn" onClick={() => void exportMine()} disabled={exporting}>{exporting && <Spinner />}导出我的数据</button></section>
      <section><p className="hint">保留拍照、确认、批改、复习、讲解、复制补做与归档。服务器无可用浏览器时，归档沿用可打印 HTML 降级。</p></section>
      <section><button className="btn" onClick={requestStudentLogin}>切换身份 / 退出登录</button><p className="hint">由平台身份选择框处理；取消选择时保留当前页面。</p></section>
    </div>
  </Modal>
}

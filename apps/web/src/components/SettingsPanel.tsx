import { useState } from 'react'
import { api, type ModelsHealth, type Profile, type PublicUser } from '../lib/api'
import { Modal } from './Modal'
import { Badge, Banner, Spinner } from './ui'

const STATUS_TEXT: Record<string, { tone: 'ok' | 'warn' | 'err' | 'neutral' | 'info'; text: string }> = {
  ok: { tone: 'ok', text: '连通' },
  unconfigured: { tone: 'neutral', text: '未配置密钥' },
  failed: { tone: 'err', text: '连接失败' },
  mock: { tone: 'warn', text: '已配置但处于演示模式' },
  unverified: { tone: 'info', text: '已配置（未发音频）' },
}

export function SettingsPanel({
  open,
  onClose,
  user,
  activeProfile,
  onLogout,
}: {
  open: boolean
  onClose: () => void
  user: PublicUser
  activeProfile?: Profile | null
  onLogout: () => void
}) {
  const [health, setHealth] = useState<ModelsHealth | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)

  async function exportData(all: boolean) {
    setExporting(true)
    setExportError(null)
    try {
      const data = all ? await api.exportAll() : await api.exportData()
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `cuoti-export-${all ? 'all-' : ''}${new Date().toISOString().slice(0, 10)}.json`
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      setExportError(e instanceof Error ? e.message : '导出失败')
    } finally {
      setExporting(false)
    }
  }

  async function test() {
    setBusy(true)
    setError(null)
    try {
      setHealth(await api.modelsHealth())
    } catch (e) {
      setError(e instanceof Error ? e.message : '测试失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="设置" subtitle="账号、模型连接与本轮范围">
      <div className="stack" style={{ gap: 18 }}>
        <section>
          <div className="field-label">当前账号</div>
          <div className="account-card">
            <div className="avatar">{user.display_name.slice(0, 1)}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{user.display_name}</div>
              <div className="hint mono" style={{ overflowWrap: 'anywhere' }}>
                {user.username}
              </div>
            </div>
            <Badge tone="neutral">账号</Badge>
          </div>
        </section>

        <section>
          <div className="field-label">当前学习档案</div>
          <div className="account-card">
            <div className="avatar">{(activeProfile?.name ?? '档').slice(0, 1)}</div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{activeProfile?.name ?? '默认学习档案'}</div>
              <div className="hint mono" style={{ overflowWrap: 'anywhere' }}>
                {activeProfile?.profile_id ?? '—'}
              </div>
            </div>
            {activeProfile?.is_default ? <Badge tone="neutral">默认档案</Badge> : <Badge tone="info">独立档案</Badge>}
          </div>
          <div className="hint" style={{ marginTop: 6 }}>
            不同档案的错题、复习、费曼、PDF 与图片互相隔离；切换档案不会删除数据。账号层与档案层分离，配额按账号累计。
          </div>
        </section>

        <section>
          <div className="spread" style={{ marginBottom: 8 }}>
            <div className="field-label" style={{ margin: 0 }}>
              模型连接（按场景路由）
            </div>
            <button className="btn btn-sm" onClick={() => void test()} disabled={busy}>
              {busy ? <Spinner /> : null}
              {busy ? '测试中…' : '测试连接'}
            </button>
          </div>

          {error && <Banner tone="err">{error}</Banner>}

          {!health && !error && (
            <div className="hint">
              密钥只存在服务端 <code className="mono">.env</code>，浏览器拿不到。点击「测试连接」会发一次
              1 token 的探活请求，不传输任何题目内容。
            </div>
          )}

          {health && (
            <>
              <Banner tone={health.live_ready ? 'ok' : 'warn'}>
                当前模式：<strong>{health.mode === 'live' ? '真实模型' : '演示样本'}</strong>
                {!health.live_ready && health.mode === 'mock' && '（模型密钥未配齐或 PROVIDER_MODE=mock）'}
              </Banner>
              <div className="provider-list">
                {health.providers.map((p) => {
                  const s = STATUS_TEXT[p.status] ?? STATUS_TEXT.failed
                  return (
                    <div key={p.role} className="provider-row">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 13 }}>{p.label}</div>
                        <div className="hint mono" style={{ overflowWrap: 'anywhere' }}>
                          {p.model}
                        </div>
                        {p.error && <div className="hint" style={{ color: 'var(--err)' }}>{p.error}</div>}
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <Badge tone={s.tone}>{s.text}</Badge>
                        {p.latency_ms != null && (
                          <div className="hint mono" style={{ marginTop: 2 }}>
                            {p.latency_ms}ms
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </section>

        <section>
          <div className="field-label">数据</div>
          <div className="hint">
            导出错题、复习与讲解记录（JSON），不含追问原文与密钥。可只导出当前学习档案，或导出账号下全部档案。
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <button className="btn btn-sm btn-primary" onClick={() => void exportData(false)} disabled={exporting}>
              {exporting ? <Spinner /> : null}
              {exporting ? '打包中…' : '导出当前档案'}
            </button>
            <button className="btn btn-sm" onClick={() => void exportData(true)} disabled={exporting}>
              导出全部档案
            </button>
          </div>
          {exportError && <Banner tone="err">{exportError}</Banner>}
        </section>

        <section>
          <div className="field-label">本轮范围</div>
          <div className="hint" style={{ lineHeight: 1.8 }}>
            已实现：① 拍照上传 → ② 双通道识别 → ②b 回显确认（题干可修正）→ ③ 双路检索互校与定位（未一致时可人工确认原题）→
            ④ 首次批改 → ⑤ 艾宾浩斯复习 → ⑥ 讲解检验 → 补做（复制错题）→ ⑦ PDF 归档；支持家长/学生多学习档案。
            <br />
            ⑦ PDF 归档已开放：批改页/台账详情可单题导出，台账可勾选多题合订。同类题推荐已开放：批改页点「推荐同类题」（按知识标签检索题库，高置信不足时联网补充，联网结果仅供参考）。
          </div>
        </section>

        <section className="row" style={{ justifyContent: 'space-between' }}>
          <span className="hint">退出后需要重新登录，数据保留在服务端。</span>
          <button className="btn" onClick={onLogout}>
            退出登录
          </button>
        </section>
      </div>
    </Modal>
  )
}

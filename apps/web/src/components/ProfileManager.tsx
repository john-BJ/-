import { useEffect, useState } from 'react'
import { api, type Profile, type ProfilesView } from '../lib/api'
import { Modal } from './Modal'
import { Badge, Banner, Spinner } from './ui'

/** 学习档案管理弹窗：新增 / 重命名 / 归档 / 恢复 / 上限提示 */
export function ProfileManager({
  open,
  onClose,
  activeProfileId,
  defaultProfileId,
  onChanged,
  onSwitchToDefault,
}: {
  open: boolean
  onClose: () => void
  activeProfileId: string
  defaultProfileId: string
  onChanged: () => Promise<void> | void
  onSwitchToDefault: () => void
}) {
  const [data, setData] = useState<ProfilesView | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [editId, setEditId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')

  async function refresh() {
    setLoading(true)
    try {
      const res = await api.profilesList(true)
      setData(res)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载档案失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (open) void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  async function run(key: string, fn: () => Promise<unknown>) {
    setBusy(key)
    setError(null)
    try {
      await fn()
      await refresh()
      await onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试')
    } finally {
      setBusy(null)
    }
  }

  async function create() {
    const name = newName.trim()
    if (!name) {
      setError('请输入档案名')
      return
    }
    await run('create', async () => {
      await api.createProfile(name)
      setNewName('')
    })
  }

  async function saveRename(p: Profile) {
    const name = editName.trim()
    if (!name) {
      setError('档案名不能为空')
      return
    }
    await run(`rename:${p.profile_id}`, async () => {
      await api.updateProfile(p.profile_id, { name })
      setEditId(null)
      setEditName('')
    })
  }

  async function archive(p: Profile) {
    if (p.profile_id === activeProfileId) {
      // 归档当前非默认档案：先切回默认档案，再归档
      onSwitchToDefault()
    }
    await run(`archive:${p.profile_id}`, () => api.archiveProfile(p.profile_id))
  }

  async function restore(p: Profile) {
    await run(`restore:${p.profile_id}`, () => api.restoreProfile(p.profile_id))
  }

  const items = data?.items ?? []
  const activeCount = items.filter((p) => !p.archived_at).length
  const limit = data?.active_limit ?? 5

  return (
    <Modal open={open} onClose={onClose} title="学习档案" subtitle="每个档案独立保存错题、复习、费曼与 PDF；切换不会删除数据">
      <div className="stack" style={{ gap: 14 }}>
        {error && <Banner tone="err">{error}</Banner>}
        <div className="hint">
          未归档档案 {activeCount} / {limit}（上限 {limit} 个）；归档后可恢复。默认档案不可归档，可改名。
        </div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <input
            className="field"
            style={{ flex: 1, minWidth: 160 }}
            placeholder="新建档案名（1–20 字）"
            value={newName}
            maxLength={20}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void create()
            }}
          />
          <button className="btn btn-primary" disabled={busy !== null || activeCount >= limit} onClick={() => void create()}>
            {busy === 'create' ? <Spinner /> : null}
            新建档案
          </button>
        </div>
        {activeCount >= limit && <div className="hint" style={{ color: 'var(--warn, #b7791f)' }}>已达上限 {limit} 个：请先归档不再使用的档案再新建。</div>}
        {loading && !data && (
          <div className="hint">
            <Spinner /> 正在加载档案…
          </div>
        )}
        <div className="stack profile-manager-list">
          {items.map((p) => (
            <div key={p.profile_id} className={`profile-manager-row${p.archived_at ? ' archived' : ''}`}>
              <div style={{ minWidth: 0, flex: 1 }}>
                {editId === p.profile_id ? (
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <input
                      className="field"
                      style={{ flex: 1, minWidth: 120 }}
                      value={editName}
                      maxLength={20}
                      autoFocus
                      onChange={(e) => setEditName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveRename(p)
                        if (e.key === 'Escape') setEditId(null)
                      }}
                    />
                    <button className="btn btn-sm btn-primary" disabled={busy !== null} onClick={() => void saveRename(p)}>
                      保存
                    </button>
                    <button className="btn btn-sm" disabled={busy !== null} onClick={() => setEditId(null)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <strong style={{ overflowWrap: 'anywhere' }}>{p.name}</strong>
                    {p.is_default && <Badge tone="neutral">默认</Badge>}
                    {p.profile_id === activeProfileId && <Badge tone="ok">当前</Badge>}
                    {p.archived_at && <Badge tone="warn">已归档</Badge>}
                  </div>
                )}
                <div className="hint mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
                  {p.profile_id}
                </div>
              </div>
              {editId !== p.profile_id && (
                <div className="row" style={{ gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                  {!p.archived_at && (
                    <button
                      className="btn btn-sm"
                      disabled={busy !== null}
                      onClick={() => {
                        setEditId(p.profile_id)
                        setEditName(p.name)
                      }}
                    >
                      重命名
                    </button>
                  )}
                  {!p.archived_at && !p.is_default && (
                    <button className="btn btn-sm" disabled={busy !== null} onClick={() => void archive(p)}>
                      归档
                    </button>
                  )}
                  {p.archived_at && (
                    <button className="btn btn-sm" disabled={busy !== null || activeCount >= limit} onClick={() => void restore(p)}>
                      恢复
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </Modal>
  )
}

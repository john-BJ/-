import { useEffect, useRef, useState } from 'react'
import type { Profile } from '../lib/api'
import { Badge } from './ui'

/** 顶栏学习档案切换器：当前档案名 + 下拉（切换 / 管理档案） */
export function ProfileSwitcher({
  profiles,
  activeProfileId,
  busy,
  onSwitch,
  onManage,
}: {
  profiles: Profile[]
  activeProfileId: string
  busy?: boolean
  onSwitch: (id: string) => void
  onManage: () => void
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const active = profiles.find((p) => p.profile_id === activeProfileId) ?? profiles[0]

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  if (!active) return null

  return (
    <div className="profile-switcher" ref={rootRef}>
      <button
        className="profile-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title={busy ? '当前有正在处理的题目，完成后再切换档案' : '切换学习档案'}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="profile-label">档案</span>
        <span className="profile-name">{active.name}</span>
        <span className="profile-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="profile-menu" role="menu">
          <div className="hint" style={{ padding: '4px 10px 6px' }}>
            不同档案的错题、复习、费曼与图片互相隔离
          </div>
          {profiles.map((p) => (
            <button
              key={p.profile_id}
              role="menuitemradio"
              aria-checked={p.profile_id === activeProfileId}
              className={`profile-menu-item${p.profile_id === activeProfileId ? ' on' : ''}`}
              disabled={busy}
              onClick={() => {
                setOpen(false)
                if (p.profile_id !== activeProfileId) onSwitch(p.profile_id)
              }}
            >
              <span className="profile-menu-name">{p.name}</span>
              {p.is_default && <Badge tone="neutral">默认</Badge>}
              {p.profile_id === activeProfileId && <span className="profile-check">✓</span>}
            </button>
          ))}
          <div className="profile-menu-sep" />
          <button
            role="menuitem"
            className="profile-menu-item"
            onClick={() => {
              setOpen(false)
              onManage()
            }}
          >
            管理档案…
          </button>
        </div>
      )}
    </div>
  )
}

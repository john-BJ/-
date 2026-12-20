import React from 'react'
import ReactDOM from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/breakpoints.css'
import './styles/theme.css'
import App from './App'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)

/** 新版本 SW 接管后提示刷新，避免用户一直用旧壳（BUG-14） */
function showUpdateToast() {
  if (document.getElementById('sw-update-toast')) return
  const bar = document.createElement('div')
  bar.id = 'sw-update-toast'
  bar.textContent = '已更新到新版本，点击刷新即可生效'
  bar.setAttribute('role', 'status')
  Object.assign(bar.style, {
    position: 'fixed',
    left: '50%',
    bottom: '20px',
    transform: 'translateX(-50%)',
    padding: '10px 16px',
    borderRadius: '999px',
    background: '#2C2C2A',
    color: '#FBF8F1',
    fontSize: '13px',
    boxShadow: '0 6px 20px rgba(0,0,0,.25)',
    cursor: 'pointer',
    zIndex: '9999',
  })
  bar.onclick = () => location.reload()
  document.body.appendChild(bar)
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js?v=${__BUILD_ID__}`, { scope: import.meta.env.BASE_URL })
      .then((reg) => {
        if (reg.waiting) showUpdateToast()
        // 微信内置浏览器常从后台恢复：回到前台时主动检查一次新版本，避免长期用旧壳
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') void reg.update().catch(() => undefined)
        })
        reg.addEventListener('updatefound', () => {
          const worker = reg.installing
          worker?.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) showUpdateToast()
          })
        })
      })
      .catch(() => {
        /* 离线能力缺失不影响主流程 */
      })
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'SW_UPDATED') showUpdateToast()
    })
  })
}

import { useEffect, useState } from 'react'
import ReactDOM from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/breakpoints.css'
import { sessionEpoch } from './lib/api'
import App from './App'

function HostedLesson() {
  const [epoch, setEpoch] = useState(sessionEpoch)
  useEffect(() => {
    const changed = () => setEpoch(sessionEpoch())
    window.addEventListener('rdfz:local-session-reset', changed)
    changed()
    return () => window.removeEventListener('rdfz:local-session-reset', changed)
  }, [])
  return <App key={epoch} />
}
ReactDOM.createRoot(document.getElementById('root')!).render(<HostedLesson />)

// 宿主会话响应不可由旧 PWA 缓存。仅清理本课件已有的注册，不影响其他课件。
if ('serviceWorker' in navigator) {
  const pathname = location.pathname.replace(/\/(?:index\.html?)$/i, '/').replace(/\/+$/, '') + '/'
  void navigator.serviceWorker.getRegistrations().then((registrations) => Promise.all(registrations.filter((registration) => new URL(registration.scope).origin === location.origin && new URL(registration.scope).pathname === pathname).map((registration) => registration.unregister()))).catch(() => undefined)
}

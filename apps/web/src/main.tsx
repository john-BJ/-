import React from 'react'
import ReactDOM from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './styles/tokens.css'
import './styles/app.css'
import './styles/breakpoints.css'
import App from './App'
import { lessonUrl, platformMode } from './lib/api'

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)

// 平台页面的身份和私有结果必须在线确认；只保留独立运行的外壳缓存。
if ('serviceWorker' in navigator && import.meta.env.PROD && !platformMode) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(lessonUrl('sw.js')).catch(() => undefined)
  })
}

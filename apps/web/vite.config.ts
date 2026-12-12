import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const raw = process.env.BASE_PATH || '/'
const base = ('/' + raw.replace(/^\/+|\/+$/g, '') + '/').replace(/^\/\/$/, '/')
const bp = base === '/' ? '' : base.replace(/\/$/, '')

/** 构建指纹：SW 缓存名用它区分版本，发布新构建后旧壳自动失效 */
const BUILD_ID = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)

// 前端只与 BFF 通信；模型密钥永不下发浏览器（技术说明 §2.2 / §10.1 红线）
export default defineConfig({
  base,
  plugins: [react()],
  define: {
    __BUILD_ID__: JSON.stringify(BUILD_ID),
  },
  server: {
    // 监听所有网卡：方便用手机（iOS Safari / Android Chrome / 微信）在同一局域网访问做三端走查
    host: true,
    port: 5173,
    proxy: {
      [bp + '/api']: { target: 'http://127.0.0.1:8790', changeOrigin: true },
      [bp + '/samples']: { target: 'http://127.0.0.1:8790', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
})

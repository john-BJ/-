import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  const values = loadEnv(mode, '.', '')
  const requestedBase = values.NEXT_PUBLIC_BASE_PATH || '/'
  const base = requestedBase.endsWith('/') ? requestedBase : `${requestedBase}/`
  return {
    base,
    plugins: [react()],
    server: {
      host: true,
      port: 5173,
      proxy: {
        '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
        '/samples': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      },
    },
    build: { outDir: 'dist', sourcemap: false },
  }
})

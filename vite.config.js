import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import { api } from './server.mjs'
export default defineConfig({
  build: {
    target: 'es2020',
    cssTarget: 'safari15',
    rolldownOptions: { onLog(level, log, handler) {
      if (log.code !== 'MODULE_LEVEL_DIRECTIVE') handler(level, log)
    }},
  },
  server: { host: '127.0.0.1', fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/data/**'] } },
  plugins: [tailwindcss(), { name: 'project-workbench', configureServer(server) {
    server.middlewares.use((request, response, next) => {
      if (request.url?.startsWith('/api/')) return api(request, response)
      next()
    })
  }}],
})

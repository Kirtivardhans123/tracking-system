import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import attendanceApi from './attendance-api.js'

export default defineConfig({
  plugins: [react(), attendanceApi()],
  server: {
    fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.data/**'] },
  },
})

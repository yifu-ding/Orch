import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  define: {
    ORCA_BUILD_COMMIT: JSON.stringify('orch-v2-orca-web-test'),
    ORCA_SIDEBAR_INPUTS: JSON.stringify('window')
  },
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src'),
      '@': resolve('src/renderer/src'),
      '#shared': resolve('src/shared')
    }
  },
  test: {
    environment: 'happy-dom',
    include: ['tests/**/*.test.{ts,tsx}'],
    globals: true
  }
})

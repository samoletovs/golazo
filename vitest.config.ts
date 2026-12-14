import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    include: ['tests/**/*.{test,spec}.{ts,tsx}'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    // Node 25+ defines its own global localStorage, which stays undefined without
    // --localstorage-file and hides jsdom's. Turn it off in the test workers.
    execArgv: 'localStorage' in globalThis ? ['--no-experimental-webstorage'] : [],
  },
})

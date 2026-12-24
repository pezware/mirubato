import { defineConfig } from 'vitest/config'

// Its own file, because vite.config.mts runs the Cloudflare plugin
export default defineConfig({
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
})

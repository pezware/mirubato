import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { execSync } from 'child_process'

// Get build-time information
const getBuildInfo = () => {
  try {
    const gitCommit = execSync('git rev-parse --short HEAD', {
      encoding: 'utf8',
    }).trim()
    const gitBranch = execSync('git branch --show-current', {
      encoding: 'utf8',
    }).trim()
    const buildDate = new Date().toISOString()

    // Detect environment properly for Cloudflare Workers
    const getEnvironment = () => {
      // First check for explicit Cloudflare environment variable
      if (process.env.CLOUDFLARE_ENV) {
        return process.env.CLOUDFLARE_ENV
      }

      // Check for Wrangler environment variable
      if (process.env.WRANGLER_ENV) {
        return process.env.WRANGLER_ENV
      }

      // Check NODE_ENV for local development
      if (process.env.NODE_ENV === 'development') {
        return 'development'
      }

      // Default fallback - assume production if none specified
      return 'production'
    }

    return {
      gitCommit,
      gitBranch,
      buildDate,
      nodeEnv: getEnvironment(),
    }
  } catch (error) {
    console.warn('Failed to get git info:', error)
    return {
      gitCommit: 'unknown',
      gitBranch: 'unknown',
      buildDate: new Date().toISOString(),
      nodeEnv:
        process.env.CLOUDFLARE_ENV || process.env.NODE_ENV || 'development',
    }
  }
}

// The cf CLI (cf dev / cf build / cf deploy) needs the Cloudflare Vite plugin.
// It's opt-in so plain `vite` and `vite build` (what wrangler deploys) behave
// exactly as before; the cf:* package scripts set MIRUBATO_CF=1. cf itself sets
// CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT. Without the plugin, a bare `cf deploy`
// would skip cloudflare.config.ts and ship whatever cf built last.
const cloudflarePlugins =
  process.env.MIRUBATO_CF === '1' ||
  process.env.CLOUDFLARE_VITE_FORCE_BUILD_OUTPUT === 'true'
    ? [(await import('@cloudflare/vite-plugin')).cloudflare()]
    : []

// Fails the build if the first page load would download code that should load on
// demand. A change to manualChunks or a dependency can cause that silently.
const keepFirstLoadSmall = (): Plugin => ({
  name: 'keep-first-load-small',
  apply: 'build',
  generateBundle(_options, bundle) {
    const visit = (fileName: string, seen: Set<string>) => {
      const chunk = bundle[fileName]
      if (seen.has(fileName) || chunk?.type !== 'chunk') return seen
      seen.add(fileName)
      chunk.imports.forEach(imported => visit(imported, seen))
      return seen
    }
    for (const file of Object.values(bundle)) {
      if (file.type !== 'chunk' || !file.isEntry) continue
      const lazy = [...visit(file.fileName, new Set())].filter(name =>
        /\/(pdf-vendor|locale-)/.test(name)
      )
      if (lazy.length > 0) {
        this.error(`${file.fileName} loads ${lazy.join(', ')} at startup`)
      }
    }
  },
})

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), keepFirstLoadSmall(), ...cloudflarePlugins],
  define: {
    __BUILD_INFO__: JSON.stringify(getBuildInfo()),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 4000,
    strictPort: false,
    host: process.env.CI ? 'localhost' : 'www-mirubato.localhost',
    hmr: {
      port: 4001,
      host: process.env.CI ? 'localhost' : 'www-mirubato.localhost',
      // Prevent excessive reconnect attempts
      timeout: 30000,
      overlay: true,
    },
  },
  publicDir: 'public',
  build: {
    copyPublicDir: true,
    // Optimize chunks
    rollupOptions: {
      // Increase max parallel file operations limit
      maxParallelFileOps: 2,
      output: {
        manualChunks(id) {
          // One file per language, except English, which is in the main bundle
          const language = id.match(/\/src\/locales\/([^/]+)\//)?.[1]
          if (language && language !== 'en') {
            return `locale-${language}`
          }

          // Shared helpers would otherwise land in a lazy chunk (such as
          // pdf-vendor) and make every page download it
          if (
            id.includes('commonjsHelpers') ||
            id.includes('vite/preload-helper')
          ) {
            return 'react-vendor'
          }

          // Vendor chunk splitting - keep React ecosystem together
          if (id.includes('node_modules')) {
            // The PDF viewer loads only in Scorebook. This comes before the
            // React check, which would match react-pdf
            if (id.includes('pdfjs-dist') || id.includes('react-pdf')) {
              return 'pdf-vendor'
            }

            // Keep React and React-DOM together to avoid conflicts
            if (
              id.includes('react') ||
              id.includes('react-dom') ||
              id.includes('react-router')
            ) {
              return 'react-vendor'
            }
            if (id.includes('zustand')) {
              return 'state-management'
            }

            // Split UI libraries
            if (
              id.includes('@headlessui') ||
              id.includes('@heroicons') ||
              id.includes('lucide-react')
            ) {
              return 'ui-vendor'
            }

            // Split music libraries separately
            if (id.includes('vexflow')) {
              return 'vexflow-vendor'
            }
            if (id.includes('tone')) {
              return 'tone-vendor'
            }

            // Utilities
            if (id.includes('axios')) {
              return 'http-vendor'
            }
            if (id.includes('date-fns')) {
              return 'date-vendor'
            }
            if (id.includes('clsx') || id.includes('tailwind-merge')) {
              return 'style-utils'
            }

            // i18n
            if (id.includes('i18next') || id.includes('react-i18next')) {
              return 'i18n-vendor'
            }
          }
        },
        // Optimize chunk names for better caching
        chunkFileNames: chunkInfo => {
          const facadeModuleId = chunkInfo.facadeModuleId
            ? chunkInfo.facadeModuleId.split('/').pop()
            : 'chunk'
          return `assets/${chunkInfo.name || facadeModuleId}-[hash].js`
        },
      },
    },
    // Increase chunk size warning limit for PDF.js worker
    chunkSizeWarningLimit: 500,
    // Use esbuild for faster builds
    minify: 'esbuild',
    // Generate source maps for production debugging
    sourcemap: true,
    // Target modern browsers for smaller builds
    target: 'es2020',
  },
  // Optimize dependencies
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-router-dom',
      'vexflow',
      'tone',
      'react-pdf',
      'zustand',
      'axios',
      'date-fns',
    ],
  },
  // Ensure PDF.js worker is properly handled
  worker: {
    format: 'es',
  },
})

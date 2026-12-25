import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { WorkerError } from '@mirubato/workers-utils'
import { api } from './api/routes'
import { healthHandler } from './api/handlers/health'
import { docsHandler } from './api/handlers/docs'
import { apiCacheMiddleware } from './utils/cache'
import { SERVICE_VERSION } from './utils/version'
import type { RateLimit } from '@cloudflare/workers-types'

// Define environment bindings
export interface Env {
  DB: D1Database
  ENVIRONMENT: string
  JWT_SECRET: string
  MAGIC_LINK_SECRET: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET?: string
  RESEND_API_KEY?: string
  RATE_LIMITER?: RateLimit
  MUSIC_CATALOG: KVNamespace
}

const app = new Hono<{ Bindings: Env }>()

// Middleware
app.use('*', logger())

// CORS configuration
app.use(
  '*',
  cors({
    origin: origin => {
      // Allow requests from mirubato domains and localhost
      const allowedOrigins = [
        'http://localhost:3000',
        'http://localhost:5173',
        'http://www-mirubato.localhost:4000',
        'http://api-mirubato.localhost:9797',
        'http://scores-mirubato.localhost:9788',
        'https://mirubato.com',
        'https://www.mirubato.com',
        'https://staging.mirubato.com',
        'https://mirubato.pezware.workers.dev',
      ]

      if (!origin) return null
      if (allowedOrigins.includes(origin)) return origin
      if (origin.endsWith('.mirubato.com')) return origin
      if (origin.includes('localhost')) return origin

      return null
    },
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Authorization',
      'X-Device-ID',
      'X-Idempotency-Key',
    ],
    exposeHeaders: ['Content-Length'],
    maxAge: 86400,
    credentials: true,
  })
)

// Add Cross-Origin-Opener-Policy header for OAuth popups
app.use('*', async (c, next) => {
  await next()
  // Use unsafe-none for staging to allow cross-origin popups, same-origin-allow-popups for production
  const policy =
    c.env.ENVIRONMENT === 'staging' ? 'unsafe-none' : 'same-origin-allow-popups'
  c.header('Cross-Origin-Opener-Policy', policy)
})

// Apply caching middleware for GET requests
app.use('*', apiCacheMiddleware)

// Health check endpoints
app.route('/', healthHandler)

// Documentation routes
app.route('/docs', docsHandler)

// API documentation endpoints
app.get('/openapi.json', async c => {
  // Re-route to docs handler
  return docsHandler.request('/openapi.json', c.req.raw, c.env)
})

// Mount API routes
app.route('/api', api)

// Default route
app.get('/', c => {
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mirubato API Service</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      margin: 0;
      padding: 0;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .container {
      background: white;
      padding: 3rem;
      border-radius: 12px;
      box-shadow: 0 20px 40px rgba(0,0,0,0.1);
      max-width: 600px;
      width: 90%;
    }
    h1 {
      color: #333;
      margin: 0 0 1rem;
      font-size: 2.5rem;
    }
    .version {
      color: #666;
      font-size: 0.9rem;
      margin-bottom: 2rem;
    }
    .links {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 1rem;
      margin-top: 2rem;
    }
    .link {
      display: block;
      padding: 1rem;
      background: #f7fafc;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      text-decoration: none;
      color: #4a5568;
      transition: all 0.3s;
    }
    .link:hover {
      background: #667eea;
      color: white;
      transform: translateY(-2px);
      box-shadow: 0 4px 12px rgba(102, 126, 234, 0.3);
    }
    .link h3 {
      margin: 0 0 0.5rem;
      font-size: 1.1rem;
    }
    .link p {
      margin: 0;
      font-size: 0.9rem;
      opacity: 0.8;
    }
    .status {
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.5rem 1rem;
      background: #10b981;
      color: white;
      border-radius: 20px;
      font-size: 0.9rem;
      margin-bottom: 2rem;
    }
    .status::before {
      content: '';
      width: 8px;
      height: 8px;
      background: white;
      border-radius: 50%;
      animation: pulse 2s infinite;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.5; }
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>🔐 Mirubato API Service</h1>
    <div class="version">Version ${SERVICE_VERSION}</div>
    <div class="status">Service Operational</div>
    
    <p>Welcome to the Mirubato API. This service handles authentication and data synchronization for Mirubato users.</p>
    
    <div class="links">
      <a href="/docs" class="link">
        <h3>📚 API Documentation</h3>
        <p>Interactive API docs with Stoplight Elements</p>
      </a>
      
      <a href="/health" class="link">
        <h3>🏥 Health Status</h3>
        <p>Check service health and dependencies</p>
      </a>
      
      <a href="/openapi.json" class="link">
        <h3>📄 OpenAPI Spec</h3>
        <p>Download the OpenAPI specification</p>
      </a>
      
      <a href="/docs/rapidoc" class="link">
        <h3>⚡ RapiDoc</h3>
        <p>Modern API documentation</p>
      </a>
      
      <a href="/docs/swagger" class="link">
        <h3>🔧 Swagger UI</h3>
        <p>Alternative API documentation</p>
      </a>
    </div>
    
    <div style="margin-top: 3rem; padding-top: 2rem; border-top: 1px solid #e2e8f0; text-align: center; color: #718096; font-size: 0.9rem;">
      <p>Environment: ${c.env.ENVIRONMENT}</p>
      <p>© 2025 Mirubato. MIT License.</p>
    </div>
  </div>
</body>
</html>
  `

  return c.html(html)
})

// Error handling
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json(
      {
        success: false,
        error: err.message,
        code: err.status,
      },
      err.status
    )
  }

  // The errors that handlers throw on purpose, such as "not found"
  if (err instanceof WorkerError) {
    if (err.statusCode >= 500) console.error('Request failed:', err)
    return c.json(
      {
        success: false,
        error: err.message,
        code: err.statusCode,
      },
      err.statusCode as ContentfulStatusCode
    )
  }

  console.error('Unhandled error:', err)
  return c.json(
    {
      success: false,
      error: 'Internal server error',
      code: 500,
    },
    500
  )
})

// 404 handler
app.notFound(c => {
  return c.json(
    {
      success: false,
      error: 'Not found',
      code: 404,
    },
    404
  )
})

// Export for Cloudflare Workers
export default app

// Export for testing
export { app }

/**
 * API request/response types
 */

// Health check types
export interface HealthCheckResponse {
  status: 'healthy' | 'degraded' | 'unhealthy'
  service: string
  version: string
  environment: string
  timestamp: string
  totalLatency: number
  services: HealthCheckServices
}

export interface HealthCheckServices {
  database: ServiceHealth
  cache: ServiceHealth
  storage: ServiceHealth
  ai: AIServiceHealth
  smokeTests?: SmokeTestResults
}

export interface ServiceHealth {
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unconfigured' | 'configured'
  latency?: number
  message?: string
  error?: string
  [key: string]: unknown // Additional service-specific data
}

export interface AIServiceHealth {
  cloudflare: ServiceHealth
  openai: ServiceHealth
  anthropic: ServiceHealth
}

export interface SmokeTestResults {
  status: 'healthy' | 'degraded' | 'unhealthy'
  tests: {
    definition_generation: boolean
    quality_validation: boolean
    reference_extraction: boolean
    multi_model_fallback: boolean
  }
  message: string
}

// AI model health check
export interface AIModelHealth {
  provider: string
  model: string
  name: string
  status: 'healthy' | 'unhealthy'
  latency?: number
  error?: string
}

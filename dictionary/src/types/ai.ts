/**
 * AI model and configuration types
 */

export interface AIModelConfig {
  model: string
  provider: 'cloudflare' | 'openai' | 'anthropic' | 'google'
  maxTokens: number
  temperature: number
  top_p?: number
  frequency_penalty?: number
  presence_penalty?: number
  cost_per_million_tokens?: number
  latency_estimate_ms?: number
  strengths?: string[]
  use_cases?: string[]
}

export interface CloudflareAIModels {
  TEXT_GENERATION: {
    LLAMA_3_1_8B: AIModelConfig
    LLAMA_3_2_3B: AIModelConfig
    LLAMA_3_3_70B: AIModelConfig
  }
  EMBEDDINGS: {
    BGE_BASE: EmbeddingModelConfig
    BGE_LARGE: EmbeddingModelConfig
  }
  CLASSIFICATION: {
    DISTILBERT: ClassificationModelConfig
  }
}

export interface EmbeddingModelConfig {
  model: string
  dimensions: number
  maxTokens: number
  use_cases: string[]
}

export interface ClassificationModelConfig {
  model: string
  use_cases: string[]
  labels?: string[]
}

export interface AIResponse {
  response?: string
  error?: string
  usage?: {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
  }
  model?: string
  latency_ms?: number
}

export interface CloudflareAIResponse extends AIResponse {
  // Cloudflare specific fields
  cached?: boolean
  cf?: {
    colo: string
    country: string
  }
}

export interface AIModelUsage {
  id: string
  model_name: string
  model_provider: string
  operation_type: 'generation' | 'validation' | 'enhancement' | 'embedding'
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  cost_usd?: number
  latency_ms: number
  success: boolean
  error_message?: string
  entry_id?: string
  created_at: string
}

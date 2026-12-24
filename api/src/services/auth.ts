import { generateMagicLinkToken } from '../utils/auth'
import type { Env } from '../index'

export class AuthService {
  constructor(private env: Env) {}

  /**
   * Generate a magic link token for email authentication
   */
  async generateMagicLink(email: string): Promise<string> {
    // Normalize email to lowercase
    const normalizedEmail = email.toLowerCase().trim()
    return generateMagicLinkToken(normalizedEmail, this.env.MAGIC_LINK_SECRET)
  }
}

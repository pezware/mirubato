export interface PrivacyPreferences {
  essential: boolean
  functional: boolean
  consentDate: string
  version: string
}

export const PRIVACY_CONSENT_KEY = 'mirubato:privacy-consent'
export const PRIVACY_VERSION = '2025-01'

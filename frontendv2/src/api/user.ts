import { apiClient } from './client'

export interface MetronomePreset {
  id: string
  name: string
  bpm: number
  beatsPerMeasure: number
  beatValue: number
  volume: number
  selectedPattern: string
  customPattern?: {
    accent: boolean[]
    click: boolean[]
    woodblock: boolean[]
    shaker: boolean[]
    triangle: boolean[]
  }
  createdAt: string
  lastModified: string
  /** Set when it was deleted, so that no device brings it back. */
  deletedAt?: string
}

export interface UserPreferences {
  theme?: 'light' | 'dark' | 'auto'
  notificationSettings?: Record<string, unknown>
  primaryInstrument?: string
  customInstruments?: string[]
  metronomePresets?: Record<string, MetronomePreset>
}

export const userApi = {
  // Get user preferences
  getPreferences: async (): Promise<UserPreferences> => {
    const response = await apiClient.get<UserPreferences>(
      '/api/user/preferences'
    )
    return response.data
  },

  /** Changes the given preferences, and returns all that are stored then. */
  updatePreferences: async (
    preferences: Partial<UserPreferences>
  ): Promise<UserPreferences> => {
    const response = await apiClient.put<{ preferences: UserPreferences }>(
      '/api/user/preferences',
      preferences
    )
    return response.data.preferences
  },

  /**
   * Deletes the account and everything stored for it. The server refuses if
   * the sign-in belongs to another account by now.
   */
  deleteAccount: async (userId: string): Promise<void> => {
    await apiClient.delete('/api/user/me', { params: { userId } })
  },
}

import { useState, useEffect, useCallback, useRef } from 'react'
import { useAuthStore } from '../stores/authStore'
import { userApi, type MetronomePreset } from '../api/user'
import {
  editTimes,
  hasSamePresets,
  mergePresets,
  type Presets,
  type SyncedPresets,
} from '../utils/metronomePresetSync'

interface PatternData {
  accent: boolean[]
  click: boolean[]
  woodblock: boolean[]
  shaker: boolean[]
  triangle: boolean[]
}

interface MetronomeSettings {
  bpm: number
  beatsPerMeasure: number
  beatValue: number
  volume: number
  selectedPattern: string
  customPatterns?: Record<string, PatternData>
  currentCustomPattern?: PatternData
  position: 'side' | 'corner'
  isExpanded: boolean
}

const DEFAULT_SETTINGS: MetronomeSettings = {
  bpm: 120,
  beatsPerMeasure: 4,
  beatValue: 4,
  volume: 70,
  selectedPattern: 'basic',
  position: 'side',
  isExpanded: false,
}

export function useMetronomeSettings() {
  const [settings, setSettings] = useState<MetronomeSettings>(() => {
    // Load from localStorage on init
    try {
      const saved = localStorage.getItem('mirubato-metronome-settings')
      if (saved) {
        return { ...DEFAULT_SETTINGS, ...JSON.parse(saved) }
      }
    } catch (error) {
      console.error('Failed to load metronome settings:', error)
    }
    return DEFAULT_SETTINGS
  })

  // Save to localStorage whenever settings change
  useEffect(() => {
    try {
      localStorage.setItem(
        'mirubato-metronome-settings',
        JSON.stringify(settings)
      )
    } catch (error) {
      console.error('Failed to save metronome settings:', error)
    }
  }, [settings])

  const updateSettings = (updates: Partial<MetronomeSettings>) => {
    setSettings(prev => ({ ...prev, ...updates }))
  }

  const resetSettings = () => {
    setSettings(DEFAULT_SETTINGS)
    localStorage.removeItem('mirubato-metronome-settings')
  }

  const saveCurrentPattern = (pattern: PatternData) => {
    setSettings(prev => ({ ...prev, currentCustomPattern: pattern }))
  }

  return {
    settings,
    updateSettings,
    resetSettings,
    saveCurrentPattern,
  }
}

const PRESETS_KEY = 'mirubato-metronome-presets'
const SYNCED_PRESETS_KEY = 'mirubato-metronome-presets-synced'
const SYNC_DELAY = 500

function readStored<T>(key: string, fallback: T): T {
  try {
    const saved = localStorage.getItem(key)
    return saved ? (JSON.parse(saved) as T) : fallback
  } catch {
    return fallback
  }
}

// Hook for managing metronome presets with cloud sync
export function useMetronomePresets() {
  const userId = useAuthStore(state =>
    state.isAuthenticated ? (state.user?.id ?? null) : null
  )
  const [presets, setPresets] = useState<Presets>(() =>
    readStored(PRESETS_KEY, {})
  )
  const [synced, setSynced] = useState<SyncedPresets>(() =>
    readStored(SYNCED_PRESETS_KEY, { userId: null, edits: {} })
  )
  const latest = useRef({ presets, synced, userId })
  latest.current = { presets, synced, userId }

  const [isLoading, setIsLoading] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)

  // Save to localStorage whenever presets change
  useEffect(() => {
    try {
      localStorage.setItem(PRESETS_KEY, JSON.stringify(presets))
      localStorage.setItem(SYNCED_PRESETS_KEY, JSON.stringify(synced))
    } catch (error) {
      console.error('Failed to save metronome presets to localStorage:', error)
    }
  }, [presets, synced])

  const syncWithServer = useCallback(async () => {
    if (!userId) return
    const isOutdated = () => latest.current.userId !== userId

    try {
      setIsLoading(true)
      setSyncError(null)

      const { metronomePresets: server = {} } = await userApi.getPreferences()
      if (isOutdated()) return

      const { presets: sent, synced: before } = latest.current
      const isSameAccount = before.userId === userId
      // Presets that the server has for another account stay there only
      const own = isSameAccount ? sent : mergePresets(sent, {}, before.edits)
      const merged = mergePresets(
        own,
        server,
        isSameAccount ? before.edits : {}
      )
      if (!hasSamePresets(merged, server)) {
        await userApi.updatePreferences({ metronomePresets: merged })
        if (isOutdated()) return
      }

      // They may have changed here meanwhile
      setPresets(current => {
        const next = mergePresets(current, merged, editTimes(sent))
        return hasSamePresets(next, current) ? current : next
      })
      setSynced({ userId, edits: editTimes(merged) })
    } catch (error) {
      console.error('Failed to sync metronome presets:', error)
      setSyncError('Failed to sync presets to cloud')
    } finally {
      setIsLoading(false)
    }
  }, [userId])

  // After signing in and after every change
  useEffect(() => {
    const timer = setTimeout(syncWithServer, SYNC_DELAY)
    return () => clearTimeout(timer)
  }, [syncWithServer, presets])

  const savePreset = useCallback(
    (
      name: string,
      settings: MetronomeSettings,
      customPattern?: PatternData
    ) => {
      const preset: MetronomePreset = {
        id: crypto.randomUUID(),
        name,
        bpm: settings.bpm,
        beatsPerMeasure: settings.beatsPerMeasure,
        beatValue: settings.beatValue,
        volume: settings.volume,
        selectedPattern: settings.selectedPattern,
        customPattern,
        createdAt: new Date().toISOString(),
        lastModified: new Date().toISOString(),
      }

      setPresets(prev => ({ ...prev, [preset.id]: preset }))

      return preset.id
    },
    []
  )

  const updatePreset = useCallback(
    (
      id: string,
      updates: Partial<Omit<MetronomePreset, 'id' | 'createdAt'>>
    ) => {
      setPresets(prev => {
        const preset = prev[id]
        if (!preset) return prev

        const updated = {
          ...preset,
          ...updates,
          lastModified: new Date().toISOString(),
        }

        return { ...prev, [id]: updated }
      })
    },
    []
  )

  const deletePreset = useCallback((id: string) => {
    setPresets(prev => {
      const updated = { ...prev }
      delete updated[id]
      return updated
    })
  }, [])

  return {
    presets: Object.values(presets).map(preset => ({
      ...preset,
      synced: synced.edits[preset.id] === preset.lastModified,
    })),
    isLoading,
    syncError,
    savePreset,
    updatePreset,
    deletePreset,
  }
}

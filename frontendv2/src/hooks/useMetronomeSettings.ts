import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useAuthStore } from '../stores/authStore'
import { userApi, type MetronomePreset } from '../api/user'
import { readSynced, readUserId } from '../stores/logbookSyncState'
import {
  addSaved,
  claimPresets,
  isPresetOf,
  presetEditTime,
  presetsToSend,
  takeOver,
  type LocalPreset,
  type LocalPresets,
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
const SYNC_DELAY = 500

const readPresets = (): LocalPresets => {
  try {
    return JSON.parse(localStorage.getItem(PRESETS_KEY) ?? '{}')
  } catch {
    return {}
  }
}

// Hook for managing metronome presets with cloud sync
export function useMetronomePresets() {
  const userId = useAuthStore(state =>
    state.isAuthenticated ? (state.user?.id ?? null) : null
  )
  const [presets, setPresets] = useState<LocalPresets>(readPresets)
  const latest = useRef(presets)
  latest.current = presets

  const [isLoading, setIsLoading] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)

  // Signed out, the presets of the last account stay visible, as its logbook does
  const viewerId = useMemo(() => userId ?? readSynced().userId, [userId])

  // Save to localStorage whenever presets change
  useEffect(() => {
    try {
      const all = addSaved(presets, readPresets())
      localStorage.setItem(PRESETS_KEY, JSON.stringify(all))
      setPresets(all)
    } catch (error) {
      console.error('Failed to save metronome presets to localStorage:', error)
    }
  }, [presets])

  // After signing in and after every change
  useEffect(() => {
    if (!userId) return
    // Another tab can sign in to another account at any time
    const isCurrent = () => readUserId() === userId

    const claimed = claimPresets(presets, userId)
    if (claimed !== presets && isCurrent()) {
      setPresets(claimed)
      return
    }

    const sync = async () => {
      if (!isCurrent()) return
      try {
        setIsLoading(true)
        setSyncError(null)
        const { metronomePresets } = await userApi.updatePreferences({
          metronomePresets: presetsToSend(latest.current, userId),
        })
        if (metronomePresets && isCurrent()) {
          setPresets(current => takeOver(current, metronomePresets, userId))
        }
      } catch (error) {
        console.error('Failed to sync metronome presets:', error)
        setSyncError('Failed to sync presets to cloud')
      } finally {
        setIsLoading(false)
      }
    }
    const timer = setTimeout(sync, SYNC_DELAY)
    return () => clearTimeout(timer)
  }, [userId, presets])

  const savePreset = useCallback(
    (
      name: string,
      settings: MetronomeSettings,
      customPattern?: PatternData
    ) => {
      const now = presetEditTime()
      const preset: LocalPreset = {
        id: crypto.randomUUID(),
        name,
        bpm: settings.bpm,
        beatsPerMeasure: settings.beatsPerMeasure,
        beatValue: settings.beatValue,
        volume: settings.volume,
        selectedPattern: settings.selectedPattern,
        customPattern,
        createdAt: now,
        lastModified: now,
        ...(userId && { ownerId: userId }),
      }

      setPresets(prev => ({ ...prev, [preset.id]: preset }))

      return preset.id
    },
    [userId]
  )

  const updatePreset = useCallback(
    (
      id: string,
      updates: Partial<Omit<MetronomePreset, 'id' | 'createdAt'>>
    ) => {
      setPresets(prev => {
        const preset = prev[id]
        if (!preset || preset.deletedAt || !isPresetOf(preset, viewerId)) {
          return prev
        }

        const updated = {
          ...preset,
          ...updates,
          lastModified: presetEditTime(preset),
        }

        return { ...prev, [id]: updated }
      })
    },
    [viewerId]
  )

  const deletePreset = useCallback(
    (id: string) => updatePreset(id, { deletedAt: new Date().toISOString() }),
    [updatePreset]
  )

  return {
    presets: Object.values(presets).filter(
      preset => !preset.deletedAt && isPresetOf(preset, viewerId)
    ),
    isLoading,
    syncError,
    savePreset,
    updatePreset,
    deletePreset,
  }
}

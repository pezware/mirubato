import { nextEditTime } from '@mirubato/utils'
import type { MetronomePreset } from '../api/user'

/** A preset on this device, with the account that it belongs to. */
export interface LocalPreset extends MetronomePreset {
  /** Not set for presets made while signed out. */
  ownerId?: string
}

export type LocalPresets = Record<string, LocalPreset>

/** The time of an edit, always later than the edit before it. */
export const presetEditTime = (previous?: MetronomePreset) =>
  nextEditTime({ updatedAt: previous?.lastModified })

/**
 * Whether an account may see a preset. On a shared device, those of another
 * account wait here, unseen, until it signs in again.
 */
export const isPresetOf = (preset: LocalPreset, userId: string | null) =>
  !userId || !preset.ownerId || preset.ownerId === userId

/** The presets to send for an account, also the deleted ones. */
export const presetsToSend = (
  local: LocalPresets,
  userId: string
): Record<string, MetronomePreset> =>
  Object.fromEntries(
    Object.entries(local)
      .filter(([, preset]) => isPresetOf(preset, userId))
      .map(([id, { ownerId: _, ...preset }]) => [id, preset])
  )

/**
 * Takes over what the server has for an account, except where this device has
 * a later edit. Never removes a preset: only a deletion does that.
 */
export function takeOver(
  local: LocalPresets,
  server: Record<string, MetronomePreset>,
  userId: string
): LocalPresets {
  const merged = { ...local }
  let changed = false
  for (const [id, preset] of Object.entries(server)) {
    const own = local[id]
    const isLater =
      own && Date.parse(own.lastModified) > Date.parse(preset.lastModified)
    const isSame =
      own?.lastModified === preset.lastModified && own.ownerId === userId
    if (isLater || isSame) continue
    merged[id] = { ...preset, ownerId: userId }
    changed = true
  }
  return changed ? merged : local
}

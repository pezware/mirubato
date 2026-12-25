import { nextEditTime } from '@mirubato/utils'
import type { MetronomePreset } from '../api/user'

/** A preset on this device, with the account that it belongs to. */
export interface LocalPreset extends MetronomePreset {
  /** Not set for presets made while signed out, until somebody signs in. */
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
  !preset.ownerId || preset.ownerId === userId

/**
 * Gives presets without an owner to an account. Happens before they are sent,
 * so that they never reach a second account if the answer gets lost.
 */
export function claimPresets(
  local: LocalPresets,
  userId: string
): LocalPresets {
  if (Object.values(local).every(preset => preset.ownerId)) return local
  return Object.fromEntries(
    Object.entries(local).map(([id, preset]) => [
      id,
      { ...preset, ownerId: preset.ownerId ?? userId },
    ])
  )
}

/** Adds what another tab has saved. The later edit of a preset counts. */
export function addSaved(
  current: LocalPresets,
  saved: LocalPresets
): LocalPresets {
  const missing = Object.entries(saved).filter(
    ([id, preset]) =>
      !current[id] ||
      Date.parse(preset.lastModified) > Date.parse(current[id].lastModified)
  )
  return missing.length > 0
    ? { ...current, ...Object.fromEntries(missing) }
    : current
}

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

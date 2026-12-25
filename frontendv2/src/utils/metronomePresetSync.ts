import type { MetronomePreset } from '../api/user'

export type Presets = Record<string, MetronomePreset>

/**
 * What the server had after the last sync: preset ids with their edit time.
 * A preset that is missing on one side was deleted there if it is noted here,
 * and is new on the other side if it isn't.
 */
export interface SyncedPresets {
  userId: string | null
  edits: Record<string, string>
}

export const editTimes = (presets: Presets): Record<string, string> =>
  Object.fromEntries(
    Object.entries(presets).map(([id, preset]) => [id, preset.lastModified])
  )

const isNewer = (a: MetronomePreset, b: MetronomePreset) =>
  Date.parse(a.lastModified) > Date.parse(b.lastModified)

/** Combines the presets of this device and the server. */
export function mergePresets(
  local: Presets,
  server: Presets,
  synced: Record<string, string>
): Presets {
  const merged: Presets = {}
  for (const [id, preset] of Object.entries(local)) {
    const other = server[id]
    if (other) {
      merged[id] = isNewer(other, preset) ? other : preset
    } else if (synced[id] !== preset.lastModified) {
      // New, or edited here after it was deleted elsewhere
      merged[id] = preset
    }
  }
  for (const [id, preset] of Object.entries(server)) {
    const wasDeletedHere = !local[id] && synced[id] === preset.lastModified
    if (!local[id] && !wasDeletedHere) merged[id] = preset
  }
  return merged
}

/** Whether both sides have the same presets with the same edits. */
export function hasSamePresets(a: Presets, b: Presets): boolean {
  const ids = Object.keys(a)
  return (
    ids.length === Object.keys(b).length &&
    ids.every(id => a[id].lastModified === b[id]?.lastModified)
  )
}

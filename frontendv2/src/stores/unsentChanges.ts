/**
 * Changes that the server does not have yet, kept in localStorage until it has
 * confirmed them. They are kept per account, so that nobody else who signs in
 * on this device sends them. Without an account, they wait for the next one
 * that signs in.
 */

const PREFIX = 'mirubato:unsent:'

interface SyncedRecord {
  id: string
}

export function unsentChanges<T extends SyncedRecord>(kind: string) {
  const keyOf = (userId: string | null) => `${PREFIX}${kind}:${userId ?? ''}`

  const read = (userId: string | null): Record<string, T> => {
    try {
      return JSON.parse(localStorage.getItem(keyOf(userId)) ?? '{}')
    } catch {
      return {}
    }
  }

  const write = (userId: string | null, records: Record<string, T>) => {
    try {
      if (Object.keys(records).length === 0) {
        localStorage.removeItem(keyOf(userId))
      } else {
        localStorage.setItem(keyOf(userId), JSON.stringify(records))
      }
      return true
    } catch (error) {
      console.warn(`Could not note unsent ${kind}:`, error)
      return false
    }
  }

  return {
    list: (userId: string | null): T[] => Object.values(read(userId)),

    /** Returns whether there was room to note them. */
    add(userId: string | null, records: T[]): boolean {
      if (records.length === 0) return true
      const all = read(userId)
      for (const record of records) all[record.id] = record
      return write(userId, all)
    },

    /** Leaves records alone that have changed since they were sent. */
    remove(userId: string | null, sent: T[]) {
      const all = read(userId)
      for (const record of sent) {
        if (JSON.stringify(all[record.id]) === JSON.stringify(record)) {
          delete all[record.id]
        }
      }
      write(userId, all)
    },
  }
}

/** The server's records, with what has changed here since they were asked for. */
export function mergeWithServer<T>(
  fromServer: Map<string, T>,
  before: Map<string, T>,
  now: Map<string, T>
): Map<string, T> {
  const merged = new Map(fromServer)
  for (const [id, record] of now) {
    // By content, since loading from storage makes new objects
    if (JSON.stringify(before.get(id)) !== JSON.stringify(record)) {
      merged.set(id, record)
    }
  }
  for (const id of before.keys()) if (!now.has(id)) merged.delete(id)
  return merged
}

const ownerOf = (key: string): string | null => {
  if (!key.startsWith(PREFIX)) return null
  const rest = key.slice(PREFIX.length)
  return rest.slice(rest.indexOf(':') + 1) || null
}

/** Whether a key holds unsent changes of another account. */
export const isUnsentOfOther = (key: string, userId: string) => {
  const owner = ownerOf(key)
  return owner !== null && owner !== userId
}

/** Forgets the unsent changes of an account that no longer exists. */
export const removeUnsentOf = (userId: string) => {
  const keys = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)
  )
  for (const key of keys) {
    if (key && ownerOf(key) === userId) localStorage.removeItem(key)
  }
}

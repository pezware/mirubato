import {
  decideSync,
  type StoredSyncRecord,
  type SyncRecordData,
} from '@mirubato/utils'
import type { D1Database } from '@cloudflare/workers-types'
import { calculateChecksum, generateId, sanitizeForD1 } from './database'

export interface SyncRecord {
  entityType: string
  entityId: string
  /** With a `deletedAt`, the record is deleted. */
  data: SyncRecordData
  /**
   * The stored version that the data was made from, or null for none. If it has
   * changed, nothing is written and the result is `stale`.
   */
  basedOnVersion?: number | null
}

export interface SyncSaveResult {
  action: 'created' | 'updated' | 'unchanged' | 'stale' | 'deleted'
  /** Set when the record was written. */
  seq?: number
}

interface StoredRow {
  id: string
  entity_type: string
  entity_id: string
  data: string
  deleted_at: string | null
  version: number | null
  updated_at: string | null
}

interface PendingWrite {
  id: string
  entityType: string
  entityId: string
  /** null keeps the stored data, which a deletion does. */
  data: string | null
  checksum: string | null
  deletedAt: string | null
  /** Position in this batch of sequence numbers. */
  position: number
  /** What the decision was based on. The write fails if it changed since. */
  storedVersion?: number | null
  storedDeletedAt?: string | null
}

// D1 takes at most 2 MB in one bound value
const MAX_CHUNK_RECORDS = 250
const MAX_CHUNK_CHARACTERS = 500_000
const MAX_ATTEMPTS = 5

const recordKey = (entityType: string, entityId: string) =>
  JSON.stringify([entityType, entityId])

function parseData(json: string): SyncRecordData {
  try {
    return JSON.parse(json) as SyncRecordData
  } catch {
    return {}
  }
}

/**
 * Save synced records, keeping the newer copy of each (see decideSync).
 *
 * Reads and writes many records per statement, writes only what changed, and
 * returns one result per record, in order. The sync service writes to the same
 * rows, so a row that changed between the read and the write is read again.
 */
export async function saveSyncRecords(
  db: D1Database,
  userId: string,
  records: SyncRecord[],
  deviceId?: string
): Promise<SyncSaveResult[]> {
  const results = new Array<SyncSaveResult>(records.length)

  // Copies of one record are decided together, in the order they were sent
  const groups = new Map<string, number[]>()
  records.forEach((record, index) => {
    const key = recordKey(record.entityType, record.entityId)
    groups.set(key, [...(groups.get(key) ?? []), index])
  })

  let chunk: Array<[string, number[]]> = []
  let characters = 0
  for (const group of groups) {
    const size = group[1].reduce(
      (sum, index) => sum + JSON.stringify(records[index].data).length,
      0
    )
    if (
      chunk.length >= MAX_CHUNK_RECORDS ||
      (chunk.length > 0 && characters + size > MAX_CHUNK_CHARACTERS)
    ) {
      await saveChunk(db, userId, records, chunk, results, deviceId)
      chunk = []
      characters = 0
    }
    chunk.push(group)
    characters += size
  }
  if (chunk.length > 0) {
    await saveChunk(db, userId, records, chunk, results, deviceId)
  }

  return results
}

/**
 * Make a change to stored records on the server, such as a rename. `readChanged`
 * reads the records and returns the changed copies. It is called again if a
 * device edited one of them meanwhile. Returns how many were updated.
 */
export async function changeSyncRecords(
  db: D1Database,
  userId: string,
  readChanged: () => Promise<SyncRecord[]>
): Promise<number> {
  let updated = 0
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const results = await saveSyncRecords(db, userId, await readChanged())
    updated += results.filter(({ action }) => action === 'updated').length
    if (!results.some(({ action }) => action === 'stale')) return updated
  }
  throw new Error('Could not change the records: they keep changing')
}

async function saveChunk(
  db: D1Database,
  userId: string,
  records: SyncRecord[],
  chunk: Array<[string, number[]]>,
  results: SyncSaveResult[],
  deviceId?: string
): Promise<void> {
  let pending = chunk

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const stored = await readRows(
      db,
      userId,
      pending.map(([key]) => key)
    )
    const writes = new Map<string, PendingWrite>()

    for (const [key, indexes] of pending) {
      const write = await decideGroup(
        stored.get(key),
        indexes.map(index => records[index]),
        (position, result) => (results[indexes[position]] = result)
      )
      if (write) writes.set(key, { ...write, position: writes.size })
    }
    if (writes.size === 0) return

    const written = await writeRows(
      db,
      userId,
      [...writes.values()],
      deviceId ?? null
    )

    pending = pending.filter(([key, indexes]) => {
      const seq = written.get(key)
      if (seq === undefined) return writes.has(key)
      for (const index of indexes) {
        const { action } = results[index]
        if (action === 'created' || action === 'updated') {
          results[index] = { action, seq }
        }
      }
      return false
    })
    if (pending.length === 0) return
  }

  throw new Error(
    `Could not save ${pending.length} records: they keep changing`
  )
}

/** Reports a result per copy, and returns the one write that they lead to. */
async function decideGroup(
  row: StoredRow | undefined,
  copies: SyncRecord[],
  report: (position: number, result: SyncSaveResult) => void
): Promise<Omit<PendingWrite, 'position'> | null> {
  let current: StoredSyncRecord | null = row
    ? {
        data: parseData(row.data),
        deletedAt: row.deleted_at,
        savedAt: row.updated_at,
      }
    : null
  let dataChanged = false
  let changed = false

  copies.forEach((copy, position) => {
    if (
      copy.basedOnVersion !== undefined &&
      copy.basedOnVersion !== (row?.version ?? null)
    ) {
      report(position, { action: 'stale' })
      return
    }
    const decision = decideSync(current, copy.data)
    if (decision.action === 'write') {
      current = { data: decision.data, deletedAt: null }
      dataChanged = true
      changed = true
      report(position, { action: row ? 'updated' : 'created' })
    } else if (decision.action === 'delete' && current) {
      current = { ...current, deletedAt: decision.deletedAt }
      changed = true
      report(position, { action: 'updated' })
    } else {
      report(position, {
        action: decision.action === 'delete' ? 'unchanged' : decision.action,
      })
    }
  })

  if (!changed || !current) return null
  const data = sanitizeForD1(current.data)
  return {
    id: row?.id ?? generateId('sync'),
    entityType: copies[0].entityType,
    entityId: copies[0].entityId,
    data: dataChanged ? JSON.stringify(data) : null,
    checksum: dataChanged ? await calculateChecksum(data) : null,
    deletedAt: current.deletedAt === null ? null : String(current.deletedAt),
    ...(row && {
      storedVersion: row.version,
      storedDeletedAt: row.deleted_at,
    }),
  }
}

async function readRows(
  db: D1Database,
  userId: string,
  keys: string[]
): Promise<Map<string, StoredRow>> {
  const { results } = await db
    .prepare(
      `
      SELECT s.id, s.entity_type, s.entity_id, s.data, s.deleted_at, s.version,
             s.updated_at
      FROM json_each(?2) AS k
      CROSS JOIN sync_data AS s
      WHERE s.user_id = ?1
        AND s.entity_type = k.value ->> '$[0]'
        AND s.entity_id = k.value ->> '$[1]'
    `
    )
    .bind(userId, `[${keys.join(',')}]`)
    .all<StoredRow>()

  return new Map(
    results.map(row => [recordKey(row.entity_type, row.entity_id), row])
  )
}

/** Returns the sequence number of each row that was written. */
async function writeRows(
  db: D1Database,
  userId: string,
  writes: PendingWrite[],
  deviceId: string | null
): Promise<Map<string, number>> {
  const updates = writes.filter(write => write.storedVersion !== undefined)
  const inserts = writes.filter(write => write.storedVersion === undefined)

  // One batch is one transaction, so no other writer can take these sequence
  // numbers, and no reader sees a later number before these rows are there.
  const statements = [
    db
      .prepare(
        `
        INSERT INTO sync_sequence (id, current_value) VALUES (1, ?1)
        ON CONFLICT(id) DO UPDATE SET current_value = current_value + ?1
      `
      )
      .bind(writes.length),
  ]
  const seq = `(SELECT current_value FROM sync_sequence WHERE id = 1) - (w.value ->> '$.position')`

  if (updates.length > 0) {
    statements.push(
      db
        .prepare(
          `
          UPDATE sync_data
          SET data = COALESCE(w.value ->> '$.data', sync_data.data),
              checksum = COALESCE(w.value ->> '$.checksum', sync_data.checksum),
              version = COALESCE(sync_data.version, 0) + 1,
              updated_at = CURRENT_TIMESTAMP,
              deleted_at = w.value ->> '$.deletedAt',
              device_id = ?1,
              seq = ${seq}
          FROM json_each(?2) AS w
          WHERE sync_data.id = w.value ->> '$.id'
            AND sync_data.version IS w.value ->> '$.storedVersion'
            AND sync_data.deleted_at IS w.value ->> '$.storedDeletedAt'
          RETURNING entity_type, entity_id, seq
        `
        )
        .bind(deviceId, JSON.stringify(updates))
    )
  }

  if (inserts.length > 0) {
    // A row that another request added meanwhile is left alone and read again
    statements.push(
      db
        .prepare(
          `
          INSERT INTO sync_data (
            id, user_id, entity_type, entity_id, data,
            checksum, version, deleted_at, device_id, seq
          )
          SELECT w.value ->> '$.id', ?1,
                 w.value ->> '$.entityType', w.value ->> '$.entityId',
                 w.value ->> '$.data', w.value ->> '$.checksum',
                 1, w.value ->> '$.deletedAt', ?2, ${seq}
          FROM json_each(?3) AS w
          WHERE true
          ON CONFLICT DO NOTHING
          RETURNING entity_type, entity_id, seq
        `
        )
        .bind(userId, deviceId, JSON.stringify(inserts))
    )
  }

  const [, ...written] = await db.batch<{
    entity_type: string
    entity_id: string
    seq: number
  }>(statements)

  return new Map(
    written.flatMap(({ results }) =>
      results.map(
        row => [recordKey(row.entity_type, row.entity_id), row.seq] as const
      )
    )
  )
}

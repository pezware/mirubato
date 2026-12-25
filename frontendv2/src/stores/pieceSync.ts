import { isAxiosError } from 'axios'
import {
  repertoireApi,
  type RepertoireItem,
  type UpdateRepertoireInput,
} from '@/api/repertoire'
import { normalizeExistingScoreId } from '@/utils/scoreIdNormalizer'
import { readSynced, readUserId } from './logbookSyncState'
import { mergeWithServer, unsentChanges } from './unsentChanges'

/**
 * Keeps the pieces here and those of the account the same. What changes
 * without a connection, or signed out, is noted until the server has it.
 */

const REPERTOIRE_KEY = 'mirubato:repertoire:items'
/** Whose pieces are stored, also after signing out. */
const OWNER_KEY = 'mirubato:repertoire:owner'
/** Ids only, from earlier versions of the app. */
const OLD_DELETIONS_KEY = 'mirubato:repertoire:deletedItems'
const OLD_DISSOCIATIONS_KEY = 'mirubato:repertoire:dissociatedPieces'

export type Pieces = Map<string, RepertoireItem>

/** Its id is that of the score, so there is one for each piece. */
interface UnsentPiece {
  id: string
  action: 'save' | 'remove' | 'dissociate'
  /** The piece as it is here, unless it was removed. */
  item?: RepertoireItem
  /** Added here. The account may have it already, with other details. */
  isNew?: boolean
  /** Added again after a removal, which has to reach the server first. */
  isReplacement?: boolean
  /** Only what the person has set. */
  changes?: UpdateRepertoireInput
}

const unsent = unsentChanges<UnsentPiece>('pieces')

const isUrl = (link: string) => {
  try {
    return Boolean(new URL(link))
  } catch {
    return false
  }
}

/** What the server accepts of a piece. */
export const toPieceInput = ({
  status,
  difficultyRating,
  personalNotes,
  referenceLinks,
}: Partial<RepertoireItem>): UpdateRepertoireInput => ({
  status,
  difficultyRating: difficultyRating ?? undefined,
  personalNotes: personalNotes ?? undefined,
  referenceLinks: referenceLinks?.filter(isUrl),
})

export function readPieces(): Pieces {
  try {
    const stored: RepertoireItem[] = JSON.parse(
      localStorage.getItem(REPERTOIRE_KEY) ?? '[]'
    )
    const pieces: Pieces = new Map()
    for (const item of stored) {
      // One damaged piece must not cost the others
      if (typeof item?.scoreId !== 'string') continue
      const scoreId = normalizeExistingScoreId(item.scoreId)
      const other = pieces.get(scoreId)
      if (!other || item.updatedAt > other.updatedAt) {
        pieces.set(scoreId, { ...item, scoreId })
      }
    }
    return pieces
  } catch (error) {
    console.error('Failed to read pieces from storage:', error)
    return new Map()
  }
}

export const writePieces = (pieces: Pieces) =>
  localStorage.setItem(REPERTOIRE_KEY, JSON.stringify([...pieces.values()]))

const noteOf = (userId: string | null, id: string) =>
  unsent.list(userId).find(note => note.id === id)

/** The account whose pieces are stored. */
export const previousOwner = () =>
  localStorage.getItem(OWNER_KEY) ?? readSynced().userId

/**
 * Who a change belongs to. Signed out, that is the account whose piece it is,
 * or nobody yet if the piece was added since.
 */
const ownerOf = (id: string): string | null =>
  readUserId() ?? (noteOf(null, id)?.action === 'save' ? null : previousOwner())

/** Whether the server lacks something about a piece of the current account. */
export const isPieceUnsent = (id: string) =>
  noteOf(readUserId(), id) !== undefined

/** Whether the server lacks any change of the current account's pieces. */
export const hasUnsentPieces = () => unsent.list(readUserId()).length > 0

/** Notes an added piece without losing what already waits for the same one. */
function addSave(owner: string | null, note: UnsentPiece): boolean {
  const before = noteOf(owner, note.id)
  const kept =
    before?.action === 'save'
      ? {
          isReplacement: before.isReplacement,
          changes: { ...before.changes, ...note.changes },
        }
      : { isReplacement: before !== undefined }
  return unsent.add(owner, [{ ...note, ...kept }])
}

export const notePieceAdded = (item: RepertoireItem): boolean =>
  addSave(readUserId(), {
    id: item.scoreId,
    action: 'save',
    item,
    isNew: true,
  })

export function notePieceChanged(
  item: RepertoireItem,
  updates: Partial<RepertoireItem>
): void {
  const id = item.scoreId
  const owner = ownerOf(id)
  const before = noteOf(owner, id)
  const changes = Object.fromEntries(
    Object.entries(toPieceInput(updates)).filter(
      ([, value]) => value !== undefined
    )
  )
  unsent.add(owner, [
    {
      id,
      action: 'save',
      item,
      isNew: before?.isNew,
      isReplacement: before?.isReplacement,
      changes: { ...before?.changes, ...changes },
    },
  ])
}

export function notePieceRemoved(
  id: string,
  action: 'remove' | 'dissociate'
): void {
  const owner = ownerOf(id)
  const before = noteOf(owner, id)
  // It never reached any account, so none has to remove it. The next one to
  // sign in may have a piece of its own with this id.
  if (owner === null && before?.isNew) unsent.remove(null, [before])
  else unsent.add(owner, [{ id, action }])
}

/** Adds pieces from a file. Those that are here already stay as they are. */
export function importPieces(items: RepertoireItem[]): void {
  const pieces = readPieces()
  for (const item of items) {
    const scoreId = normalizeExistingScoreId(item.scoreId)
    if (pieces.has(scoreId)) continue
    const piece = { ...item, scoreId }
    pieces.set(scoreId, piece)
    if (!notePieceAdded(piece)) throw new Error('No room for the pieces')
  }
  writePieces(pieces)
}

const readIds = (key: string): string[] => {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(ids) ? ids.map(id => String(id)) : []
  } catch {
    return []
  }
}

/**
 * Earlier versions noted no owner, and not which pieces were added here. So
 * each one is sent, unless the account has it. The owner is known only until
 * the logbook changes over to the account that signs in.
 */
export function adoptOldPieces(userId: string): void {
  if (localStorage.getItem(OWNER_KEY) !== null) return
  const owner = previousOwner() ?? userId
  for (const [id, item] of readPieces()) {
    const queue = noteOf(null, id) ? null : owner
    const note = noteOf(queue, id) ?? { id, action: 'save' as const, item }
    unsent.add(queue, [{ ...note, isNew: true }])
  }
  const removed = (key: string, action: 'remove' | 'dissociate') => {
    const ids = readIds(key).map(normalizeExistingScoreId)
    unsent.add(
      owner,
      ids
        .filter(id => !noteOf(owner, id) && !noteOf(null, id))
        .map(id => ({ id, action }))
    )
    localStorage.removeItem(key)
  }
  removed(OLD_DELETIONS_KEY, 'remove')
  removed(OLD_DISSOCIATIONS_KEY, 'dissociate')
  localStorage.setItem(OWNER_KEY, owner)
}

const withUnsent = (pieces: Pieces, userId: string): Pieces => {
  const all = new Map(pieces)
  for (const note of unsent.list(userId)) {
    const { id, action, item, isReplacement, changes } = note
    const piece = all.get(id)
    if (action !== 'save') all.delete(id)
    else if (piece && !isReplacement) all.set(id, { ...piece, ...changes })
    else if (item) all.set(id, item)
  }
  return all
}

/**
 * The stored pieces for the account that signs in: its own, and those added
 * while signed out. Those of another account leave. The server has them, and
 * their unsent changes wait until that account is back.
 */
export function takePiecesFor(userId: string): Pieces {
  adoptOldPieces(userId)
  const waiting = unsent.list(null)
  for (const note of waiting) {
    if (note.action === 'save') addSave(userId, note)
    else unsent.add(userId, [note])
  }
  unsent.remove(null, waiting)

  const isSame = previousOwner() === userId
  const pieces = withUnsent(isSame ? readPieces() : new Map(), userId)
  writePieces(pieces)
  localStorage.setItem(OWNER_KEY, userId)
  return pieces
}

const statusOf = (error: unknown) =>
  isAxiosError(error) ? error.response?.status : undefined

async function send(
  { id, action, item, isNew, isReplacement, changes }: UnsentPiece,
  onServer: Set<string>,
  isCurrent: () => boolean
): Promise<void> {
  const isInTheWay = isReplacement && onServer.has(id)
  if (isInTheWay) {
    // Its practice entries were taken care of when it was removed here
    await send({ id, action: 'remove' }, onServer, isCurrent)
    if (!isCurrent()) return
  }
  if (action === 'save' && isNew && (isInTheWay || !onServer.has(id))) {
    if (!item) return
    const { personalNotes, ...rest } = toPieceInput(item)
    await repertoireApi.add({
      scoreId: id,
      ...rest,
      personalNotes: personalNotes || undefined,
    })
    return
  }
  try {
    if (action === 'remove') await repertoireApi.remove(id)
    else if (action === 'dissociate') await repertoireApi.dissociate(id)
    else if (changes && Object.keys(changes).length > 0) {
      await repertoireApi.update(id, changes)
    }
  } catch (error) {
    // Removed on another device
    if (statusOf(error) !== 404) throw error
  }
}

const fetchPieces = async (): Promise<Pieces> => {
  const { items } = await repertoireApi.list()
  const pieces: Pieces = new Map()
  for (const item of items) {
    const scoreId = normalizeExistingScoreId(item.scoreId)
    const other = pieces.get(scoreId)
    if (!other || item.updatedAt > other.updatedAt) {
      pieces.set(scoreId, { ...item, scoreId })
    }
  }
  return pieces
}

/**
 * Sends the unsent changes, then returns the pieces of the account, or null if
 * another one signed in meanwhile. A change that the server refuses holds up
 * no other and stays noted. Fails if the server can't be reached.
 */
export async function syncPieces(
  userId: string,
  current: () => Pieces
): Promise<Pieces | null> {
  const isCurrent = () => readUserId() === userId
  const tried = new Set<string>()
  const untried = () =>
    unsent.list(userId).filter(note => !tried.has(JSON.stringify(note)))

  let pieces = new Map(current())
  do {
    const notes = untried()
    if (notes.length > 0) {
      const onServer = new Set((await fetchPieces()).keys())
      for (const note of notes) {
        if (!isCurrent()) return null
        tried.add(JSON.stringify(note))
        try {
          await send(note, onServer, isCurrent)
          if (!isCurrent()) return null
          unsent.remove(userId, [note])
        } catch (error) {
          if (statusOf(error) === undefined) throw error
          console.warn('Could not send a piece yet:', note.id, error)
        }
      }
    }
    if (!isCurrent()) return null

    const before = current()
    const fetched = await fetchPieces()
    if (!isCurrent()) return null
    pieces = withUnsent(mergeWithServer(fetched, before, current()), userId)
    // Something may have changed here meanwhile
  } while (untried().length > 0)
  return pieces
}

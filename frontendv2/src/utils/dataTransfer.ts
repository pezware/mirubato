import { z } from 'zod'
import type { User } from '../api/auth'
import type { Goal as PieceGoal } from '../api/goals'
import type { Goal, LogbookEntry } from '../api/logbook'
import type {
  PlanOccurrence,
  PlanTemplate,
  PracticePlan,
} from '../api/planning'
import type { RepertoireItem } from '../api/repertoire'
import { useAuthStore } from '../stores/authStore'
import { normalizeToIsoString, useLogbookStore } from '../stores/logbookStore'
import { readSynced, readUserId } from '../stores/logbookSyncState'
import { hasUnsentPieces, importPieces } from '../stores/pieceSync'
import { usePlanningStore } from '../stores/planningStore'
import { hasUnsentGoals, useRepertoireStore } from '../stores/repertoireStore'
import {
  isPresetOf,
  type LocalPresets,
  presetEditTime,
} from './metronomePresetSync'

/**
 * Everything of a person in one file, to keep or to take to another device.
 * What `collectData` puts in, `importData` takes back, except where noted.
 */

const VERSION = '2.1'
const NEWEST_READABLE = 2

const KEYS = {
  goals: 'mirubato:logbook:goals',
  entryScores: 'mirubato:logbook:scoreMetadata',
  pieceScores: 'mirubato:repertoire:scoreMetadata',
  pieceGoals: 'mirubato:repertoire:goals',
  techniques: 'mirubato:custom-techniques',
  metronome: 'mirubato-metronome-settings',
  presets: 'mirubato-metronome-presets',
  autoLogging: 'autoLoggingConfig',
  user: 'mirubato:user-preferences',
} as const

interface ScoreName {
  id: string
  title: string
  composer: string
}

export interface DataExport {
  version: string
  exportDate: string
  /** Whether the server's data was fetched for it. */
  dataSource: 'local' | 'synced'

  logbook: LogbookEntry[]
  goals: Goal[]
  repertoire: RepertoireItem[]
  repertoireGoals: PieceGoal[]
  practicePlans: PracticePlan[]
  planOccurrences: PlanOccurrence[]
  scoreMetadata: Record<string, { title: string; composer?: string }>
  repertoireScoreMetadata: ScoreName[]
  customTechniques: string[]
  customInstruments: string[]
  metronomePresets: LocalPresets
  /** Taken back only on a device that has none yet. */
  metronomeSettings: Record<string, unknown> | null
  autoLoggingConfig: Record<string, unknown> | null

  /** The person's own published ones. Only the server keeps them. */
  planTemplates: PlanTemplate[]
  /** For the person to read, not taken back. */
  profile: Partial<Pick<User, 'id' | 'email' | 'displayName' | 'createdAt'>>
  preferences: Record<string, string | null>
}

export type ImportProblem = 'unreadable' | 'notOurs' | 'tooNew'

export class ImportFileError extends Error {
  problem: ImportProblem

  constructor(problem: ImportProblem) {
    super(`Could not import the file: ${problem}`)
    this.problem = problem
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const read = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

const readRecord = (key: string) => {
  const value = read(key)
  return isRecord(value) ? value : null
}

const readList = <T>(key: string): T[] => {
  const value = read(key)
  return Array.isArray(value) ? value : []
}

const write = (key: string, value: unknown) =>
  localStorage.setItem(key, JSON.stringify(value))

const withoutOwner = <T extends object>({
  user_id: _,
  ...record
}: T & { user_id?: string }) => record

/**
 * Loads all data, which the open page may not have needed so far. Returns
 * whether it includes what the server has.
 */
async function loadEverything(): Promise<boolean> {
  const logbook = useLogbookStore.getState()
  const pieces = useRepertoireStore.getState()
  const planning = usePlanningStore.getState()
  await logbook.loadEntries()
  await pieces.loadRepertoire()

  let isSynced = useAuthStore.getState().isAuthenticated
  const attempt = async (step: () => Promise<unknown>) => {
    try {
      await step()
    } catch (error) {
      console.warn('Could not fetch everything from the server:', error)
      isSynced = false
    }
  }
  if (isSynced) {
    await attempt(logbook.syncWithServer)
    await attempt(pieces.syncLocalData)
  }
  await planning.loadPlanningData()
  if (isSynced) await planning.loadTemplates()

  return (
    isSynced &&
    !useLogbookStore.getState().error &&
    !usePlanningStore.getState().isLocalMode &&
    !usePlanningStore.getState().error
  )
}

/** Another tab can sign in to another account at any time. */
const keepAccount = () => {
  const userId = readUserId()
  return () => {
    if (readUserId() !== userId) throw new Error('Another account signed in')
  }
}

export async function collectData(): Promise<DataExport> {
  const checkAccount = keepAccount()
  const isSynced = await loadEverything()
  checkAccount()
  const { user } = useAuthStore.getState()
  const logbook = useLogbookStore.getState()
  const pieces = useRepertoireStore.getState()
  const planning = usePlanningStore.getState()
  const customInstruments = readRecord(KEYS.user)?.customInstruments
  // Those of other accounts stay on a shared device, see metronomePresetSync
  const viewerId = readUserId() ?? readSynced().userId
  const presets = Object.entries(
    (readRecord(KEYS.presets) ?? {}) as LocalPresets
  )

  return {
    version: VERSION,
    exportDate: new Date().toISOString(),
    dataSource: isSynced ? 'synced' : 'local',
    logbook: logbook.entries.map(withoutOwner),
    goals: readList(KEYS.goals),
    repertoire: [...pieces.repertoire.values()],
    repertoireGoals: readList(KEYS.pieceGoals),
    practicePlans: planning.plans.map(withoutOwner),
    planOccurrences: planning.occurrences.map(withoutOwner),
    scoreMetadata: (readRecord(KEYS.entryScores) ??
      {}) as DataExport['scoreMetadata'],
    repertoireScoreMetadata: readList(KEYS.pieceScores),
    customTechniques: readList(KEYS.techniques),
    customInstruments: Array.isArray(customInstruments)
      ? customInstruments
      : [],
    metronomePresets: Object.fromEntries(
      presets
        .filter(
          ([, preset]) => !preset.deletedAt && isPresetOf(preset, viewerId)
        )
        .map(([id, { ownerId: _, ...preset }]) => [id, preset])
    ),
    metronomeSettings: readRecord(KEYS.metronome),
    autoLoggingConfig: readRecord(KEYS.autoLogging),
    planTemplates: planning.templates.filter(
      template => template.authorId === user?.id
    ),
    profile: {
      id: user?.id,
      email: user?.email,
      displayName: user?.displayName,
      createdAt: user?.createdAt,
    },
    preferences: {
      language: localStorage.getItem('i18nextLng'),
      privacyConsent: localStorage.getItem('mirubato:privacy-consent'),
      sidebarCollapsed: localStorage.getItem('mirubato:sidebarCollapsed'),
    },
  }
}

const strings = z
  .array(z.unknown())
  .catch([])
  .transform(list => list.filter(item => typeof item === 'string'))

const time = z
  .union([z.string(), z.number()])
  .transform(normalizeToIsoString)
  .pipe(z.string())

/** Earlier versions stored some values in capitals. */
const lowerCase = (value: unknown) =>
  typeof value === 'string' ? value.toLowerCase() : value

/** The records of a list that have the form that the app needs. */
const listOf = <T>(schema: z.ZodType<T>) =>
  z
    .array(z.unknown())
    .catch([])
    .transform(list =>
      list.flatMap(item => {
        const { data } = schema.safeParse(item)
        return data === undefined ? [] : [data]
      })
    )

const record = z.record(z.string(), z.unknown())
const text = z.string().optional().catch(undefined)

const entrySchema = z
  .looseObject({
    id: z.string(),
    timestamp: time,
    duration: z.number().catch(0),
    type: z
      .preprocess(
        lowerCase,
        z.enum([
          'practice',
          'performance',
          'lesson',
          'rehearsal',
          'technique',
          'status_change',
        ])
      )
      .catch('practice'),
    mood: z
      .preprocess(
        lowerCase,
        z.enum(['frustrated', 'neutral', 'satisfied', 'excited']).nullish()
      )
      .catch(null),
    instrument: z.preprocess(lowerCase, z.string().optional()).catch(undefined),
    pieces: listOf(
      z.looseObject({
        title: z.string(),
        composer: z.string().nullish().catch(null),
      })
    ),
    techniques: strings,
    goalIds: strings,
    tags: strings,
    notes: z.string().nullish().catch(null),
    createdAt: time.optional().catch(undefined),
    updatedAt: time.optional().catch(undefined),
  })
  .transform(({ user_id: _, createdAt, updatedAt, ...entry }) => ({
    ...entry,
    createdAt: createdAt ?? entry.timestamp,
    updatedAt: updatedAt ?? entry.timestamp,
  }))

const pieceSchema = z.looseObject({
  scoreId: z.string().min(1),
  status: z
    .enum(['planned', 'learning', 'polished', 'dropped'])
    .catch('planned'),
  difficultyRating: z.number().min(1).max(5).optional().catch(undefined),
  personalNotes: text,
  referenceLinks: strings,
})

const beats = z.array(z.boolean()).max(64)
/** What the server requires. It refuses all presets for one that lacks it. */
const presetSchema = z.object({
  name: z.string(),
  bpm: z.number(),
  beatsPerMeasure: z.number(),
  beatValue: z.number(),
  volume: z.number(),
  selectedPattern: z.string().max(100),
  customPattern: z
    .object({
      accent: beats,
      click: beats,
      woodblock: beats,
      shaker: beats,
      triangle: beats,
    })
    .optional()
    .catch(undefined),
  createdAt: z.string().max(40),
  lastModified: z.string().max(40),
  deletedAt: z.string().nullish(),
  ownerId: text,
})

const goalSchema = z.looseObject({ id: z.string(), title: z.string() })

const fileSchema = z.object({
  version: z.string(),
  exportDate: z.string(),
  dataSource: z.enum(['local', 'synced']).catch('local'),
  logbook: listOf(entrySchema),
  goals: listOf(goalSchema),
  repertoire: listOf(pieceSchema),
  repertoireGoals: listOf(goalSchema),
  practicePlans: listOf(
    z.looseObject({
      id: z.string(),
      title: z.string(),
      schedule: z.looseObject({ kind: z.string() }),
    })
  ),
  planOccurrences: listOf(
    z.looseObject({
      id: z.string(),
      planId: z.string(),
      segments: z.array(z.looseObject({})).optional().catch(undefined),
    })
  ),
  scoreMetadata: record.catch({}),
  repertoireScoreMetadata: listOf(
    z.looseObject({ id: z.string(), title: z.string() })
  ),
  customTechniques: strings,
  customInstruments: strings,
  metronomePresets: record.catch({}),
  metronomeSettings: record.nullable().catch(null),
  autoLoggingConfig: record.nullable().catch(null),
  planTemplates: listOf(z.looseObject({ id: z.string() })),
  profile: z
    .object({ id: text, email: text, displayName: text, createdAt: text })
    .catch({}),
  preferences: record.catch({}),
})

export interface ExportFile extends DataExport {
  /** How many records in it could not be read. */
  skipped: number
}

/** Reads a file, without the records in it that the app could not use. */
export function parseExport(content: string): ExportFile {
  let file: unknown
  try {
    file = JSON.parse(content)
  } catch {
    throw new ImportFileError('unreadable')
  }
  const { data } = fileSchema.safeParse(file)
  if (!data) throw new ImportFileError('notOurs')
  const version = Number.parseInt(data.version, 10)
  if (Number.isNaN(version)) throw new ImportFileError('notOurs')
  if (version > NEWEST_READABLE) {
    throw new ImportFileError('tooNew')
  }

  // Version 2.0 could hold deleted presets, and those of other accounts
  const presets = Object.entries(data.metronomePresets).flatMap(
    ([id, value]) => {
      const { data: preset } = presetSchema.safeParse(value)
      if (!preset) return []
      const { deletedAt, ownerId, ...rest } = preset
      if (deletedAt || (ownerId && ownerId !== data.profile.id)) return []
      return [[id, rest]]
    }
  )
  const lengthOf = (value: unknown) => (Array.isArray(value) ? value.length : 0)
  const read: Record<string, unknown> = data
  const skipped = Object.entries(file as object).reduce(
    (sum, [key, value]) =>
      key in read ? sum + lengthOf(value) - lengthOf(read[key]) : sum,
    0
  )

  // The schema covers what the app relies on, not every field of the types
  return {
    ...data,
    metronomePresets: Object.fromEntries(presets),
    skipped,
  } as unknown as ExportFile
}

const union = (present: string[], added: string[]) => [
  ...new Set([...present, ...added]),
]

const addMissing = <T extends { id: string }>(key: string, added: T[]) => {
  const present = readList<T>(key)
  const ids = new Set(present.map(({ id }) => id))
  write(key, [...present, ...added.filter(({ id }) => !ids.has(id))])
}

function importSettings(data: DataExport): void {
  write(KEYS.entryScores, {
    ...data.scoreMetadata,
    ...readRecord(KEYS.entryScores),
  })
  addMissing(KEYS.pieceScores, data.repertoireScoreMetadata)
  write(
    KEYS.techniques,
    union(readList(KEYS.techniques), data.customTechniques)
  )

  const user = readRecord(KEYS.user) ?? {}
  const instruments = Array.isArray(user.customInstruments)
    ? user.customInstruments
    : []
  write(KEYS.user, {
    ...user,
    customInstruments: union(instruments, data.customInstruments),
  })

  const ownerId = readUserId() ?? undefined
  const presets = (readRecord(KEYS.presets) ?? {}) as LocalPresets
  for (const [id, preset] of Object.entries(data.metronomePresets)) {
    const present = presets[id]
    if (present && !present.deletedAt) continue
    // Later than its deletion, if there was one
    const lastModified = present ? presetEditTime(present) : preset.lastModified
    presets[id] = { ...preset, id, ownerId, lastModified }
  }
  write(KEYS.presets, presets)

  for (const [key, settings] of [
    [KEYS.metronome, data.metronomeSettings],
    [KEYS.autoLogging, data.autoLoggingConfig],
  ] as const) {
    if (settings && localStorage.getItem(key) === null) write(key, settings)
  }
}

/**
 * Adds what is missing here, and changes nothing that is here already. Returns
 * whether the account has it too, or null without an account. If not, it is
 * sent later.
 */
export async function importData(data: DataExport): Promise<boolean | null> {
  const checkAccount = keepAccount()
  importSettings(data)
  useRepertoireStore.getState().importGoals(data.repertoireGoals)

  const logbook = useLogbookStore.getState()
  await logbook.importEntries(data.logbook)
  checkAccount()
  logbook.importGoals(data.goals)
  importPieces(data.repertoire)
  await usePlanningStore
    .getState()
    .importPlans(data.practicePlans, data.planOccurrences)

  await logbook.loadEntries()
  const pieces = useRepertoireStore.getState()
  await pieces.loadRepertoire()

  if (!useAuthStore.getState().isAuthenticated) return null
  try {
    const { failed } = await logbook.syncWithServer()
    await pieces.syncLocalData()
    return (
      failed === 0 &&
      !hasUnsentPieces() &&
      !hasUnsentGoals() &&
      !usePlanningStore.getState().hasUnsentPlans()
    )
  } catch (error) {
    console.warn('Could not send the imported data yet:', error)
    return false
  }
}

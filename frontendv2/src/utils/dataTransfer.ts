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
import { useLogbookStore } from '../stores/logbookStore'
import { readSynced, readUserId } from '../stores/logbookSyncState'
import { importPieces } from '../stores/pieceSync'
import { usePlanningStore } from '../stores/planningStore'
import { useRepertoireStore } from '../stores/repertoireStore'
import {
  isPresetOf,
  type LocalPreset,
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

const withoutOwner = <T extends { user_id?: string }>({
  user_id: _,
  ...record
}: T) => record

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
  await pieces.loadGoals()
  await planning.loadPlanningData()
  if (isSynced) await planning.loadTemplates()

  return (
    isSynced &&
    !useLogbookStore.getState().error &&
    !usePlanningStore.getState().isLocalMode &&
    !usePlanningStore.getState().error
  )
}

export async function collectData(): Promise<DataExport> {
  const isSynced = await loadEverything()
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
    logbook: logbook.entries,
    goals: readList(KEYS.goals),
    repertoire: [...pieces.repertoire.values()],
    repertoireGoals: [...pieces.goals.values()],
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

const STATUSES: ReadonlyArray<RepertoireItem['status']> = [
  'planned',
  'learning',
  'polished',
  'dropped',
]

/** Reads a file, without the records in it that the app could not show. */
export function parseExport(text: string): DataExport {
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    throw new ImportFileError('unreadable')
  }
  if (
    !isRecord(file) ||
    typeof file.version !== 'string' ||
    typeof file.exportDate !== 'string'
  ) {
    throw new ImportFileError('notOurs')
  }
  if (Number.parseInt(file.version, 10) > NEWEST_READABLE) {
    throw new ImportFileError('tooNew')
  }

  const data = file
  const records = <T>(key: keyof DataExport, required: string[]): T[] => {
    const list = data[key]
    if (!Array.isArray(list)) return []
    return list.filter(
      record =>
        isRecord(record) &&
        required.every(field => typeof record[field] === 'string')
    )
  }
  const strings = (key: keyof DataExport): string[] => {
    const list = data[key]
    return Array.isArray(list)
      ? list.filter(value => typeof value === 'string')
      : []
  }
  const record = (key: keyof DataExport) => {
    const value = data[key]
    return isRecord(value) ? value : null
  }

  return {
    version: file.version,
    exportDate: file.exportDate,
    dataSource: file.dataSource === 'synced' ? 'synced' : 'local',
    logbook: records<LogbookEntry>('logbook', ['id', 'timestamp']),
    goals: records<Goal>('goals', ['id', 'title']),
    repertoire: records<RepertoireItem>('repertoire', ['scoreId']).map(
      ({ difficultyRating: rating, ...item }) => ({
        ...item,
        status: STATUSES.includes(item.status) ? item.status : 'planned',
        difficultyRating:
          typeof rating === 'number' && rating >= 1 && rating <= 5
            ? rating
            : undefined,
      })
    ),
    repertoireGoals: records<PieceGoal>('repertoireGoals', ['id', 'title']),
    practicePlans: records<PracticePlan>('practicePlans', [
      'id',
      'title',
    ]).filter(plan => isRecord(plan.schedule)),
    planOccurrences: records<PlanOccurrence>('planOccurrences', [
      'id',
      'planId',
    ]),
    scoreMetadata: (record('scoreMetadata') ??
      {}) as DataExport['scoreMetadata'],
    repertoireScoreMetadata: records<ScoreName>('repertoireScoreMetadata', [
      'id',
      'title',
    ]),
    customTechniques: strings('customTechniques'),
    customInstruments: strings('customInstruments'),
    metronomePresets: Object.fromEntries(
      Object.entries(record('metronomePresets') ?? {}).filter(
        (entry): entry is [string, LocalPreset] =>
          isRecord(entry[1]) && typeof entry[1].name === 'string'
      )
    ),
    metronomeSettings: record('metronomeSettings'),
    autoLoggingConfig: record('autoLoggingConfig'),
    planTemplates: records<PlanTemplate>('planTemplates', ['id']),
    profile: record('profile') ?? {},
    preferences: (record('preferences') ?? {}) as DataExport['preferences'],
  }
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
  importSettings(data)
  addMissing(KEYS.pieceGoals, data.repertoireGoals)

  const logbook = useLogbookStore.getState()
  await logbook.importEntries(data.logbook)
  logbook.importGoals(data.goals)
  importPieces(data.repertoire)
  await usePlanningStore
    .getState()
    .importPlans(data.practicePlans, data.planOccurrences)

  await logbook.loadEntries()
  const pieces = useRepertoireStore.getState()
  await pieces.loadGoals()
  await pieces.loadRepertoire()

  if (!useAuthStore.getState().isAuthenticated) return null
  try {
    const { failed } = await logbook.syncWithServer()
    await pieces.syncLocalData()
    return failed === 0 && !usePlanningStore.getState().hasUnsentPlans()
  } catch (error) {
    console.warn('Could not send the imported data yet:', error)
    return false
  }
}

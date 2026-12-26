import { CURRENT_STATE_VERSION, type AppState } from '../types'
import { dayKey } from './time'
import { clipBackupMatches, readClipBackup, restoreClipBackup, type BackupClip } from './clips'
import { GYM_EXERCISE_BY_ID } from '../data/gym/exercises'
import { countUnit } from './gym/progression'
import { openBackupWorkouts, sameOpenWorkouts, type OpenBackupWorkout } from './backupWorkouts'
import { forgetUnfinishedWork } from './store'
import { GYM_WRITER_KEY } from './gym/draft'

/**
 * Save the whole state to a file the athlete keeps.
 *
 * This is the only defence against losing months of training to a cleared
 * browser, so it is written for the awkward browsers rather than the easy one.
 * The anchor is put in the document because a detached one has historically
 * been ignored, and the object URL is released on a later turn: revoking it in
 * the same tick as the click races the download and silently produces nothing
 * on WebKit, which is most of this app's phones.
 */
function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

export class OpenWorkBeforeExport extends Error {
  constructor(readonly workouts: OpenBackupWorkout[]) { super('Review the workouts in progress before downloading.') }
}
export class BackupChanged extends Error {}

export async function exportData(state: AppState, logsOnly = false, reviewed: OpenBackupWorkout[] = [], getCurrent = () => state): Promise<boolean> {
  const check = () => {
    const current = getCurrent()
    if (current.epoch !== state.epoch || current.rev !== state.rev) throw new BackupChanged('Your training changed while the backup was being prepared. Download again to include the latest work.')
    const open = openBackupWorkouts(current)
    if (open.length && !sameOpenWorkouts(open, reviewed)) throw new OpenWorkBeforeExport(open)
    return open.length > 0
  }
  check()
  const clips = logsOnly ? [] : await readClipBackup()
  const prefix = logsOnly ? 'fitness-lab-training' : 'fitness-lab-backup'
  const filename = `${prefix}-${dayKey(Date.now())}`
  const blob = clips.length ? await (await import('./mediaArchive')).makeMediaArchive(state, clips)
    : new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' })
  if (!logsOnly && !await clipBackupMatches(clips))
    throw new BackupChanged('Your recordings or pin choices changed while the backup was being prepared. Download again to include the latest changes.')
  const omitted = check()
  download(blob, filename + (clips.length ? '.zip' : '.json'))
  return omitted
}

export const BACKUP_ACCEPT = '.json,.zip,application/json,application/zip,application/x-zip-compressed'

export async function readImportFile(file: File): Promise<{ raw: unknown; clips: BackupClip[] }> {
  if (/\.zip$/i.test(file.name) || ['application/zip', 'application/x-zip-compressed'].includes(file.type)) {
    const { readMediaArchive } = await import('./mediaArchive')
    return readMediaArchive(file)
  }
  const raw = await new Promise<unknown>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read the file.'))
    reader.onload = () => {
      try {
        resolve(JSON.parse(String(reader.result)))
      } catch {
        reject(new Error('That file is not valid JSON.'))
      }
    }
    reader.readAsText(file)
  })
  return { raw, clips: [] }
}

export function restoreTrainingBackup(state: AppState, clips: BackupClip[], commit: (next: AppState) => boolean,
  destination?: { reviewed: OpenBackupWorkout[]; getState: () => AppState }): Promise<boolean> {
  const replace = (next: AppState) => {
    if (destination && !sameOpenWorkouts(destination.reviewed, openBackupWorkouts(destination.getState()))) return false
    const applied = commit(next)
    if (applied && destination) forgetUnfinishedWork()
    return applied
  }
  const restore = () => restoreClipBackup(clips, (keys) => {
    if (!keys.size) return replace(state)
    const sessions = state.sessions.map((session) => ({
      ...session,
      sets: session.sets.map((set) => {
        const attachment = set.clipKey && keys.get(set.clipKey)
        const evidence = set.form?.clipKey && keys.get(set.form.clipKey)
        if (!attachment && !evidence) return set
        return { ...set, ...(attachment && { clipKey: attachment }),
          ...(evidence && set.form && { form: { ...set.form, clipKey: evidence } }) }
      }),
    }))
    return replace({ ...state, sessions })
  })
  const locks = globalThis.navigator?.locks
  if (!destination || !locks) return restore()
  // A player in another tab owns its live data. Keep both writers out from final review through replacement.
  const withWriter = async (key: string, next: () => Promise<boolean>): Promise<boolean> => locks.request(key, { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error('A workout is open in another tab. Save or close it there, then choose the backup again.')
    return next()
  })
  return withWriter('planchelab.skillWriter', () => withWriter(GYM_WRITER_KEY, restore))
}

/** Why a file was refused, so a caller can act on the reason rather than the wording. */
export type ImportRefusal = 'not-backup' | 'incomplete' | 'newer-version'

export class ImportError extends Error {
  readonly reason: ImportRefusal
  constructor(reason: ImportRefusal, message: string) {
    super(message)
    this.name = 'ImportError'
    this.reason = reason
  }
}

/** Reject unrelated JSON before any existing history or clips are touched. */
export function validateImport(raw: unknown): asserts raw is AppState {
  if (typeof raw !== 'object' || raw === null) throw new ImportError('not-backup', 'That JSON is not a Fitness Lab backup.')
  const candidate = raw as Partial<AppState>
  // A newer version's backup is a real backup this version cannot read in
  // full; calling it incomplete sent athletes looking for a better file.
  if (Number.isInteger(Number(candidate.version)) && Number(candidate.version) > CURRENT_STATE_VERSION) {
    throw new ImportError(
      'newer-version',
      'This backup was made by a newer version of Fitness Lab. Refresh the app to update it, then import the file again.',
    )
  }
  if (
    !Number.isInteger(Number(candidate.version)) ||
    Number(candidate.version) < 1 ||
    Number(candidate.version) > CURRENT_STATE_VERSION ||
    typeof candidate.onboarded !== 'boolean' ||
    !Array.isArray(candidate.sessions) ||
    typeof candidate.settings !== 'object' ||
    candidate.settings === null ||
    typeof candidate.stepId !== 'string'
  ) {
    throw new ImportError('incomplete', 'That JSON is not a complete Fitness Lab backup.')
  }
}

/** What an import would replace on this device, counted the way the dialog names it. */
export interface ReplacedData {
  sessions: number
  gymSessions: number
  places: number
  activities: number
}

export function dataOnDevice(state: AppState): ReplacedData {
  return {
    sessions: state.sessions.length,
    gymSessions: state.gym?.sessions.length ?? 0,
    places: state.gym?.locations.length ?? 0,
    activities: state.gym?.activities?.length ?? 0,
  }
}

function csvCell(v: string | number | undefined): string {
  if (v === undefined) return ''
  // Session and place names can be entered by the athlete or come from a backup.
  const s = typeof v === 'string' && /^\s*[=+@-]/.test(v) ? "'" + v : String(v)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/**
 * Every logged set as one CSV row — skill holds and gym lifts together, for a
 * spreadsheet. The downloadable backup can be imported back into the app.
 */
export function setsCsv(state: AppState): string {
  const rows: (string | number | undefined)[][] = [
    ['date', 'kind', 'session', 'place', 'exercise', 'section', 'set', 'load_kg', 'unit', 'reps', 'hold_sec', 'rpe', 'distance_m', 'contacts'],
  ]
  const places = new Map((state.gym?.locations ?? []).map((l) => [l.id, l.name]))
  for (const s of state.sessions) {
    s.sets.forEach((set, i) =>
      rows.push([
        new Date(set.at).toISOString(),
        'skill',
        s.quickName ?? s.workoutName,
        places.get(set.placeId ?? s.placeId ?? '') ?? '',
        set.exerciseId,
        set.section,
        i + 1,
        undefined,
        undefined,
        set.kind === 'reps' ? set.value : undefined,
        set.kind === 'hold' ? set.value : undefined,
        set.rpe,
        undefined,
        undefined,
      ]),
    )
  }
  for (const s of state.gym?.sessions ?? []) {
    for (const log of s.exercises) {
      const ex = GYM_EXERCISE_BY_ID[log.exerciseId]
      log.sets.forEach((set, i) => {
        const measure = countUnit(ex, set)
        rows.push([
          new Date(set.at).toISOString(),
          'gym',
          s.name,
          places.get(s.locationId) ?? '',
          log.exerciseId,
          set.warmup ? 'warmup' : 'main',
          i + 1,
          set.kg !== undefined ? Math.round(set.kg * 100) / 100 : undefined,
          set.unit,
          measure === 'reps' ? set.reps : undefined,
          measure === 'seconds' ? set.reps : undefined,
          set.rpe,
          measure === 'trips' ? set.reps * ex.distanceM! : undefined,
          measure === 'contacts' ? set.reps : undefined,
        ])
      })
    }
  }
  rows.sort((a, b) => (a[0] === 'date' ? -1 : b[0] === 'date' ? 1 : String(a[0]).localeCompare(String(b[0]))))
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n'
}

export function exportCsv(state: AppState) {
  const blob = new Blob([setsCsv(state)], { type: 'text/csv' })
  download(blob, `fitness-lab-sets-${dayKey(Date.now())}.csv`)
}

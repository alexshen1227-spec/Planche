import type { AppState } from '../types'
import { MAX_EMPTY_DRAFT_AGE_MS, SKILL_DRAFT_KEY, type SessionDraft } from './draft'
import { GYM_DRAFT_KEY, type GymDraft } from './gym/draft'

export interface OpenBackupWorkout {
  kind: 'gym' | 'skill'
  id: string
  name: string
  sets: number
  pendingHold?: true
  resumable: boolean
  /** The exact version the athlete reviewed, including edits to an already logged set. */
  snapshot: string
}

function stored(key: string): string | null {
  try { return globalThis.localStorage?.getItem(key) ?? null } catch { return null }
}

/** The players persist separately from history. Reading them for backup never advances a timer or removes a draft. */
export function openBackupWorkouts(state: AppState, now = Date.now()): OpenBackupWorkout[] {
  const result: OpenBackupWorkout[] = []
  const gym = stored(GYM_DRAFT_KEY)
  if (gym) try {
    const d = JSON.parse(gym) as GymDraft
    if (d && typeof d.id === 'string' && Array.isArray(d.items) && (!d.epoch || !state.epoch || d.epoch === state.epoch) &&
        !state.gym?.deletedSessionIds?.includes(d.id) && (d.resumeFrom !== undefined || !state.gym?.sessions.some((s) => s.id === d.id))) {
      const sets = d.items.reduce((n, it) => n + (Array.isArray(it?.sets) ? it.sets.filter((s) => s?.done).length : 0), 0)
      const name = typeof d.name === 'string' && d.name.trim() ? d.name : 'Gym workout'
      result.push({ kind: 'gym', id: d.id, name, sets, resumable: true, snapshot: gym })
    }
  } catch { /* An unreadable snapshot cannot be resumed by its player. */ }
  const skill = stored(SKILL_DRAFT_KEY)
  if (skill) try {
    const d = JSON.parse(skill) as SessionDraft
    if (d && (d.v === 1 || d.v === 2) && d.workout && Array.isArray(d.logs) && (!d.epoch || !state.epoch || d.epoch === state.epoch) &&
        (d.logs.length || now - d.savedAt <= MAX_EMPTY_DRAFT_AGE_MS)) {
      const id = d.sessionId ?? `skill-${d.startedAt || d.savedAt}`
      if (!state.deletedSessionIds?.includes(id) && !state.sessions.some((s) => s.id === id)) {
        const pendingHold = d.wasHolding && d.holdElapsed > 1 || (d.interrupted ?? 0) > 0
        const resumable = Boolean(d.logs.length || pendingHold || d.attemptReport || Object.keys(d.skippedByBlock ?? {}).length)
        const name = typeof d.workout.name === 'string' && d.workout.name.trim() ? d.workout.name : 'Calisthenics workout'
        result.push({ kind: 'skill', id, name, sets: d.logs.length, ...(pendingHold ? { pendingHold: true } : {}), resumable, snapshot: skill })
      }
    }
  } catch { /* An unreadable snapshot cannot be resumed by its player. */ }
  return result
}

export function sameOpenWorkouts(a: OpenBackupWorkout[], b: OpenBackupWorkout[]): boolean {
  return a.length === b.length && a.every((item, i) => item.kind === b[i].kind && item.snapshot === b[i].snapshot)
}

export const BACKUP_RESUME_EVENT = 'planchelab:resume-backup-workout'

import { assistAppliesTo, isSurfaceAware } from './skills'
import { EXERCISE_BY_ID } from '../data/exercises'
import type { AppState, AssistType, SetLog, TrainingSurface } from '../types'
import { OUTSIDE_DRAFT_KEY } from './storageKeys'

export interface PracticeSet {
  exerciseId: string
  value: string
  surface: TrainingSurface
  side?: SetLog['side']
  assist?: AssistType
  assistNote?: string
  rpe?: number
}

export interface OutsideDraft {
  id: string
  epoch?: string
  openedAt: number
  rows: PracticeSet[]
  selected: number
  when: string
  place: string
}

export function readOutsideDraft(state: Pick<AppState, 'epoch' | 'sessions' | 'deletedSessionIds'>): OutsideDraft | null {
  try {
    const draft: OutsideDraft | null = JSON.parse(localStorage.getItem(OUTSIDE_DRAFT_KEY) ?? 'null')
    if (!draft || draft.epoch !== state.epoch || typeof draft.id !== 'string' || !draft.id ||
        !Number.isFinite(draft.openedAt) || !Array.isArray(draft.rows) || !draft.rows.length ||
        !Number.isInteger(draft.selected) || draft.selected < 0 || draft.selected >= draft.rows.length ||
        typeof draft.when !== 'string' || typeof draft.place !== 'string' ||
        state.deletedSessionIds?.includes(draft.id) || state.sessions.some((s) => s.id === draft.id)) return null
    if (!draft.rows.every(isPracticeSet)) return null
    return draft
  } catch { return null }
}

export function isPracticeSet(row: PracticeSet): boolean {
  return !!row && Object.hasOwn(EXERCISE_BY_ID, row.exerciseId) && typeof row.value === 'string' &&
    (row.surface === 'floor' || row.surface === 'parallettes') &&
    (row.side === undefined || row.side === 'left' || row.side === 'right') &&
    (row.assist === undefined || ['none', 'band', 'feet', 'partner', 'other'].includes(row.assist)) &&
    (row.assistNote === undefined || typeof row.assistNote === 'string') &&
    (row.rpe === undefined || (Number.isInteger(row.rpe) && row.rpe >= 1 && row.rpe <= 10))
}

export function validSet(row: PracticeSet): boolean {
  const ex = EXERCISE_BY_ID[row.exerciseId]
  const n = Number(row.value)
  if (!ex || !row.value.trim() || !Number.isFinite(n) || (ex.perSide && !row.side)) return false
  return ex.type === 'hold' ? n >= 0 && n <= 3600 && Math.abs(n * 10 - Math.round(n * 10)) < 1e-7
    : Number.isInteger(n) && n >= 1 && n <= 1000
}

export function practiceSetLog(item: PracticeSet, at: number): SetLog {
  const exercise = EXERCISE_BY_ID[item.exerciseId]
  const note = item.assistNote?.trim()
  return {
    exerciseId: item.exerciseId, kind: exercise.type, value: Number(item.value), target: Number(item.value),
    section: exercise.category === 'mobility' ? 'cooldown' : exercise.category === 'core' ? 'core' : 'main',
    at,
    ...(isSurfaceAware(exercise) ? { surface: item.surface } : {}),
    ...(exercise.perSide ? { side: item.side } : {}),
    ...(assistAppliesTo(exercise) && item.assist ? { assist: item.assist,
      ...(item.assist !== 'none' && note ? { assistNote: note } : {}) } : {}),
    ...(exercise.type === 'hold' ? { timing: { method: 'edited' } } : {}),
    ...(item.rpe !== undefined ? { rpe: item.rpe } : {}),
  }
}

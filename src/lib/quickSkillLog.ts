import { EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { defaultSurface } from '../data/equipment'
import type { AppState, Session } from '../types'
import { activeSkills, sessionSkillSteps, stepOfSkill } from './skills'
import { isPracticeSet, practiceSetLog, validSet, type PracticeSet } from './outsidePracticeDraft'
import { QUICK_SKILL_DRAFT_KEY } from './storageKeys'

export const DEFAULT_QUICK_NAME = 'Calisthenics session'

export interface QuickSet extends PracticeSet {
  at?: number
  pausedMs?: number
  timed?: boolean
  followSetup?: boolean
  /** Explicitly added by the athlete, unlike the blank input after the last logged set. */
  queued?: boolean
}

export interface QuickSkillDraft {
  id: string
  epoch?: string
  name: string
  place: string
  openedAt: number
  /** Last change in the open editor. Time away on a reload does not count as training. */
  updatedAt: number
  pausedMs: number
  /** Performed sets first, then the current set and any exercises lined up for later. */
  rows: QuickSet[]
  selected: number
  timerAt?: number
}

export function newQuickSkillDraft(state: AppState, id: string, now: number): QuickSkillDraft {
  const step = STEP_BY_ID[stepOfSkill(state, activeSkills(state)[0])]
  const surface = defaultSurface(state.profile.equipment, state.profile.preferredSurface)
  return { id, epoch: state.epoch, openedAt: now, updatedAt: now, pausedMs: 0, name: '',
    place: state.gym?.activeLocationId ?? '', selected: 0, rows: [{ exerciseId: step.keyExerciseId, surface, value: '' }] }
}

export function readQuickSkillDraft(state: Pick<AppState, 'epoch' | 'sessions' | 'deletedSessionIds'>): QuickSkillDraft | null {
  try {
    const d: QuickSkillDraft | null = JSON.parse(localStorage.getItem(QUICK_SKILL_DRAFT_KEY) ?? 'null')
    if (!d || d.epoch !== state.epoch || typeof d.id !== 'string' || !d.id || typeof d.name !== 'string' || d.name.length > 60 ||
      typeof d.place !== 'string' || !Number.isFinite(d.openedAt) || d.openedAt < 0 || !Number.isFinite(d.updatedAt) ||
      !Number.isFinite(d.pausedMs) || d.pausedMs < 0 || !Array.isArray(d.rows) || !d.rows.length ||
      !Number.isInteger(d.selected) || d.selected < 0 || d.selected >= d.rows.length ||
      (d.timerAt !== undefined && !Number.isFinite(d.timerAt)) || state.deletedSessionIds?.includes(d.id) ||
      state.sessions.some((s) => s.id === d.id)) return null
    let previous = -1
    for (const row of d.rows) {
      if (!isPracticeSet(row) || [row.queued, row.followSetup, row.timed].some((v) => v !== undefined && typeof v !== 'boolean')) return null
      if (row.at === undefined) { previous = Infinity; continue }
      if (!Number.isFinite(row.at) || row.at <= previous || row.at < 0 || !Number.isFinite(row.pausedMs)) return null
      previous = row.at
    }
    return d.rows.at(-1)?.at === undefined ? d : null
  } catch { return null }
}

/** Bring back only the movement setup. Every result, effort and time must be earned afresh. */
export function repeatQuickSession(draft: QuickSkillDraft, session: Session): QuickSkillDraft {
  if (draft.rows.some((r) => r.at !== undefined || r.value) || draft.timerAt !== undefined) return draft
  const rows = session.sets.filter((s) => Object.hasOwn(EXERCISE_BY_ID, s.exerciseId)).map((s) => ({
    exerciseId: s.exerciseId, surface: s.surface ?? draft.rows[0].surface, side: s.side, assist: s.assist,
    assistNote: s.assistNote, value: '', queued: true,
  }))
  if (!rows.length) return draft
  return { ...draft, name: session.quickName ?? '', rows, selected: 0 }
}

export function nextPracticeSet(row: PracticeSet): PracticeSet {
  const { exerciseId, surface, side, assist, assistNote } = row
  return { exerciseId, surface, assist, assistNote, value: '',
    side: EXERCISE_BY_ID[exerciseId].perSide && side ? side === 'left' ? 'right' : 'left' : undefined }
}

/** A batch shares setup until a later set is customized. A reused session keeps its individual setups. */
export function updateQuickSet(draft: QuickSkillDraft, changes: Partial<PracticeSet>): QuickSet[] {
  const rows = [...draft.rows]
  const row = rows[draft.selected]
  const setup = ['side', 'surface', 'assist', 'assistNote', 'exerciseId'].some((key) => Object.hasOwn(changes, key))
  rows[draft.selected] = { ...row, ...changes, queued: true,
    ...(changes.value !== undefined ? { timed: false } : {}), ...(setup ? { followSetup: false } : {}) }
  if (!setup || row.at !== undefined) return rows
  for (let i = draft.selected + 1; i < rows.length; i++) {
    const next = rows[i]
    if (!next.followSetup || next.exerciseId !== rows[i - 1].exerciseId) break
    const { surface, side, assist, assistNote } = nextPracticeSet(rows[i - 1])
    rows[i] = { ...next, surface, side, assist, assistNote }
  }
  return rows
}

export function logQuickSet(draft: QuickSkillDraft, now: number): QuickSkillDraft {
  const row = draft.rows[draft.selected]
  if (row.at !== undefined || !validSet(row) || draft.timerAt !== undefined) return draft
  const rows = draft.rows.filter((_, i) => i !== draft.selected)
  const index = draft.rows.findIndex((r) => r.at === undefined)
  // Rapid taps and low-resolution device clocks must not alias two editable sets.
  const at = Math.max(now, (rows[index - 1]?.at ?? -1) + 1)
  rows.splice(index, 0, { ...row, at, pausedMs: draft.pausedMs })
  if (rows.length === index + 1) rows.push(nextPracticeSet(row))
  return { ...draft, rows, selected: index + 1 }
}

export function quickSkillSession(state: AppState, draft: QuickSkillDraft, now: number): Session | null {
  const logged = draft.rows.filter((row) => row.at !== undefined)
  const last = logged.at(-1)
  if (!last || draft.timerAt !== undefined || draft.epoch !== state.epoch ||
      draft.rows.some((row) => row.at === undefined ? !!row.value.trim() : !validSet(row))) return null
  const skills = sessionSkillSteps(state)
  const startedAt = Math.min(draft.openedAt, logged[0].at!)
  const endedAt = last.at!
  const pausedMs = Math.min(endedAt - startedAt, Math.max(0, last.pausedMs ?? 0))
  return {
    id: draft.id, startedAt, endedAt, savedAt: Math.max(endedAt, now), ...(pausedMs ? { pausedMs } : {}),
    workoutName: 'Quick Log', quickName: draft.name.trim() || DEFAULT_QUICK_NAME, workoutKind: 'auto', stepId: state.stepId,
    sets: logged.map((r) => {
      const set = practiceSetLog(r, r.at!)
      if (r.timed && set.kind === 'hold') set.timing = { method: 'stopwatch' }
      return set
    }),
    ...(Object.keys(skills).length ? { skills } : {}), ...(draft.place ? { placeId: draft.place } : {}),
  }
}

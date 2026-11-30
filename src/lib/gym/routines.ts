import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { isGymTimeBudget } from '../sessionRoom'
import { fitsGymFocus, FOCUS_LABEL, type GymFocus } from './focus'
import type { GymRoutine } from './types'

export function readRoutine(value: unknown): GymRoutine | undefined {
  if (!value || typeof value !== 'object') return
  const r = value as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim() || r.id.length > 80 || typeof r.name !== 'string' || !r.name.trim() ||
      typeof r.focus !== 'string' || !Object.hasOwn(FOCUS_LABEL, r.focus) || !Array.isArray(r.anchors) ||
      typeof r.updatedAt !== 'number' || !Number.isFinite(r.updatedAt) || r.updatedAt < 0) return
  const focus = r.focus as GymFocus
  const anchors = [...new Set(r.anchors.filter((id): id is string => typeof id === 'string' &&
    Object.hasOwn(GYM_EXERCISE_BY_ID, id) && fitsGymFocus(focus, GYM_EXERCISE_BY_ID[id])))]
  return { id: r.id, name: r.name.trim().slice(0, 80), focus, anchors, updatedAt: r.updatedAt,
    ...(isGymTimeBudget(r.defaultMinutes) ? { defaultMinutes: r.defaultMinutes } : {}) }
}

/** A deleted routine stays out of the library. Finished sessions keep their own snapshot. */
export function routineLibrary(routines: readonly GymRoutine[], removed: readonly string[]): GymRoutine[] {
  const deleted = new Set(removed)
  const out = new Map<string, GymRoutine>()
  for (const routine of routines) {
    const previous = out.get(routine.id)
    if (!deleted.has(routine.id) && (!previous || routine.updatedAt > previous.updatedAt ||
      (routine.updatedAt === previous.updatedAt && JSON.stringify(routine) > JSON.stringify(previous)))) out.set(routine.id, routine)
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

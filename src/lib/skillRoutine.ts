import type { Block, RoutineLift, SkillExercisePlan, SkillRoutine } from '../types'
import { EXERCISE_BY_ID } from '../data/exercises'
import { GYM_EXERCISE_BY_ID } from '../data/gym/exercises'
import { skillOfExercise } from '../data/skills'
import { hold, reps } from '../data/blocks'

export const MAX_ROUTINE_ITEMS = 30
/** Optional replay only. These sets are never judged as holds or rep-ladder evidence. */
export function pullReplayFrame(id: string): 'tall' | 'wide' | undefined {
  if (['pullup', 'negative-pullup', 'partial-pull-up', 'band-assisted-pull-up', 'foot-assisted-ring-pull-up'].includes(id)) return 'tall'
  if (['inverted-row', 'tuck-fl-row', 'adv-tuck-fl-row', 'straddle-fl-row', 'fl-row'].includes(id)) return 'wide'
}
export const DEFAULT_ROUTINE_NAME = 'My calisthenics session'
export const validRoutineId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(id) &&
  id !== 'delete' && id !== 'clear' && !Object.hasOwn(Object.prototype, id)
export const routineTitle = (name: string) => name.trim() || DEFAULT_ROUTINE_NAME

export interface PersonalLifts { name: string; lifts: RoutineLift[] }

function valid(n: number, min: number, max: number, editing: boolean) {
  return editing ? Number.isFinite(n) : Number.isInteger(n) && n >= min && n <= max
}

/** Never turn a malformed gym handoff into a different, generated workout. */
export function readPersonalLifts(value: unknown, editing = false): PersonalLifts | undefined {
  const r = value as PersonalLifts
  if (!r || typeof r.name !== 'string' || r.name.length > 60 || !Array.isArray(r.lifts) ||
    !r.lifts.length || r.lifts.length > MAX_ROUTINE_ITEMS) return
  const lifts: RoutineLift[] = []
  for (const item of r.lifts) {
    if (!item || typeof item.exerciseId !== 'string' || !Object.hasOwn(GYM_EXERCISE_BY_ID, item.exerciseId)) return
    const { exerciseId, sets, target, restSec, kg } = item
    const seconds = GYM_EXERCISE_BY_ID[exerciseId].count === 'seconds'
    if (!valid(sets, 1, 20, editing) || !valid(target, 1, seconds ? 600 : 100, editing) ||
        !valid(restSec, 0, 1200, editing) || (kg !== undefined && (!Number.isFinite(kg) || (!editing && (kg < 0 || kg > 2000))))) return
    lifts.push({ exerciseId, sets, target, restSec, ...(kg !== undefined ? { kg } : {}) })
  }
  return { name: r.name.trim() || 'My routine', lifts }
}

/** A saved routine has no authority to declare an attempt, readiness, film or completed result. */
export function readSkillRoutine(value: unknown, editing = false): SkillRoutine | undefined {
  const r = value as SkillRoutine
  if (!r || typeof r.name !== 'string' || r.name.length > 60 || typeof r.warmup !== 'boolean' ||
      !Array.isArray(r.items) || r.items.length > MAX_ROUTINE_ITEMS) return
  if (r.lifts !== undefined && !Array.isArray(r.lifts)) return
  const gym = r.lifts?.length ? readPersonalLifts(r, editing) : undefined
  if (r.lifts?.length && !gym) return
  if ((!editing && !r.items.length && !gym) || r.items.length + (gym?.lifts.length ?? 0) > MAX_ROUTINE_ITEMS) return
  const items: SkillExercisePlan[] = []
  for (const item of r.items) {
    if (!item || typeof item.exerciseId !== 'string' || !Object.hasOwn(EXERCISE_BY_ID, item.exerciseId)) return
    const { exerciseId, sets, target, restSec, firstSide } = item
    const ex = EXERCISE_BY_ID[exerciseId]
    // An unfinished number can be corrected on reopen. Saving and starting still require valid whole values.
    if (!valid(sets, 1, 20, editing) || !valid(target, 1, ex.type === 'hold' ? 600 : 100, editing) ||
        !valid(restSec, 0, 1200, editing) || (firstSide && firstSide !== 'left' && firstSide !== 'right')) return
    items.push({ exerciseId, sets, target, restSec, ...(ex.perSide && firstSide ? { firstSide } : {}) })
  }
  return { name: editing ? r.name : gym?.name ?? routineTitle(r.name), warmup: r.warmup, items,
    ...(gym ? { lifts: gym.lifts } : {}),
    ...(typeof r.placeId === 'string' && r.placeId && r.placeId.length <= 80 ? { placeId: r.placeId } : {}) }
}

export function readSkillRoutines(raw: unknown): Record<string, SkillRoutine> {
  const result: Record<string, SkillRoutine> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const [id, value] of Object.entries(raw)) {
    const routine = readSkillRoutine(value)
    if (validRoutineId(id) && routine) result[id] = routine
  }
  return result
}

export function routineBlock(item: SkillExercisePlan): Block {
  const { exerciseId, sets, target, restSec, firstSide } = item
  const ex = EXERCISE_BY_ID[exerciseId]
  const skill = skillOfExercise(exerciseId)
  const section = skill ? 'main' : ex.category === 'core' ? 'core' :
    ex.category === 'mobility' ? 'cooldown' : ex.category === 'wrist' || ex.category === 'general' ? 'warmup' :
    ex.type === 'hold' ? 'main' : 'strength'
  return { exerciseId, sets, section, userPlanned: true, target: ex.type === 'hold' ? hold(target) : reps(target), restSec,
    ...(skill ? { skill } : {}), ...(firstSide && ex.perSide ? { firstSide } : {}) }
}

import type { Block, SkillExercisePlan, SkillRoutine } from '../types'
import { EXERCISE_BY_ID } from '../data/exercises'
import { skillOfExercise } from '../data/skills'
import { hold, reps } from '../data/blocks'

export const MAX_ROUTINE_ITEMS = 30
export const DEFAULT_ROUTINE_NAME = 'My calisthenics session'
export const validRoutineId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9-]{1,100}$/.test(id) &&
  id !== 'delete' && id !== 'clear' && !Object.hasOwn(Object.prototype, id)
export const routineTitle = (name: string) => name.trim() || DEFAULT_ROUTINE_NAME

/** A saved routine has no authority to declare an attempt, readiness, film or completed result. */
export function readSkillRoutine(value: unknown, editing = false): SkillRoutine | undefined {
  const r = value as SkillRoutine
  if (!r || typeof r.name !== 'string' || r.name.length > 60 || typeof r.warmup !== 'boolean' ||
      !Array.isArray(r.items) || (!editing && !r.items.length) || r.items.length > MAX_ROUTINE_ITEMS) return
  const items: SkillExercisePlan[] = []
  for (const item of r.items) {
    if (!item || typeof item.exerciseId !== 'string' || !Object.hasOwn(EXERCISE_BY_ID, item.exerciseId)) return
    const { exerciseId, sets, target, restSec, firstSide } = item
    const ex = EXERCISE_BY_ID[exerciseId]
    // An unfinished number can be corrected on reopen. Saving and starting still require valid whole values.
    const valid = (n: number, min: number, max: number) => editing ? Number.isFinite(n) : Number.isInteger(n) && n >= min && n <= max
    if (!valid(sets, 1, 20) || !valid(target, 1, ex.type === 'hold' ? 600 : 100) ||
        !valid(restSec, 0, 1200) || (firstSide && firstSide !== 'left' && firstSide !== 'right')) return
    items.push({ exerciseId, sets, target, restSec, ...(ex.perSide && firstSide ? { firstSide } : {}) })
  }
  return { name: editing ? r.name : routineTitle(r.name), warmup: r.warmup, items }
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

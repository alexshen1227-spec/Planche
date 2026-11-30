import type { GymExercise } from '../../data/gym/exercises'
import { goalEmphasisFor, restFor, setsForFactor, type Emphasis } from './builder'
import { strictPracticeDose, type BodyweightCapacity } from './bodyweight'
import { catchUpMuscles, type OverdueMuscle } from './catchUp'
import { dayOfItem, prefillReps, previousSets, type DraftItem } from './draft'
import { comparablePerformance, repPlanFor, suggestLoad } from './progression'
import type { GoalWeights, GymLocation, GymSession } from './types'
import { entryLoad, unitFor } from './units'

/** A new exercise block, prefilled from history at this location. */
export function draftItemFor(
  exercise: GymExercise,
  location: GymLocation,
  sessions: GymSession[],
  youth: boolean,
  sets: number | undefined = undefined,
  now = Date.now(),
  day: { emphasis?: Emphasis; rpeShift?: number; factor?: number; goals?: GoalWeights; catchUp?: OverdueMuscle; effortCeiling?: number; capacity?: BodyweightCapacity } = {},
): DraftItem {
  const base = repPlanFor(exercise, day.emphasis ?? goalEmphasisFor(day.goals, exercise), youth)
  const shift = day.rpeShift ?? ((day.factor ?? 1) < 1 ? -1 : 0)
  const targetRpe = Math.max(6, base.targetRpe + shift)
  const plannedSets = sets ?? setsForFactor(day.factor ?? 1, false, exercise.dose?.sets)
  const practice = strictPracticeDose(exercise.id, day.capacity, plannedSets, base.range)
  const plan = { ...base, targetRpe: Math.min(targetRpe, day.effortCeiling ?? 10, day.catchUp || practice ? 7 : 10),
    ...(practice ? { range: [practice.reps, practice.reps] as [number, number] } : {}) }
  const suggestion = practice ? { kind: 'bodyweight' as const, reps: plan.range, targetRpe: plan.targetRpe,
    targetReps: practice.reps, why: 'Your recent strict reps or assistance settings guide this practice set.' }
    : suggestLoad({ exerciseId: exercise.id, location, sessions, plan, youth, now })
  const unit = unitFor(exercise, location)
  const last = comparablePerformance(sessions, exercise.id, location.id, now)
  const load = 'kg' in suggestion && suggestion.kg !== undefined ? entryLoad(suggestion.kg, unit) : undefined
  return {
    exerciseId: exercise.id,
    ...(day.catchUp ? { catchUp: day.catchUp } : {}),
    plan,
    suggestion,
    restSec: restFor(exercise, plan),
    unit,
    ...(() => {
      const previous = previousSets(sessions, exercise.id, location.id, unit, now)
      return previous ? { previous } : {}
    })(),
    sets: Array.from({ length: practice?.sets ?? plannedSets }, (_, i) => ({
      ...(load !== undefined ? { load } : {}),
      reps: prefillReps(plan, suggestion, last?.sets[i]?.reps),
      done: false,
    })),
  }
}

/** Substitute only the outstanding dose, with the new movement's own load history. */
export function replacementItem(old: DraftItem, exercise: GymExercise, location: GymLocation, sessions: GymSession[], youth: boolean, sets: number, now: number, goals?: GoalWeights, capacity?: BodyweightCapacity, reason?: DraftItem['swapReason']): DraftItem {
  const carried = dayOfItem(old, youth)
  const swapReason = reason && old.swappedFrom ? old.swapReason : reason
  return {
    ...draftItemFor(exercise, location, sessions, youth, sets, now, {
      emphasis: carried.emphasis ?? goalEmphasisFor(goals, exercise),
      rpeShift: carried.rpeShift, effortCeiling: old.plan.targetRpe, capacity,
      ...(old.catchUp && catchUpMuscles(exercise).includes(old.catchUp.muscle) ? { catchUp: old.catchUp } : {}),
    }),
    swappedFrom: old.swappedFrom ?? old.exerciseId,
    ...(swapReason ? { swapReason } : {}),
  }
}

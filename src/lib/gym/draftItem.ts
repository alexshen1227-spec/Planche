import type { GymExercise } from '../../data/gym/exercises'
import { goalEmphasisFor, restFor, setsForFactor, type Emphasis } from './builder'
import { strictPracticeDose, type BodyweightCapacity } from './bodyweight'
import { catchUpMuscles, type OverdueMuscle } from './catchUp'
import { dayOfItem, prefillReps, previousSets, type DraftItem } from './draft'
import { comparablePerformance, repPlanFor, suggestLoad } from './progression'
import type { GoalWeights, GymLocation, GymSession, Rating } from './types'
import { entryLoad, unitFor } from './units'

/** A new exercise block, prefilled from history at this location. */
export function draftItemFor(
  exercise: GymExercise,
  location: GymLocation,
  sessions: GymSession[],
  youth: boolean,
  sets: number | undefined = undefined,
  now = Date.now(),
  day: {
    emphasis?: Emphasis; rpeShift?: number; factor?: number; goals?: GoalWeights; catchUp?: OverdueMuscle; effortCeiling?: number; capacity?: BodyweightCapacity
    /** The athlete's ratings: an alternative they avoid is never offered. */
    ratings?: Record<string, Rating>
    /** Taken up in place of this lift because it outgrew the heaviest weight here: its numbers set the first start. */
    inPlaceOf?: string
    /** Read the lift alone, without offering a switch (the athlete just went back to it). */
    noSwitch?: boolean
  } = {},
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
    : suggestLoad({ exerciseId: exercise.id, location, sessions, plan, youth, now, ratings: day.ratings, inPlaceOf: day.inPlaceOf, noSwitch: day.noSwitch })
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
export function replacementItem(old: DraftItem, exercise: GymExercise, location: GymLocation, sessions: GymSession[], youth: boolean, sets: number, now: number, goals?: GoalWeights, capacity?: BodyweightCapacity, reason?: DraftItem['swapReason'], ratings?: Record<string, Rating>): DraftItem {
  const carried = dayOfItem(old, youth)
  // Going back to the lift an outgrown switch replaced: the original again, recorded as kept over the alternative
  // (`swappedFrom` the alternative, no reason), which the progression engine reads as the athlete's choice.
  const back = old.swapReason === 'outgrown' && old.swappedFrom === exercise.id
  const outgrown = reason === 'outgrown'
  const swapReason = back ? undefined : outgrown ? reason : reason && old.swappedFrom ? old.swapReason : reason
  // An outgrown switch links to the lift it continues, which is the one on screen (never an earlier swap's original).
  const from = back || outgrown ? old.exerciseId : old.swappedFrom ?? old.exerciseId
  return {
    ...draftItemFor(exercise, location, sessions, youth, sets, now, {
      emphasis: carried.emphasis ?? goalEmphasisFor(goals, exercise),
      rpeShift: carried.rpeShift, effortCeiling: old.plan.targetRpe, capacity, ratings,
      ...(outgrown ? { inPlaceOf: old.exerciseId } : {}), ...(back ? { noSwitch: true } : {}),
      ...(old.catchUp && catchUpMuscles(exercise).includes(old.catchUp.muscle) ? { catchUp: old.catchUp } : {}),
    }),
    swappedFrom: from,
    ...(swapReason ? { swapReason } : {}),
  }
}

import { GYM_EXERCISE_BY_ID, jointsToRest, type GymExercise } from '../../data/gym/exercises'
import { locationEquipmentLabel, type Joint, type Muscle } from '../../data/gym/catalog'
import type { RoutineLift, SkillRoutine } from '../../types'
import type { GymPreset } from '../plan/screens'
import { readPersonalLifts, type PersonalLifts } from '../skillRoutine'
import { canDoHere } from './availability'
import { draftItemFromPlan, type DraftItem } from './draft'
import { restFor, type GymPlan, type PlannedExercise } from './builder'
import { trainedFocus } from './focus'
import { countUnit, plyoGate, repPlanFor, YOUTH_REP_FLOOR } from './progression'
import type { GymLocation, GymState } from './types'
import { canEnterLoad, maxKgFor, minKgFor, recordsZeroLoad } from './units'
import { gymWarmUpMinutes } from './warmUp'

export function newLift(exerciseId: string, youth: boolean): RoutineLift {
  const ex = GYM_EXERCISE_BY_ID[exerciseId]
  const plan = repPlanFor(ex, 'muscle', youth)
  return { exerciseId, sets: ex.dose?.sets ?? 3, target: plan.range[0], restSec: restFor(ex, plan) }
}

export function missingEquipment(ex: GymExercise, location?: GymLocation) {
  const available = new Set(['floor', ...(location?.equipment ?? [])])
  return ex.needs.filter((group) => !group.some((id) => available.has(id)))
    .map((group) => group.map(locationEquipmentLabel).join(' or ')).join(', ')
}

export function minLiftTarget(ex: GymExercise, youth: boolean, addedKg?: number) {
  return youth && countUnit(ex) === 'reps' && (ex.load !== 'bodyweight' || !!addedKg)
    ? YOUTH_REP_FLOOR : 1
}

export function loadIssue(item: RoutineLift, location?: GymLocation) {
  if (item.kg === undefined) return
  const ex = GYM_EXERCISE_BY_ID[item.exerciseId]
  if (!canEnterLoad(ex, location)) return 'Remove the weight for this equipment.'
  if (item.kg < 0 || (item.kg === 0 && !recordsZeroLoad(ex)) || item.kg > 2000) return 'Enter a valid weight or leave it blank.'
  if (item.kg > (maxKgFor(ex, location) ?? Infinity) + 0.0001 || item.kg < (minKgFor(ex, location) ?? 0) - 0.0001)
    return 'That weight is outside the range saved for this place.'
}

export function liftMinutes(lifts: RoutineLift[], warmUpMin: number) {
  return warmUpMin + Math.ceil(lifts.reduce((sec, it, i) => {
    const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
    const work = countUnit(ex) === 'seconds' ? it.target * (ex.unilateral ? 2 : 1)
      : ex.dose?.workSec ?? Math.max(40, it.target * (ex.unilateral ? 6 : 3))
    return sec + it.sets * work + (it.sets - Number(i === lifts.length - 1)) * it.restSec
  }, 0) / 60)
}

/** Bind the exact exercises to this run. Library edits never rewrite an open session. */
export function personalPreset(routine: SkillRoutine, placeId: string): GymPreset | undefined {
  const personal = readPersonalLifts(routine)
  if (!personal) return
  const focus = trainedFocus(personal.lifts) ?? 'full'
  const warmUpMin = routine.items.length ? 2 : gymWarmUpMinutes(focus)
  return { personal, placeId, focus, warmUpMin, minutes: Math.min(240, liftMinutes(personal.lifts, warmUpMin)),
    volumeFactor: 1, avoidJoints: [], musclesOff: [] }
}

/** The player shows a single visit's working sets. Match repeated exercises by their
 * offset in that visit, withholding a copy button if the count no longer lines up. */
export function personalDraftItems(plan: GymPlan, location: GymLocation, gym: GymState): DraftItem[] {
  const offsets = new Map<string, number>()
  return plan.items.map((it, index) => {
    const row = draftItemFromPlan(it, location, gym.sessions)
    row.routineBlock = index
    // The load is the athlete’s entry. Keep it on the sets, outside the coach's
    // trusted suggestions, so the player still flags likely decimal mistakes.
    if (it.suggestion.kg !== undefined) row.suggestion = { ...it.suggestion, kg: undefined }
    const offset = offsets.get(it.exerciseId) ?? 0
    offsets.set(it.exerciseId, offset + it.sets)
    const same = plan.items.filter((entry) => entry.exerciseId === it.exerciseId)
    if (row.previous && same.length > 1) {
      row.previous = row.previous.length === same.reduce((n, item) => n + item.sets, 0)
        ? row.previous.slice(offset, offset + it.sets) : undefined
    }
    for (const set of row.sets) {
      set.repsEdited = true
      if (set.load !== undefined) set.loadEdited = true
    }
    return row
  })
}

/** Use normal gym restrictions and history, without filling spare time with unrequested movements. */
export function personalGymPlan(raw: PersonalLifts, gym: GymState, location: GymLocation, youth: boolean,
  avoidJoints: Joint[], musclesOff: Muscle[], light: boolean, warmUpMin: number | undefined, now: number, volumeFactor = 1): GymPlan {
  // A lighter day can reduce the workload. A high-readiness day never adds to an exact routine.
  const factor = Math.min(light ? 0.6 : 1, volumeFactor)
  const personal = readPersonalLifts(raw)
  const focus = personal ? trainedFocus(personal.lifts) ?? 'full' : 'full'
  const notes: string[] = []
  const items: PlannedExercise[] = []
  const lifts: RoutineLift[] = []
  if (!personal) notes.push('Open Routines and check the saved exercises.')
  for (const it of personal?.lifts ?? []) {
    const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
    const joint = jointsToRest(ex.id).find((j) => avoidJoints.includes(j))
    const gate = plyoGate(ex, gym.sessions, youth, now)
    const reason = !canDoHere(ex.id, location) ? 'needs ' + missingEquipment(ex, location)
      : joint ? 'keeps load off your ' + joint.replace('-', ' ')
      : ex.primary.some((m) => musclesOff.includes(m)) ? 'a target muscle is resting today'
      : !gate.allowed ? gate.reason ?? 'progression unavailable'
      : it.target < minLiftTarget(ex, youth, it.kg) ? 'check the rep target in careful mode'
      : loadIssue(it, location)
    if (reason) {
      notes.push(ex.name + ' left out — ' + reason)
      continue
    }
    const base = repPlanFor(ex, 'muscle', youth)
    const plan = { ...base, range: [it.target, it.target] as [number, number], targetRpe: factor < 1 ? Math.min(7, base.targetRpe) : base.targetRpe }
    const sets = Math.max(1, Math.round(it.sets * factor))
    const kg = light && !ex.assisted ? undefined : it.kg
    items.push({ exerciseId: it.exerciseId, plan, sets, restSec: it.restSec,
      suggestion: { kind: 'repeat', reps: plan.range, targetRpe: plan.targetRpe, ...(kg !== undefined ? { kg } : {}),
        why: factor < 1 ? 'Lighter today · ' + sets + ' of ' + it.sets + ' sets' : 'From your routine · ' + it.restSec + 's rest' } })
    lifts.push({ ...it, sets })
  }
  return { name: personal?.name ?? 'My routine', focus, items, notes, dropped: [], fits: items.length > 0,
    estimatedMin: liftMinutes(lifts, gymWarmUpMinutes(focus, warmUpMin)) }
}

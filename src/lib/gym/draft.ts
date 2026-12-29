import type { GymPlan, PlannedExercise } from './builder'
import { GYM_EXERCISE_BY_ID, jointsToRest, type LocationEquipment } from '../../data/gym/exercises'
import type { Joint, Muscle } from '../../data/gym/catalog'
import { comparablePerformance, countUnit, repPlanFor, type LoadSuggestion, type RepPlan } from './progression'
import type { GoalWeights, GymLocation, GymRemainder, GymSession, GymSetEntry, GymState, OriginalSetTarget, RemainingLift } from './types'
import { canDoHere, needsUnavailableGear, visitLocation } from './availability'
import { preparesFor } from './bodyweightSteps'
import type { OverdueMuscle } from './catchUp'
import { readRoutine } from './routines'
import type { GymRoutine } from './types'
import { partnerIndex, useStraightSets } from './pairedSets'
import { savedWorkout } from '../plan/savedWorkout'
import { comparableLoadKg, entryLoad, recordsZeroLoad, toKg, unitFor, usesBandResistance } from './units'
import type { Unit } from '../../data/gym/catalog'
import type { AttemptSymptom, Profile, Session } from '../../types'

/** A gym session in progress, mirrored to storage on every change so a dying tab loses nothing. */
export interface DraftSet extends GymSetEntry {
  rpe?: number
  originalTarget?: OriginalSetTarget
  done: boolean
  at?: number
}

export interface DraftItem {
  exerciseId: string
  routineBlock?: number
  catchUp?: OverdueMuscle
  pairedWith?: string
  /** Previously logged sets retained when today's joint check or equipment excludes the movement. */
  held?: boolean
  heldAfterReplan?: true
  plan: RepPlan
  suggestion?: LoadSuggestion
  restSec: number
  unit: Unit
  sets: DraftSet[]
  swappedFrom?: string
  swapReason?: 'equipment' | 'outgrown'
  /** A drop-set finisher: the easier version of the movement just before it (that movement's id). */
  finisherOf?: string
  /**
   * Last session's working sets of this movement at this place, in the display
   * unit — shown beside each set ("Previous", as Strong and Hevy do) and one
   * tap away from being copied in. Absent the first time.
   */
  previous?: { load?: number; reps: number; rpe?: number }[]
}

/** Last time's sets, ready to show: loads in the display unit. */
export function previousSets(
  sessions: GymSession[],
  exerciseId: string,
  locationId: string,
  unit: Unit,
  now = Infinity,
): DraftItem['previous'] {
  const ex = GYM_EXERCISE_BY_ID[exerciseId]
  const last = comparablePerformance(sessions, exerciseId, locationId, now, (s) => countUnit(ex, s) === countUnit(ex))
  if (!last) return undefined
  return last.sets.map((s) => {
    const kg = comparableLoadKg(ex, s)
    return { ...(kg !== undefined ? { load: entryLoad(kg, unit) } : {}), reps: s.reps, ...(s.rpe !== undefined ? { rpe: s.rpe } : {}) }
  })
}

export interface GymDraft {
  id: string
  openerSessionId?: string
  routine?: GymRoutine
  /** Version of the builder that selected the pending exercises (`GYM_PLAN_REVISION`). */
  planRevision?: number
  /** The minutes and warm-up the plan was built for, so a newer builder can rebuild it to the same budget. */
  planMinutes?: number
  warmUpMin?: number
  /** Hands-on preparation is tracked separately from completed working sets. */
  warmUpProgress?: { stage: 'rehearse' | 'complete'; at: number }
  edited?: true
  epoch?: string
  startedAt: number
  locationId: string
  name: string
  items: DraftItem[]
  /** End time of the saved partial session being continued. */
  resumeFrom?: number
  resumedAt?: number
  /** Restrictions of the original plan, before a continuation's pain check. */
  originalAvoidJoints?: Joint[]
  /** Equipment the athlete ruled out for this visit, including a same-day continuation. */
  unavailableEquipment?: LocationEquipment[]
  /** Previously prescribed lifts that the current joint check keeps out. */
  deferred?: RemainingLift[]
  /** Absolute end time so the timer keeps time while the phone sleeps. */
  rest?: GymRemainder['rest']
  effortFor?: { item: number; set: number }
  notes?: string
  stopReport?: AttemptSymptom & { at: number }
  /** What today's plan kept out — swaps and additions honour it too. */
  avoidJoints?: Joint[]
  musclesOff?: Muscle[]
  /**
   * The day's volume factor and the athlete's goals, so a movement added or swapped in mid-session is
   * dosed like the rest of the day. Both absent on an older draft: it then reads as a usual day on
   * the athlete's saved goals.
   */
  volumeFactor?: number
  goals?: GoalWeights
}

/**
 * What the day gave a movement, read back from its block so a swap can keep it: the kind of rep
 * range (strength, muscle, endurance, power) it was programmed with and how far its target effort
 * sits from that kind's usual (a lighter day stops a rep sooner). The kind is undefined when the
 * range matches none of them.
 */
export function dayOfItem(old: DraftItem, youth: boolean): { emphasis?: 'strength' | 'muscle' | 'endurance' | 'power'; rpeShift: number } {
  const ex = GYM_EXERCISE_BY_ID[old.exerciseId]
  const kind = ex
    ? (['muscle', 'strength', 'endurance', 'power'] as const).find((e) => {
        const r = repPlanFor(ex, e, youth).range
        return r[0] === old.plan.range[0] && r[1] === old.plan.range[1]
      })
    : undefined
  const base = ex ? repPlanFor(ex, kind ?? 'muscle', youth) : old.plan
  return { ...(kind ? { emphasis: kind } : {}), rpeShift: old.plan.targetRpe - base.targetRpe }
}

/** Reps to pre-fill: the bottom of the range, or one more than last time when repeating a load. */
export function prefillReps(plan: RepPlan, suggestion: LoadSuggestion | undefined, lastReps?: number): number {
  const [lo, hi] = plan.range
  // A lift held back shows the bar it has to clear, and the screen starts there.
  if (suggestion?.repsToMoveUp !== undefined) return suggestion.repsToMoveUp
  if (suggestion?.targetReps !== undefined) return suggestion.targetReps
  if (suggestion?.kind === 'repeat' && lastReps !== undefined) return Math.min(hi, Math.max(lo, lastReps + 1))
  return lo
}

/** How a drop-set finisher is shown wherever the plan or the workout lists it. */
export const FINISHER_LABEL = 'Finisher (easier variant)'

/** A planned exercise as the player's rows: today's suggested load and reps, with last time's sets beside them. */
export function draftItemFromPlan(it: PlannedExercise, location: GymLocation, sessions: GymSession[]): DraftItem {
  const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
  const unit = unitFor(ex, location)
  const load = it.suggestion.kg !== undefined ? entryLoad(it.suggestion.kg, unit) : undefined
  const previous = previousSets(sessions, it.exerciseId, location.id, unit)
  const last = comparablePerformance(sessions, it.exerciseId, location.id)
  return {
    exerciseId: it.exerciseId,
    ...(it.catchUp ? { catchUp: it.catchUp } : {}),
    plan: it.plan,
    suggestion: it.suggestion,
    restSec: it.restSec,
    ...(it.pairedWith ? { pairedWith: it.pairedWith } : {}),
    ...(it.finisher ? { finisherOf: it.finisher.of } : {}),
    // Planned in place of a lift that outgrew the weights here: the link keeps that lift's history with this one.
    ...(it.inPlaceOf ? { swappedFrom: it.inPlaceOf, swapReason: 'outgrown' as const } : {}),
    unit,
    ...(previous ? { previous } : {}),
    sets: Array.from({ length: it.sets }, (_, i) => ({
      ...(load !== undefined ? { load } : {}),
      reps: prefillReps(it.plan, it.suggestion, last?.sets[i]?.reps),
      done: false,
    })),
  }
}

/** Reps for a set added to a block: the last set's, else the bar a held-back lift must clear, else the top of the range. */
export function addedSetReps(lastReps: number | undefined, plan: RepPlan, suggestion: LoadSuggestion | undefined): number {
  return lastReps ?? suggestion?.repsToMoveUp ?? suggestion?.targetReps ?? plan.range[1]
}

export const GYM_DRAFT_KEY = 'planchelab.gymDraft'
/** A workout started empty: the athlete chooses each exercise during it and logs it like any other. */
export const QUICK_LOG_NAME = 'Quick log'
/** Held by the tab whose player has the open workout (`WorkoutWriter`). */
export const GYM_WRITER_KEY = 'planchelab.gymWriter'

/** Older players left their original suggestions in the rows after a completed set. */
function restoreLegacyPrefills(item: DraftItem): DraftItem {
  if (!Array.isArray(item.sets) || !Array.isArray(item.plan?.range) || !item.sets.some((s) => s.done && !s.warmup)) return item
  const suggested = item.suggestion?.kg !== undefined ? entryLoad(item.suggestion.kg, item.unit) : undefined
  let last: DraftSet | undefined
  return { ...item, sets: item.sets.map((set, i) => {
    if (set.warmup) return set
    if (set.done) {
      if (!last || (set.at ?? 0) >= (last.at ?? 0)) last = set
      return set
    }
    if (!last) return set
    const reps = prefillReps(item.plan, item.suggestion, item.previous?.[i]?.reps)
    const restored = { ...set }
    if (!set.repsEdited) {
      if (set.reps === reps) restored.reps = last.reps
      else if (set.reps !== last.reps) restored.repsEdited = true
    }
    if (!set.loadEdited) {
      if (set.load === undefined || set.load === suggested) restored.load = last.load
      else if (set.load !== last.load) restored.loadEdited = true
    }
    return restored
  }) }
}

export function saveDraft(draft: GymDraft | null): void {
  try {
    if (draft) localStorage.setItem(GYM_DRAFT_KEY, JSON.stringify(draft))
    else localStorage.removeItem(GYM_DRAFT_KEY)
  } catch {
    // Storage full or blocked: the session still runs, it just cannot be resumed.
  }
}

export function loadDraft(epoch?: string): GymDraft | null {
  try {
    const raw = localStorage.getItem(GYM_DRAFT_KEY)
    if (!raw) return null
    const d = JSON.parse(raw) as GymDraft
    if (!d || typeof d.id !== 'string' || !Array.isArray(d.items)) return null
    if (d.epoch && epoch && d.epoch !== epoch) return null
    const items = d.items.filter((it) => it && typeof it.exerciseId === 'string' && it.exerciseId in GYM_EXERCISE_BY_ID).map(clearBandLoadTargets)
    const legacy = d.planRevision === undefined && !d.edited && !d.resumeFrom && !d.stopReport && (d.volumeFactor ?? 1) > 0.6
    const { routine, ...base } = d
    const savedRoutine = readRoutine(routine)
    return { ...base, ...(savedRoutine ? { routine: savedRoutine } : {}), items: legacy ? items.map(restoreLegacyPrefills) : items }
  } catch {
    return null
  }
}

/** Old weight entries stay on finished sets. A future band set carries only its rep target. */
function clearBandLoadTargets(item: DraftItem): DraftItem {
  if (!usesBandResistance(GYM_EXERCISE_BY_ID[item.exerciseId])) return item
  return {
    ...item,
    sets: item.sets.map((set) => set.done || set.load === undefined ? set : { ...set, load: undefined, loadEdited: undefined }),
    ...(item.previous ? { previous: item.previous.map(({ reps, rpe }) => ({ reps, rpe })) } : {}),
    ...(item.suggestion?.kg !== undefined ? { suggestion: {
      reps: item.plan.range, targetRpe: item.plan.targetRpe, kind: 'bodyweight',
      why: 'Repeat with the same band and starting stretch. Log the reps you can control.',
    } } : {}),
  }
}

export function remainingLift(item: DraftItem, sets: DraftSet[]): RemainingLift {
  const trial = item.suggestion?.floorPushupTrial ?? item.suggestion?.pullupTrial
  const s = item.suggestion
  const count = s?.repsToMoveUp ?? s?.targetReps
  return {
    exerciseId: item.exerciseId, repRange: item.plan.range, targetRpe: item.plan.targetRpe,
    ...(item.routineBlock !== undefined ? { routineBlock: item.routineBlock } : {}),
    ...(item.finisherOf ? { finisherOf: item.finisherOf } : {}),
    ...(item.catchUp ? { catchUp: item.catchUp } : {}),
    ...(item.plan.measure ? { measure: item.plan.measure } : {}),
    restSec: item.restSec, unit: item.unit, swappedFrom: item.swappedFrom,
    ...(item.swapReason ? { swapReason: item.swapReason } : {}),
    ...(item.pairedWith ? { pairedWith: item.pairedWith } : {}),
    sets: sets.map(({ reps, load, warmup, repsEdited, loadEdited }) => ({ reps, load, warmup, repsEdited, loadEdited })),
    ...(trial ? { trialReps: trial } : {}), ...(s?.variationTrial ? { variationTrial: s.variationTrial } : {}),
    ...(s?.easierId ? { easierId: s.easierId } : {}),
    ...(s && (s.kind === 'at-minimum-weight' || s.kind === 'at-top-weight') ? { rackTarget: {
      kind: s.kind, reps: s.targetReps, why: s.why, chooseAlternative: s.chooseAlternative,
      ...(s.technique ? { technique: s.technique } : {}), ...(s.alternative ? { alternative: s.alternative } : {}),
    } } : s && count !== undefined ? { countTarget: { count, ...(s.repsToMoveUp !== undefined ? { toMoveUp: true } : {}), why: s.why } } : {}),
  }
}

/** Recheck the unperformed part of an open workout without changing a single logged set. */
export function adaptOpenDraft(draft: GymDraft, joints: Joint[], light: boolean, location?: GymLocation): GymDraft {
  if (draft.stopReport) return draft
  const avoidJoints = [...new Set([...(draft.avoidJoints ?? []), ...joints])]
  const factor = draft.volumeFactor ?? 1
  const reduce = light && factor > 0.6
  const here = location && visitLocation(location, draft.unavailableEquipment)
  const missingKit = (id: string) => here && !canDoHere(id, here)
  if (!avoidJoints.length && !reduce && !draft.items.some((it) => missingKit(it.exerciseId))) return draft
  if (draft.items.some((it) => it.pairedWith)) {
    draft = structuredClone(draft)
    draft.items.forEach((_, index) => useStraightSets(draft, index, Date.now()))
  }
  const deferred = [...(draft.deferred ?? [])]
  const items = draft.items.flatMap((item): DraftItem[] => {
    const ex = GYM_EXERCISE_BY_ID[item.exerciseId]
    if (jointsToRest(item.exerciseId).some((j) => avoidJoints.includes(j)) || missingKit(item.exerciseId)) {
      const left = item.sets.filter((s) => !s.done)
      if (left.length) deferred.push(remainingLift(item, left))
      const done = item.sets.filter((s) => s.done)
      return done.length ? [{ ...item, sets: done, held: true }] : []
    }
    if (!reduce || !item.sets.some((s) => !s.done)) return [item]
    const working = item.sets.filter((s) => !s.warmup)
    let left = Math.max(1, Math.round(working.length * 0.6 / factor)) - working.filter((s) => s.done).length
    const targetRpe = Math.min(item.plan.targetRpe, 7)
    const count = item.suggestion?.repsToMoveUp === undefined ? item.suggestion?.targetReps : undefined
    const targetsChanged = targetRpe !== item.plan.targetRpe || count !== undefined
    const sets = item.sets.flatMap((s) => {
      if (s.done && !s.warmup && targetsChanged && !s.originalTarget) return [{ ...s, originalTarget: { rpe: item.plan.targetRpe, count } }]
      if (s.done || s.warmup) return [s]
      if (left-- <= 0) return []
      // Choose a comfortable load at the easier target. An assistance setting has the opposite meaning.
      const reps = item.plan.range[0]
      return [{ ...s, reps, repsEdited: reps === s.reps ? s.repsEdited : undefined,
        ...(ex?.assisted ? {} : { load: undefined, loadEdited: undefined }) }]
    })
    return [{ ...item, plan: { ...item.plan, targetRpe }, suggestion: undefined, sets }]
  })
  return { ...draft, items, deferred, avoidJoints, originalAvoidJoints: draft.originalAvoidJoints ?? draft.avoidJoints ?? [],
    volumeFactor: reduce ? 0.6 : draft.volumeFactor, effortFor: reduce || deferred.length !== (draft.deferred?.length ?? 0) ? undefined : draft.effortFor }
}

/** Finished sets only, loads back to kg. Planned sets never done make the session partial. */
export function sessionFromDraft(draft: GymDraft, endedAt: number): GymSession {
  const remainingItems: RemainingLift[] = [...(draft.deferred ?? [])]
  const exercises = draft.items
    .map((item) => {
      const done = item.sets.filter((s) => s.done)
      const left = item.sets.filter((s) => !s.done)
      const prescribed = item.sets.filter((s) => !s.warmup).length
      if (left.length) remainingItems.push(remainingLift(item, left))
      return {
        exerciseId: item.exerciseId,
        ...(item.routineBlock !== undefined ? { routineBlock: item.routineBlock } : {}),
        ...(prescribed > 0 ? { plannedWorkingSets: prescribed } : {}),
        sets: done.map((s) => ({
          reps: Math.max(0, Math.round(s.reps)),
          ...(item.plan.measure ? { measure: item.plan.measure } : {}),
          at: s.at ?? endedAt,
          ...(s.load !== undefined && (s.load > 0 || recordsZeroLoad(GYM_EXERCISE_BY_ID[item.exerciseId])) ? { kg: toKg(s.load, item.unit), unit: item.unit } : {}),
          ...(s.rpe !== undefined ? { rpe: s.rpe } : {}),
          ...(s.originalTarget ? { originalTarget: s.originalTarget } : {}),
          ...(s.warmup ? { warmup: true } : {}),
        })),
        repRange: item.plan.range,
        targetRpe: item.plan.targetRpe,
        ...(item.suggestion?.targetReps !== undefined && item.suggestion.repsToMoveUp === undefined ? { targetCount: item.suggestion.targetReps } : {}),
        ...(item.swappedFrom ? { swappedFrom: item.swappedFrom } : {}),
        ...(item.swapReason ? { swapReason: item.swapReason } : {}),
        ...(item.suggestion?.technique ? { technique: item.suggestion.technique } : {}),
      }
    })
    .filter((e) => e.sets.length > 0)
  return {
    id: draft.id,
    ...(draft.openerSessionId ? { openerSessionId: draft.openerSessionId } : {}),
    ...(draft.resumeFrom !== undefined && draft.resumedAt !== undefined && draft.resumedAt > draft.resumeFrom
      ? { pausedMs: draft.resumedAt - draft.resumeFrom } : {}),
    locationId: draft.locationId,
    startedAt: draft.startedAt,
    endedAt: Math.max(draft.stopReport?.at ?? endedAt, draft.startedAt, (draft.resumeFrom ?? 0) + 1),
    name: draft.name,
    ...(draft.routine ? { routine: draft.routine } : {}),
    ...(draft.notes?.trim() ? { notes: draft.notes.trim().slice(0, 2000) } : {}),
    exercises,
    completion: remainingItems.length ? 'partial' : 'full',
    ...(remainingItems.length && !draft.stopReport ? { remaining: { items: remainingItems, avoidJoints: draft.originalAvoidJoints ?? draft.avoidJoints, musclesOff: draft.musclesOff, volumeFactor: draft.volumeFactor, goals: draft.goals,
      ...(draft.rest && draft.rest.until > endedAt ? { rest: { ...draft.rest } } : {}),
      ...(draft.unavailableEquipment?.length ? { unavailableEquipment: draft.unavailableEquipment } : {}) } } : {}),
  }
}

export function remainingSetCount(plan?: GymRemainder): number {
  return plan?.items.reduce((n, it) => n + it.sets.length, 0) ?? 0
}

export function latestPartialToday(sessions: GymSession[] = [], now = Date.now(), skills: Session[] = []): GymSession | undefined {
  const saved = savedWorkout(sessions, skills, now)
  return saved?.kind === 'gym' ? saved.session : undefined
}

/** Keep the original prescription, unit and location, and leave saved sets in history. */
export function resumePartial(session: GymSession, avoid: Joint[] = [], location?: GymLocation, now = Date.now()): GymDraft | null {
  const plan = session.remaining
  if (session.completion !== 'partial' || !plan?.items.length) return null
  const avoidJoints = [...new Set([...(plan.avoidJoints ?? []), ...avoid])]
  const here = location && visitLocation(location, plan.unavailableEquipment)
  const items: DraftItem[] = []
  const deferred: RemainingLift[] = []
  for (const it of plan.items) {
    const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
    if (!ex || jointsToRest(it.exerciseId).some((j) => avoidJoints.includes(j)) || (here && !canDoHere(it.exerciseId, here))) {
      deferred.push(it)
      continue
    }
    items.push(draftItemFromRemaining(it, !avoidJoints.length && (plan.volumeFactor ?? 1) >= 1))
  }
  // An athlete can reopen a visit with all its remaining equipment marked busy and release the station in the player.
  if (!items.length && !deferred.some((it) => location && canDoHere(it.exerciseId, location) &&
    needsUnavailableGear(GYM_EXERCISE_BY_ID[it.exerciseId], location, plan.unavailableEquipment) &&
    !jointsToRest(it.exerciseId).some((j) => avoidJoints.includes(j)))) return null
  let rest = plan.rest && plan.rest.until > now ? { ...plan.rest } : undefined
  if (rest?.nextExerciseId && !items.some((it, i) => it.exerciseId === rest?.nextExerciseId && partnerIndex(items, i) >= 0)) {
    // A check-in, a busy station, or a finished partner may dissolve a pair. Recover from the actual last working set.
    const nextId = rest.nextExerciseId
    const pair = plan.items.find((it) => it.exerciseId === nextId)?.pairedWith
    const last = session.exercises.filter((p) => p.exerciseId === pair || p.exerciseId === nextId)
      .flatMap((p) => p.sets.filter((s) => !s.warmup && s.reps > 0).map((s) => ({ at: s.at, id: p.exerciseId })))
      .sort((a, b) => b.at - a.at)[0]
    const full = last && plan.items.find((it) => it.exerciseId === last.id)?.restSec
    const until = last && full ? Math.max(rest.until, last.at + full * 1000) : rest.until
    rest = { until, total: Math.max(rest.total, full ?? 0) }
  }
  return {
    id: session.id, name: session.name, startedAt: session.startedAt, locationId: session.locationId,
    ...(session.openerSessionId ? { openerSessionId: session.openerSessionId } : {}),
    ...(plan.unavailableEquipment?.length ? { unavailableEquipment: plan.unavailableEquipment } : {}),
    ...(session.routine ? { routine: session.routine } : {}),
    ...(rest ? { rest } : {}),
    resumeFrom: session.endedAt, resumedAt: now, originalAvoidJoints: plan.avoidJoints ?? [],
    items, deferred, avoidJoints, musclesOff: plan.musclesOff, volumeFactor: plan.volumeFactor, goals: plan.goals, notes: session.notes,
  }
}

export function draftItemFromRemaining(it: RemainingLift, allowPair: boolean): DraftItem {
  return clearBandLoadTargets({
    exerciseId: it.exerciseId, plan: { range: it.repRange, targetRpe: it.targetRpe, ...(it.measure ? { measure: it.measure } : {}) }, restSec: it.restSec, unit: it.unit,
    ...(it.routineBlock !== undefined ? { routineBlock: it.routineBlock } : {}),
    ...(it.finisherOf ? { finisherOf: it.finisherOf } : {}),
    ...(it.catchUp ? { catchUp: it.catchUp } : {}),
    ...(it.pairedWith && allowPair ? { pairedWith: it.pairedWith } : {}),
    sets: it.sets.map((s) => ({ ...s, done: false })), swappedFrom: it.swappedFrom,
    ...(it.swapReason ? { swapReason: it.swapReason } : {}),
    ...(it.rackTarget ? { suggestion: {
      kind: it.rackTarget.kind, reps: it.repRange, targetRpe: it.targetRpe, why: it.rackTarget.why,
      targetReps: it.rackTarget.reps, chooseAlternative: it.rackTarget.chooseAlternative, easierId: it.easierId,
      ...(it.rackTarget.technique ? { technique: it.rackTarget.technique } : {}),
      ...(it.rackTarget.alternative ? { alternative: it.rackTarget.alternative } : {}),
    } } : it.trialReps || it.easierId || it.variationTrial || it.countTarget ? { suggestion: {
      kind: GYM_EXERCISE_BY_ID[it.exerciseId].load === 'bodyweight' ? 'bodyweight' : 'repeat',
      reps: it.repRange, targetRpe: it.targetRpe, why: it.countTarget?.why ?? '', easierId: it.easierId,
      ...(it.countTarget && (it.countTarget.toMoveUp ? { repsToMoveUp: it.countTarget.count } : { targetReps: it.countTarget.count })),
      ...(it.variationTrial ? { variationTrial: it.variationTrial } : {}),
      ...(it.trialReps && (preparesFor(it.exerciseId) === 'push-up' ? { floorPushupTrial: it.trialReps } : { pullupTrial: it.trialReps })),
    } } : {}),
  })
}

/** Age from the profile, when known. */
export function ageOf(profile: Profile, now = Date.now()): number | undefined {
  if (!profile.birthYear) return undefined
  return new Date(now).getFullYear() - profile.birthYear
}

/**
 * The careful defaults: under 18, or age unknown. No near-maximal low-rep
 * ranges, one load step at a time, coaching-heavy lifts not picked by default.
 */
export function conservative(profile: Profile, now = Date.now()): boolean {
  // Only the birth year is known, so a year difference of 18 may still be a
  // 17-year-old: careful until it is certainly 18.
  const age = ageOf(profile, now)
  return age === undefined || age <= 18
}

export function activeLocation(gym: GymState | undefined) {
  return gym?.locations.find((l) => l.id === gym.activeLocationId) ?? gym?.locations[0]
}

export type { GymPlan }

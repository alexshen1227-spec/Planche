import { GYM_EXERCISE_BY_ID, jointsToRest, type GymExercise, type LocationEquipment } from '../../data/gym/exercises'
import type { Muscle } from '../../data/gym/catalog'
import { alternativesFor, canDoHere, needsUnavailableGear, visitLocation } from './availability'
import { readyForBodyweight, type BodyweightCapacity } from './bodyweight'
import { catchUpMuscles } from './catchUp'
import { draftItemFromRemaining, remainingLift, type DraftItem, type DraftSet, type GymDraft } from './draft'
import { replacementItem } from './draftItem'
import { fitsGymFocus, splitCoverage, type GymFocus } from './focus'
import { lastWorkingSet, nextPairAt, partnerIndex, useStraightSets } from './pairedSets'
import { countUnit, plyoGate } from './progression'
import { gymWarmUp } from './warmUp'
import type { GoalWeights, GymLocation, GymSession, Rating } from './types'

export interface VisitOptions {
  location: GymLocation
  sessions: GymSession[]
  ratings: Record<string, Rating>
  youth: boolean
  capacity?: BodyweightCapacity
  focus?: GymFocus
  anchors?: readonly string[]
  priorities?: readonly Muscle[]
  goals?: GoalWeights
}

export type VisitChange = { from: string; to?: string; sets: number; held?: true; restored?: true }
const pending = (item: DraftItem) => item.sets.filter((s) => !s.done && !s.warmup)

function workSeconds(item: DraftItem, set: DraftSet): number {
  const ex = GYM_EXERCISE_BY_ID[item.exerciseId]
  if (countUnit(ex, item.plan) === 'seconds') return Math.max(1, set.reps) * (ex.unilateral ? 2 : 1)
  return ex.dose?.workSec ?? Math.max(40, set.reps * (ex.unilateral ? 6 : 3))
}

/** Estimate working time, changes of station and prescribed rests. The last set needs no post-workout rest. */
export function remainingSeconds(draft: GymDraft, now: number, previous?: GymSession): number {
  const warmUp = gymWarmUp(draft, now, previous).remainingMin * 60
  let clock = Math.max(now, draft.rest?.until ?? 0) + warmUp * 1000, lastRest = 0, stations = 0
  const taken = new Set<number>()
  for (const [i, item] of draft.items.entries()) {
    if (taken.has(i) || item.held || !item.sets.some((s) => !s.done)) continue
    if (stations > 0) clock += 20_000
    stations++
    const partner = partnerIndex(draft.items, i)
    const pair = draft.items[partner]
    const rows = pair && pair.sets.some((s) => !s.done) ? [item, pair] : [item]
    if (rows.length === 2) taken.add(partner)
    const sets = rows.map((it) => it.sets.filter((s) => !s.done))
    const finished = rows.map((it) => lastWorkingSet(it, previous))
    let side = rows.length === 2 && draft.rest?.nextExerciseId === pair.exerciseId ? 1 : 0
    while (sets[side].length) {
      const it = rows[side], set = sets[side].shift()!
      clock += workSeconds(it, set) * 1000
      if (!set.warmup) finished[side] = clock
      const other = 1 - side
      if (!set.warmup && sets[other]?.length && !sets[other].some((s) => s.warmup)) {
        const until = nextPairAt(clock, finished[other], rows[other].restSec)
        lastRest = until - clock
        clock = until
        side = other
      } else {
        lastRest = it.restSec * 1000
        clock += lastRest
        if (!sets[side].length && sets[other]?.length) side = other
      }
    }
  }
  return stations ? (clock - now - lastRest) / 1000 : 0
}

/** Each working set takes its still-outstanding warm-ups with it. */
function workingGroups(item: DraftItem): DraftSet[][] {
  const groups: DraftSet[][] = []
  let group: DraftSet[] = []
  for (const set of item.sets) {
    if (set.done) continue
    group.push(set)
    if (!set.warmup) { groups.push(group); group = [] }
  }
  return groups
}

function fitTime(draft: GymDraft, seconds: number, options: VisitOptions, now: number, previous?: GymSession) {
  if (remainingSeconds(draft, now, previous) <= seconds) return
  // Separating a pair restores its full rest before the budget is allocated.
  draft.items.forEach((_, i) => useStraightSets(draft, i, now))
  const slots = options.focus ? splitCoverage(options.focus) : []
  const movement = (id: string) => {
    const pattern = GYM_EXERCISE_BY_ID[id]?.pattern
    if (!pattern) return id // Completed sets from a retired exercise can still be in a saved workout.
    const slot = slots.findIndex((group) => group.includes(pattern))
    return slot >= 0 ? String(slot) : pattern
  }
  const done = new Map<string, number>()
  const credit = (id: string, n: number) => done.set(movement(id), (done.get(movement(id)) ?? 0) + n)
  for (const e of previous?.exercises ?? []) credit(e.exerciseId, e.sets.filter((s) => !s.warmup && s.reps > 0).length)
  const rows = draft.items.map((item) => {
    const ex = GYM_EXERCISE_BY_ID[item.exerciseId]
    const anchor = options.anchors?.some((id) => id === ex.id || id === item.swappedFrom)
    const role = anchor ? 0 : item.finisherOf || item.catchUp ? 6 : ex.compound ? 1 :
      options.priorities?.some((m) => ex.primary.includes(m)) || ex.pattern === 'triceps' || ex.pattern === 'biceps' ? 2 : 4
    credit(ex.id, item.sets.filter((s) => s.done && !s.warmup && s.reps > 0).length)
    return { item, original: item.sets, groups: item.held ? [] : workingGroups(item), role }
  })
  for (const row of rows) row.item.sets = row.original.filter((s) => s.done)
  // Rested anchors and uncovered movement patterns get their first sets before
  // topping up a movement that has already been trained on this visit.
  for (;;) {
    const rank = (row: typeof rows[number]) => row.role + 3 * (done.get(movement(row.item.exerciseId)) ?? 0)
    const candidates = rows.filter((r) => r.groups.length).sort((a, b) => rank(a) - rank(b))
    let added = false
    for (const row of candidates) {
      const group = row.groups[0]
      row.item.sets.push(...group)
      if (remainingSeconds(draft, now, previous) <= seconds) {
        row.groups.shift()
        credit(row.item.exerciseId, 1)
        added = true
        break
      }
      row.item.sets.splice(-group.length)
      row.groups.length = 0
    }
    if (!added) break
  }
  for (const row of rows) {
    const keep = new Set(row.item.sets)
    row.item.sets = row.original.filter((s) => keep.has(s))
  }
  draft.items = draft.items.filter((it) => it.sets.length)
}

/** Preview and apply share this pure calculation. Completed sets keep their original lift, units, edits and timestamps. */
export function adjustVisit(source: GymDraft, options: VisitOptions, unavailable: readonly LocationEquipment[], minutes: number | undefined, now: number) {
  const draft = structuredClone(source)
  const blocked = [...new Set(unavailable.filter((id) => id !== 'floor'))]
  const here = visitLocation(options.location, blocked)
  const previous = source.resumeFrom !== undefined ? options.sessions.find((s) => s.id === source.id) : undefined
  const effortSet = draft.effortFor && draft.items[draft.effortFor.item]?.sets[draft.effortFor.set]
  const changes: VisitChange[] = []
  const newlyAccessible = (ex?: GymExercise) => ex && needsUnavailableGear(ex, options.location, source.unavailableEquipment) &&
    canDoHere(ex.id, here) && options.ratings[ex.id] !== 'avoid' && readyForBodyweight(ex.id, options.capacity) &&
    !jointsToRest(ex.id).some((j) => draft.avoidJoints?.includes(j)) && !ex.primary.some((m) => draft.musclesOff?.includes(m)) &&
    (!ex.technical || (!options.youth && !options.capacity?.introductory)) && plyoGate(ex, options.sessions, options.youth, now).allowed
  const returned: DraftItem[] = []
  draft.deferred = (draft.deferred ?? []).filter((it) => {
    if (!newlyAccessible(GYM_EXERCISE_BY_ID[it.exerciseId])) return true
    const restored = draftItemFromRemaining(it, false)
    returned.push(restored)
    draft.items.push(restored)
    return false
  })
  const originals = draft.items.map((item) => ({ item, count: pending(item).length, replacement: undefined as DraftItem | undefined, held: false, restored: false }))
  const used = new Set(draft.items.map((it) => it.exerciseId))
  const items: DraftItem[] = []
  for (const [i, row] of originals.entries()) {
    const item = row.item, ex = GYM_EXERCISE_BY_ID[item.exerciseId]
    const original = item.swapReason === 'equipment' && item.swappedFrom ? GYM_EXERCISE_BY_ID[item.swappedFrom] : undefined
    const restore = original && row.count > 0 && newlyAccessible(original) &&
      !draft.items.some((other) => !other.held && other.exerciseId === original.id && pending(other).length)
    if (item.held || (!restore && !needsUnavailableGear(ex, options.location, blocked))) {
      items.push(item)
      continue
    }
    useStraightSets(draft, i, now)
    const done = item.sets.filter((s) => s.done)
    if (done.length) items.push({ ...item, sets: done, held: true, heldAfterReplan: true })
    const replacement = restore ? original : row.count && alternativesFor(ex.id, here, options.ratings, [...used], { ...options, now })
      .find((alt) => Boolean(ex.explosive) === Boolean(alt.explosive) && (!alt.technical || (!options.youth && !options.capacity?.introductory)) &&
        !jointsToRest(alt.id).some((j) => draft.avoidJoints?.includes(j)) && !alt.primary.some((m) => draft.musclesOff?.includes(m)) &&
        (!options.focus || item.catchUp || !fitsGymFocus(options.focus, ex) || fitsGymFocus(options.focus, alt)) &&
        (!item.catchUp || catchUpMuscles(alt).includes(item.catchUp.muscle)))
    if (replacement) {
      row.replacement = replacementItem(item, replacement, here, options.sessions, options.youth,
        Math.min(row.count, replacement.dose?.sets ?? row.count), now, draft.goals ?? options.goals, options.capacity, 'equipment')
      if (restore) {
        row.restored = true
        delete row.replacement.swappedFrom
        delete row.replacement.swapReason
        const logged = draft.items.filter((it) => it.exerciseId === replacement.id && it.plan.targetRpe <= row.replacement!.plan.targetRpe)
          .flatMap((it) => it.sets.filter((s) => s.done && !s.warmup && s.reps > 0).map((s) => ({ set: s, unit: it.unit })))
          .sort((a, b) => (b.set.at ?? 0) - (a.set.at ?? 0))[0]
        if (logged?.unit === row.replacement.unit && logged.set.load !== undefined &&
            logged.set.reps >= row.replacement.plan.range[0] && (logged.set.rpe ?? row.replacement.plan.targetRpe) <= row.replacement.plan.targetRpe) {
          for (const set of row.replacement.sets) set.load = logged.set.load
        }
      }
      // A warm-up on different kit needs a new load appropriate to that movement.
      const warmups = item.sets.filter((s) => !s.done && s.warmup).map((s) => ({ warmup: true, reps: Math.min(s.reps, row.replacement!.plan.range[0]), done: false }))
      row.replacement.sets.unshift(...warmups)
      items.push(row.replacement)
      used.add(replacement.id)
    } else if (row.count) {
      draft.deferred.push(remainingLift(item, item.sets.filter((s) => !s.done)))
      row.held = true
    }
  }
  draft.items = items
  const seconds = minutes === undefined ? remainingSeconds(returned.length || originals.some((r) => r.restored) ? draft : source, now, previous) : Math.max(0, minutes) * 60
  fitTime(draft, seconds, options, now, previous)
  for (const { item, replacement, count, held, restored } of originals) {
    const remaining = draft.items.includes(replacement ?? item) ? pending(replacement ?? item).length : 0
    if (replacement && remaining) changes.push({ from: item.exerciseId, to: replacement.exerciseId, sets: remaining, ...(restored ? { restored: true } : {}) })
    if (returned.includes(item) && remaining) changes.push({ from: item.exerciseId, sets: remaining, restored: true })
    if (count > remaining) changes.push({ from: item.exerciseId, sets: count - remaining, ...(held ? { held: true } : {}) })
  }
  if (blocked.length) draft.unavailableEquipment = blocked
  else delete draft.unavailableEquipment
  draft.edited = true
  delete draft.effortFor
  if (effortSet) {
    const index = draft.items.findIndex((it) => !it.held && it.sets.includes(effortSet))
    if (index >= 0) draft.effortFor = { item: index, set: draft.items[index].sets.indexOf(effortSet) }
  }
  for (const item of draft.items) {
    if (item.finisherOf && !draft.items.some((it) => it.exerciseId === item.finisherOf && it.sets.some((s) => !s.warmup && (!s.done || s.reps > 0))) &&
        !previous?.exercises.some((it) => it.exerciseId === item.finisherOf && it.sets.some((s) => !s.warmup && s.reps > 0))) delete item.finisherOf
  }
  if (!draft.items.some((it) => !it.held && it.sets.some((s) => !s.done))) delete draft.rest
  return { draft, changes, seconds: remainingSeconds(draft, now, previous) }
}

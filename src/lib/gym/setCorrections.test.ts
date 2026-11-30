import { expect, it } from 'vitest'
import { defaultGym, mergeGym, reduceGym, sanitizeGym } from './state'
import { gymRecords, suggestLoad } from './progression'
import { draftItemFromRemaining, previousSets } from './draft'
import { liftSeries } from './performance'
import type { GymSet } from './types'

const at = new Date(2026, 0, 5, 12).getTime()

it('uses the reps from older band histories, keeps the place and ignores their numeric weight for coaching', () => {
  const id = 'band-seated-row', state = defaultGym(['band'], 'kg', at)
  const make = (locationId: string, reps: number, kg?: number) => ({ id: locationId, locationId, name: 'Pull', startedAt: at,
    endedAt: at + 2000, exercises: [{ exerciseId: id, sets: [{ at: at + 1000, reps, rpe: 7, kg }] }] })
  state.sessions = [make('home', 8, 20), make('school', 15)]
  const location = state.locations.find((l) => l.id === 'home')!
  const target = suggestLoad({ exerciseId: id, location, sessions: state.sessions, plan: { range: [6, 10], targetRpe: 8 }, youth: true, now: at + 4000 })
  expect(target).toMatchObject({ kind: 'bodyweight', targetReps: 9, basedOnSessionId: 'home' })
  expect(target.kg).toBeUndefined()
  expect(gymRecords(state.sessions)[id].heaviest).toBeUndefined()
  expect(previousSets(state.sessions, id, 'home', 'kg')).toEqual([{ reps: 8, rpe: 7 }])
  expect(liftSeries(state.sessions, id).map((s) => [s.placeId, s.loadKg, s.points[0].value]).sort()).toEqual([['home', 0, 8], ['school', 0, 15]])
  const op = { op: 'correctSet' as const, exerciseIndex: 0, setIndex: 0, sessionId: 'school' }
  expect(reduceGym(state, { ...op, kg: 24 })).toBe(state)
  expect(draftItemFromRemaining({ exerciseId: id, repRange: [6, 10], targetRpe: 8, restSec: 90, unit: 'kg', sets: [{ reps: 8, load: 20 }] }, true).sets[0].load).toBeUndefined()
})
const gym = { ...defaultGym([], 'kg', at), sessions: [{ id: 'visit', locationId: 'home', name: 'Pull', startedAt: at,
  endedAt: at + 1000, exercises: [{ exerciseId: 'db-row', sets: [{ at, kg: 20, reps: 6, rpe: 8,
    originalTarget: { rpe: 7, count: 6 } } as GymSet] }] }] }
const target = { op: 'correctSet' as const, sessionId: 'visit', exerciseIndex: 0, setIndex: 0 }

it('keeps separate corrections to the same set in either order, including an effort removed in another tab', () => {
  const weight = reduceGym(gym, { ...target, kg: 22.5 }, at + 2000)!
  const count = reduceGym(gym, { ...target, reps: 7 }, at + 2000)!
  const effort = reduceGym(gym, { ...target, rpe: null }, at + 3000)!
  for (const [a, b] of [[weight, count], [count, weight]]) {
    const result = mergeGym(sanitizeGym(mergeGym(a, b)), effort)!
    const set = result.sessions[0].exercises[0].sets[0]
    expect(set).toMatchObject({ at, kg: 22.5, reps: 7, originalTarget: { rpe: 7, count: 6 } })
    expect(set.rpe).toBeUndefined()
    expect(mergeGym(gym, result)!.sessions[0].exercises[0].sets[0]).toEqual(set)
    expect(gymRecords(result.sessions)['db-row'].heaviest).toMatchObject({ kg: 22.5, reps: 7 })
  }
})

it('gives a changed effort and warm-up status to records immediately, and can restore the working set', () => {
  const warm = reduceGym(gym, { ...target, rpe: 6.5, warmup: true }, at + 2000)!
  expect(warm.sessions[0].exercises[0].sets[0]).toMatchObject({ rpe: 6.5, warmup: true })
  expect(gymRecords(warm.sessions)['db-row']?.heaviest).toBeUndefined()
  const working = reduceGym(warm, { ...target, warmup: false }, at + 2000)!
  const restored = mergeGym(working, warm)!
  expect(restored.sessions[0].exercises[0].sets[0].warmup).toBeUndefined()
  expect(gymRecords(restored.sessions)['db-row'].heaviest?.kg).toBe(20)
  expect(reduceGym(restored, { ...target, reps: 6, kg: 20 }, at + 4000)).toBe(restored)
})

it('resolves simultaneous conflicting corrections the same way in either tab and still accepts the next edit', () => {
  const left = reduceGym(gym, { ...target, kg: 25 }, at + 2000)!
  const right = reduceGym(gym, { ...target, kg: 22.5 }, at + 2000)!
  const first = mergeGym(left, right)!, second = mergeGym(right, left)!
  expect(first.sessions).toEqual(second.sessions)
  const next = reduceGym(first, { ...target, kg: 21 }, at + 2000)!
  expect(mergeGym(right, next)!.sessions[0].exercises[0].sets[0].kg).toBe(21)
})

it('opens a previously corrected legacy set and keeps its values when newer-format copies change different fields', () => {
  const legacy = structuredClone(gym)
  Object.assign(legacy.sessions[0].exercises[0].sets[0], { kg: 24, reps: 9, editedAt: at + 5000 })
  const raised = reduceGym(legacy, { ...target, kg: 25 }, at + 6000)!
  const other = reduceGym(gym, { ...target, rpe: 6.5 }, at + 7000)!
  for (const [a, b] of [[raised, other], [other, raised]]) {
    const merged = mergeGym(sanitizeGym(a), sanitizeGym(b))!
    expect(merged.sessions[0].exercises[0].sets[0]).toMatchObject({ kg: 25, reps: 9, rpe: 6.5 })
    expect(mergeGym(merged, legacy)).toBe(merged)
  }
})

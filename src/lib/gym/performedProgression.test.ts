import { expect, it } from 'vitest'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { addDays } from '../time'
import { previousSets } from './draft'
import { continueGymSession } from './state'
import { nextTimeLines } from './sessionLines'
import { estimatedMaxGains, gymRecords, lastPerformance, liftTrend, plyoGate, suggestLoad, tierSessions } from './progression'
import type { GymLocation, GymSession, GymSet } from './types'

const thursday = new Date(2027, 0, 7, 16).getTime()
const friday = addDays(thursday, 1), saturday = addDays(thursday, 2), sunday = addDays(thursday, 3)
const gym: GymLocation = { id: 'studio', name: 'Studio', unit: 'kg', equipment: ['dumbbells', 'lat-pulldown'],
  gear: { dumbbells: { stepKg: 2 }, 'lat-pulldown': { stepKg: 5 } }, updatedAt: thursday }
const press = 'db-bench-press'
const plan = { range: [6, 8] as [number, number], targetRpe: 8 }
const set = (at: number, kg: number, reps: number, rpe = 8): GymSet => ({ at, kg, reps, rpe, unit: 'kg' })
function visit(id: string, opened: number, sets: GymSet[], exerciseId = press, placeId = gym.id): GymSession {
  return { id, name: 'Workout', startedAt: opened, endedAt: Math.max(opened, ...sets.map((s) => s.at)) + 60_000,
    locationId: placeId, completion: 'full', exercises: [{ exerciseId, sets, repRange: plan.range, targetRpe: plan.targetRpe }] }
}
const next = (sessions: GymSession[], now = sunday, location = gym, exerciseId = press) =>
  suggestLoad({ exerciseId, location, sessions, plan, now })

it('ranks an evening lift above a midday lift when its workout was opened that morning', () => {
  const morning = thursday - 8 * 3_600_000, noon = thursday - 4 * 3_600_000, evening = thursday + 2 * 3_600_000
  const partial = visit('original', morning, [set(morning, 10, 8)], 'db-curl')
  const resumed = continueGymSession(partial, visit('original', evening, [set(evening, 22, 8), set(evening + 60_000, 22, 8)]))
  const middle = visit('middle', noon, [set(noon, 18, 8), set(noon + 60_000, 18, 8)])
  for (const history of [[resumed, middle], [middle, resumed]]) {
    expect(next(history, thursday)).toMatchObject({ kg: 20, basedOnSessionId: 'middle' })
    expect(next(history)).toMatchObject({ kg: 24, kind: 'increase', basedOnSessionId: 'original' })
    expect(previousSets(history, press, gym.id, 'kg', sunday)?.map((s) => s.load)).toEqual([22, 22])
    expect(nextTimeLines(middle, history, gym, false, sunday)[0].superseded).toBe(true)
    expect(nextTimeLines(resumed, history, gym, false, sunday).find((line) => line.exerciseId === press)?.superseded).toBeFalsy()
  }
})

it('separates Thursday and Saturday in a continued workout and ranks its lifts around a separate Friday visit', () => {
  const partial = visit('original', thursday, [set(thursday + 60_000, 16, 6)])
  partial.exercises[0].plannedWorkingSets = 3
  const segment = visit('original', saturday, [set(saturday + 60_000, 22, 8), set(saturday + 120_000, 22, 8)])
  segment.exercises[0].plannedWorkingSets = 2
  const resumed = continueGymSession(partial, segment)
  const middle = visit('friday', friday, [set(friday + 60_000, 18, 7)])
  for (const history of [[resumed, middle], [middle, resumed]]) {
    expect(next(history)).toMatchObject({ kg: 24, kind: 'increase', basedOnAt: saturday + 60_000, basedOnSessionId: 'original' })
    expect(previousSets(history, press, gym.id, 'kg', sunday)?.map((s) => s.load)).toEqual([22, 22])
    expect(next(history, saturday)).toMatchObject({ kg: 18, basedOnSessionId: 'friday', basedOnAt: friday })
    expect(lastPerformance(history, press, gym.id, saturday + 60_000)?.sets).toEqual([segment.exercises[0].sets[0]])
    const during = next(history, saturday + 90_000)
    expect(during).toMatchObject({ kg: 22, kind: 'repeat' })
    expect(during.why).toContain('1 planned set')
    expect(next(history, sunday, { ...gym, id: 'school' })).toMatchObject({ kind: 'from-estimate', basedOnSessionId: 'original', basedOnAt: saturday + 60_000 })
    expect(estimatedMaxGains(history).map((g) => [g.sessionId, g.at, g.set.kg])).toEqual([
      ['friday', friday, 18], ['original', saturday + 60_000, 22],
    ])
    expect(gymRecords(history)[press].e1rmSessions).toBe(3)
    expect(liftTrend(history, press, sunday).sessions).toBe(3)
  }
})

it('uses the last actual dose for the long-gap window and keeps a split two-set plan from earning a raise as two singles', () => {
  const old = addDays(thursday, -140)
  const recent = visit('returned', old, [set(old, 30, 8), set(saturday, 18, 8), set(saturday + 60_000, 18, 8)])
  expect(next([recent])).toMatchObject({ kind: 'increase', kg: 20, basedOnAt: saturday })
  expect(next([recent], addDays(saturday, 43))).toMatchObject({ kind: 'decrease', kg: 16 })
  const split = visit('two planned sets', thursday, [set(thursday, 18, 8), set(saturday, 18, 8)])
  split.exercises[0].plannedWorkingSets = 2
  expect(next([split])).toMatchObject({ kind: 'repeat', kg: 18 })
  const separate = [visit('one', thursday, [set(thursday, 18, 8)]), visit('two', saturday, [set(saturday, 18, 8)])]
  for (const s of separate) s.exercises[0].plannedWorkingSets = 1
  expect(next(separate)).toMatchObject({ kind: 'increase', kg: 20 })
})

it('remembers a recent failed heavier step reached in a long-open workout', () => {
  const old = addDays(thursday, -100)
  const history = [visit('old draft', old, [set(old, 18, 8), set(friday, 22, 2, 10)]),
    visit('working weight', saturday, [set(saturday, 20, 8), set(saturday + 60_000, 20, 8)])]
  expect(next(history)).toMatchObject({ kind: 'repeat', kg: 20, repsToMoveUp: 10, basedOnAt: saturday })
})

it('keeps machine weights local, ignores later warm-ups, and distinguishes an actual missed set from assistance without a recorded load', () => {
  const machine = 'lat-pulldown', school = { ...gym, id: 'school' }
  const a = visit('studio-long', thursday, [set(thursday, 20, 7), set(saturday, 25, 7)], machine)
  const b = visit('school', friday, [set(friday, 70, 6), { ...set(sunday, 80, 8), warmup: true }], machine, school.id)
  expect(gymRecords([a, b])[machine].bestE1rm?.locationId).toBe(gym.id)
  expect(gymRecords([a, b], school.id)[machine].heaviest?.kg).toBe(70)
  expect(next([a, b], sunday + 60_000, school, machine)).toMatchObject({ kind: 'repeat', kg: 70, basedOnAt: friday })
  const missed = visit('assisted', thursday, [set(thursday, 15, 8), set(saturday, 0, 0, 10), { reps: 8, at: sunday }], 'assisted-pull-up')
  const assistGym: GymLocation = { ...gym, equipment: ['assisted-pullup'], gear: { 'assisted-pullup': { stepKg: 5 } } }
  expect(next([missed], sunday + 60_000, assistGym, 'assisted-pull-up')).toMatchObject({ kind: 'decrease', kg: 5, basedOnAt: saturday })
  const measured = (s: GymSet) => s.kg !== undefined
  expect(lastPerformance([missed], 'assisted-pull-up', gym.id, sunday + 60_000, measured, true)?.sets).toEqual([missed.exercises[0].sets[1]])
  expect(lastPerformance([missed], 'assisted-pull-up', gym.id, sunday + 60_000, measured)?.sets).toEqual([missed.exercises[0].sets[0]])
})

it('puts four separate performed days into the plateau calculation and dates a record to the day it was achieved', () => {
  const old = addDays(thursday, -100)
  const dates = [addDays(thursday, -8), addDays(thursday, -6), addDays(thursday, -3), saturday]
  const work = visit('slow return', old, dates.map((at) => set(at, 20, 6)))
  expect(liftTrend([work], press, sunday)).toEqual({ status: 'stalled', sessions: 4 })
  const improved = visit('slow return', old, [...work.exercises[0].sets.slice(0, 3), set(saturday, 22, 6)])
  expect(liftTrend([improved], press, sunday)).toEqual({ status: 'progressing', sessions: 4 })
  const prior = visit('earlier', addDays(thursday, -10), [set(addDays(thursday, -10), 15, 6)])
  const gains = estimatedMaxGains([prior, improved])
  expect(gains.map((g) => [g.at, g.endedAt])).toEqual([[dates[0], dates[0]], [saturday, improved.endedAt]])
})

it('requires the full speed preparation dose on one actual training day', () => {
  const run = 'acceleration-run', flying = GYM_EXERCISE_BY_ID['flying-sprint']
  const reps = GYM_EXERCISE_BY_ID[run].dose!.range[0]
  const block = visit('runs', thursday, [set(thursday, 0, reps, 7), set(saturday, 0, reps, 7)], run)
  expect(plyoGate(flying, [block], false, sunday).allowed).toBe(false)
  block.exercises[0].sets.push(set(saturday + 10_000, 0, reps, 7))
  expect(plyoGate(flying, [block], false, sunday).allowed).toBe(true)
  expect(plyoGate(flying, [block], false, saturday + 30_000).allowed).toBe(false)
  block.exercises[0].sets.push(set(thursday + 10_000, 0, reps, 7))
  expect(tierSessions([block], 'sprint', sunday).medium).toBe(2)
})

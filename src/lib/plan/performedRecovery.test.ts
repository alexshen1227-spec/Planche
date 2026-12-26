import { describe, expect, it } from 'vitest'
import type { Session, SetLog } from '../../types'
import { buildGymSession } from '../gym/builder'
import { bodyweightCapacity } from '../gym/bodyweight'
import type { GymSession } from '../gym/types'
import { reducer } from '../store'
import { addDays } from '../time'
import { familyEvents, familyWorkingSets, fatigueAt, lastHardStraightArm, trainedThroughWeek } from './load'
import { gymToday, insideRestRule, planToday } from './planner'
import { recentGymWork } from './restWindow'
import { steerInput } from './screens'
import { GYM_PLACE, makeAthlete } from './wholeAthleteLoop'

const monday = new Date(2026, 10, 30, 17).getTime()
const hour = 3_600_000
const sunday = monday - 20 * hour
function athlete() {
  return makeAthlete({ skills: ['planche'], steps: { planche: 'advtuck' }, active: 'gym', birthYear: 2010,
    prefs: { goals: { skills: 5, strength: 4, physique: 3, power: 0, endurance: 0 },
      minutesByDay: [0, 55, 0, 55, 0, 55, 0], straightArmRestHours: 72, exactRestHours: true } })
}
function outside(times: number[], extras: Partial<SetLog> = {}): Session {
  return { id: 'quick-' + times[0], workoutName: 'Quick Log', workoutKind: 'auto', stepId: 'advtuck', startedAt: times[0], endedAt: times.at(-1)!,
    sets: times.map((at) => ({ exerciseId: 'adv-tuck-planche', kind: 'hold', section: 'main', target: 8, value: 8,
      timing: { method: 'edited' }, at, ...extras })) }
}
function press(opened: number, performed: number[]): GymSession {
  return { id: 'gym-' + opened, locationId: GYM_PLACE.id, name: 'Upper', startedAt: opened, endedAt: performed.at(-1)!,
    exercises: [{ exerciseId: 'db-bench-press', plannedWorkingSets: 4, repRange: [6, 10], targetRpe: 8,
      sets: performed.map((at) => ({ at, reps: 8, kg: 18, rpe: 8, unit: 'kg' })) }] }
}

describe('recovery from the dates of performed work', () => {
  it.each(['separately', 'together'] as const)('keeps hard planche off the next day after three outside holds saved %s', (how) => {
    const times = [-2, -1, 0].map((k) => sunday + k * 150_000)
    let state = reducer(athlete(), { type: 'GYM', op: { op: 'saveSession', session: press(monday - 100 * hour, Array(4).fill(monday - 99 * hour)) } })
    expect(planToday(state, { now: monday }).skill?.hard).toContain('push')
    for (const session of how === 'together' ? [outside(times)] : times.map((at) => outside([at]))) {
      state = reducer(state, { type: 'SAVE_SESSION', session })
    }
    const at = how === 'together' ? times[0] : sunday
    expect(lastHardStraightArm(state.sessions, monday).push).toBe(at)
    expect(familyEvents(state, monday).push.at(-1)).toEqual({ at, gym: false })
    expect(insideRestRule(state, ['planche'], monday)).toMatchObject({ family: 'push', hours: 20, ruleHours: 72 })
    expect(planToday(state, { now: monday }).gym?.focus).toBe('lower')
    const prefs = state.gym!.prefs!
    for (const focus of ['push', 'upper'] as const) {
      const g = gymToday(state, { focus, minutes: 55, now: monday, location: GYM_PLACE })
      expect(g.focus).toBe(focus)
      expect(g.opener).toBeUndefined()
      expect(g.limits.join(' ')).toMatch(/20 h ago.+72 h/)
      const built = buildGymSession({ focus, minutes: 55, now: monday, location: GYM_PLACE, youth: true,
        sessions: state.gym!.sessions, goals: prefs.goals, capacity: bodyweightCapacity(state, monday),
        volumeFactor: g.volumeFactor, musclesOff: g.musclesOff, avoidJoints: g.avoidJoints, ...steerInput(g, prefs.musclesPriority) })
      const { push } = familyWorkingSets(built.items.map((item) => ({ exerciseId: item.exerciseId, sets: Array.from({ length: item.sets }, () => ({ reps: 8 })) })))
      expect(push).toBeGreaterThan(0)
      expect(push).toBeLessThanOrEqual(2)
    }
  })

  it('counts resumed pressing on the day it happened, excluding rehearsals, misses and future attempts', () => {
    const state = athlete()
    const opened = addDays(monday, -8)
    const times = [-3, -2, -1, 0].map((k) => sunday + k * 60_000)
    const continued = press(opened, times)
    continued.exercises[0].sets.push({ at: opened, reps: 5, warmup: true }, { at: sunday, reps: 0 }, { at: monday + hour, reps: 8 })
    state.gym!.sessions = [continued]
    expect(familyEvents(state, monday).push).toEqual([{ at: times[0], gym: true }])
    expect(recentGymWork(state, monday).push).toEqual({ sets: 4, at: times[0] })
    expect(insideRestRule(state, ['planche'], monday)).toMatchObject({ hours: 20, gym: true })
    expect(gymToday(state, { focus: 'push', minutes: 55, now: monday }).opener).toBeUndefined()
    const fatigue = fatigueAt(state, monday)
    state.gym!.sessions = [press(sunday - hour, times)]
    expect(fatigue).toEqual(fatigueAt(state, monday))
    state.gym!.sessions = [press(opened, [opened, addDays(opened, 1), sunday, monday - hour])]
    expect(familyEvents(state, monday).push).toEqual([])
    expect(recentGymWork(state, monday).push).toBeUndefined()
  })

  it('keeps isolated, easy and future outside sets below the hard-day threshold and counts each movement family separately', () => {
    const times = [-2, -1, 0].map((k) => sunday + k * 60_000)
    for (const sessions of [[outside([sunday])], [outside([addDays(sunday, -2), addDays(sunday, -1), sunday])],
      [outside([sunday, monday + hour, monday + 2 * hour])], [outside(times, { rpe: 5 })], [outside(times, { light: true })],
      [outside(times, { section: 'warmup' })], [outside(times, { value: 0 })]]) {
      expect(familyEvents({ sessions }, monday).push).toEqual([])
    }
    const mixed = outside(times)
    mixed.sets[0].exerciseId = 'tuck-front-lever'
    expect(familyEvents({ sessions: [mixed] }, monday)).toEqual({ push: [], pull: [] })
    expect(fatigueAt({ sessions: [outside([sunday, monday + hour, monday + 2 * hour])] }, monday))
      .toEqual(fatigueAt({ sessions: [outside([sunday])] }, monday))
  })

  it('requires a week of ongoing training before declaring one muscle overdue, including genuine outside practice', () => {
    const visit = (days: number, workingSets = 3) => ({ at: addDays(monday, -days), workingSets })
    const resuming = [visit(14), visit(2), visit(7, 0)]
    expect(trainedThroughWeek([], resuming, monday)).toBe(false)
    expect(trainedThroughWeek([outside([visit(8).at])], resuming, monday)).toBe(true)
    expect(trainedThroughWeek([outside([visit(8).at], { section: 'warmup' })], resuming, monday)).toBe(false)
    expect(trainedThroughWeek([], [visit(19), visit(12), visit(9), visit(6), visit(3)], monday)).toBe(true)
  })
})

import { describe, expect, it } from 'vitest'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { lastTrainedAt } from '../plan/load'
import { gymToday, planWeekAhead } from '../plan/planner'
import { gymPreset, steerInput } from '../plan/screens'
import { GYM_PLACE, makeAthlete } from '../plan/wholeAthleteLoop'
import { addDays } from '../time'
import { bodyweightCapacity } from './bodyweight'
import { buildGymSession } from './builder'
import { catchUpContext } from './catchUp'
import { planViolations } from './planInvariants'
import type { GymSession } from './types'

const now = new Date(2026, 10, 30, 16).getTime()
function logged(id: string, days: number, exercises: string[]): GymSession {
  const at = addDays(now, -days)
  return { id, name: id, locationId: GYM_PLACE.id, startedAt: at - 1_800_000, endedAt: at,
    exercises: exercises.map((exerciseId) => ({ exerciseId, sets: [1, 2, 3].map(() => ({ reps: 8, rpe: 7, at })) })) }
}

function athlete() {
  const state = makeAthlete({ skills: [], active: 'gym', birthYear: 2010, prefs: {
    goals: { skills: 0, strength: 3, physique: 4, endurance: 0, power: 0 }, musclesPriority: ['chest'],
    minutesByDay: [0, 55, 0, 50, 0, 50, 0], gymWeekdays: [1, 3, 5], focusByDay: [null, 'pull', null, 'lower', null, 'pull', null],
  } })
  state.gym!.sessions = [
    ...[32, 24, 17].map((days) => logged('chest' + days, days, ['db-bench-press'])),
    ...[12, 9, 6, 3].map((days) => logged('other' + days, days, days % 2 ? ['goblet-squat', 'leg-curl'] : ['lat-pulldown', 'db-row', 'db-curl'])),
  ]
  return state
}

describe('one catch-up on a split with an established gap', () => {
  it.each(['pull', 'push'] as const)('spends an eight-set %s allowance on both compounds and direct arms after six-set visits', (focus) => {
    const state = athlete(), gym = state.gym!, prefs = gym.prefs!
    prefs.focusByDay = [null, focus, null, 'lower', null, focus, null]
    gym.sessions = [30, 19, 12, 9, 6, 3].map((days) => logged(`visit${days}`, days,
      days >= 19 ? ['db-bench-press', 'lat-pulldown'] : days % 2 ? ['goblet-squat', 'leg-curl'] : ['lat-pulldown', 'db-row']))
    const capacity = bodyweightCapacity(state, now)
    expect(capacity.buildUpSetLimit).toBe(8)
    const auto = planWeekAhead(state, now).days[0].plan.gym!
    const manual = gymToday(state, { now, minutes: 55, focus, location: GYM_PLACE })
    for (const limits of [gymPreset(auto), gymPreset({ ...manual, focus, minutes: 55 })]) {
      expect(limits.focus).toBe(focus)
      const input = { location: GYM_PLACE, minutes: 55, focus, sessions: gym.sessions, goals: prefs.goals, youth: true,
        capacity, volumeFactor: limits.volumeFactor, musclesOff: limits.musclesOff, avoidJoints: limits.avoidJoints,
        ...steerInput(limits, prefs.musclesPriority), now }
      const plan = buildGymSession(input)
      const moves = plan.items.map((it) => ({ ...it, ...GYM_EXERCISE_BY_ID[it.exerciseId] }))
      const mains = moves.filter((it) => it.compound && !it.catchUp)
      expect(mains).toHaveLength(2)
      expect(mains.every((it) => it.sets >= 2)).toBe(true)
      expect(mains.reduce((n, it) => n + it.sets, 0)).toBeGreaterThanOrEqual(5)
      expect(moves.find((it) => it.pattern === (focus === 'pull' ? 'biceps' : 'triceps'))?.sets).toBe(2)
      if (focus === 'pull') {
        expect(mains.map((it) => it.pattern).sort()).toEqual(['horizontal-pull', 'vertical-pull'])
        expect(moves.filter((it) => it.catchUp)).toMatchObject([{ sets: 1, catchUp: { muscle: 'chest', days: 19 } }])
        expect(plan.notes.join(' ')).toMatch(/Catch-up for chest.+19 days/)
      } else {
        expect(mains.some((it) => it.pattern === 'vertical-press')).toBe(true)
        expect(moves.find((it) => it.pattern === 'triceps')?.primary).toContain('triceps-long')
      }
      expect(moves.reduce((n, it) => n + it.sets, 0)).toBe(8)
      expect(plan.estimatedMin).toBeLessThanOrEqual(55)
      expect(planViolations(input, plan)).toEqual([])
    }
  })

  it('keeps room for curls in a half-hour capped Pull after recovery and honours recent curls and routine anchors', () => {
    const state = athlete()
    const sixSetVisit = (days: number) => logged(`six${days}`, days, ['lat-pulldown', 'db-row'])
    const capHistory = [12, 9, 6, 3].map(sixSetVisit)
    const build = (daysSinceCurls: number, anchors: string[] = []) => {
      state.gym!.sessions = [...capHistory, logged('arms', daysSinceCurls, ['db-curl', 'goblet-squat'])]
      return buildGymSession({ focus: 'pull', minutes: 30, location: GYM_PLACE, sessions: state.gym!.sessions,
        goals: state.gym!.prefs!.goals, capacity: bodyweightCapacity(state, now), youth: true, now,
        ...(anchors.length ? { routine: { id: 'pull-a', name: 'Pull A', focus: 'pull', anchors, updatedAt: now } } : {}) })
    }
    const rested = build(4)
    expect(rested.items.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'biceps').map((it) => it.sets)).toEqual([2])
    expect(rested.estimatedMin).toBeLessThanOrEqual(30)
    expect(rested.items.reduce((n, it) => n + it.sets, 0)).toBe(8)
    expect(build(1).items.some((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'biceps')).toBe(false)
    expect(build(4, ['face-pull']).items.map((it) => it.exerciseId)).toContain('face-pull')
  })

  it('keeps vertical pulling, rows and curls on both the recommended and manually selected Pull day', () => {
    const state = athlete()
    const gym = state.gym!
    const recommended = planWeekAhead(state, now).days[0].plan.gym!
    const selected = gymToday(state, { now, minutes: 55, focus: 'pull', location: GYM_PLACE })
    expect(recommended.focus).toBe('pull')
    for (const limits of [gymPreset(recommended), gymPreset({ ...selected, focus: 'pull', minutes: 55 })]) {
      const input = { location: GYM_PLACE, minutes: 55, focus: limits.focus, sessions: gym.sessions, youth: true,
        capacity: bodyweightCapacity(state, now), goals: gym.prefs!.goals, volumeFactor: limits.volumeFactor,
        musclesOff: limits.musclesOff, avoidJoints: limits.avoidJoints, ...steerInput(limits, gym.prefs!.musclesPriority), now }
      const plan = buildGymSession(input)
      expect(plan.items.filter((it) => it.catchUp).map((it) => it.catchUp)).toEqual([{ muscle: 'chest', days: 17 }])
      expect(plan.items.map((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern)).toEqual(expect.arrayContaining(['vertical-pull', 'horizontal-pull', 'biceps']))
      expect(planViolations(input, plan)).toEqual([])
    }
  })

  it('uses the date of completed sets, including a resumed workout, and excludes warm-ups, misses and future sets', () => {
    const state = athlete()
    const log = state.gym!.sessions.find((s) => s.id === 'chest17')!.exercises[0]
    log.sets.push({ at: addDays(now, -1), reps: 8, warmup: true }, { at: now, reps: 0 }, { at: addDays(now, 1), reps: 8 })
    const context = () => catchUpContext(lastTrainedAt(state, now), now, ['chest'], [])
    expect(context()?.due).toContainEqual({ muscle: 'chest', days: 17 })
    log.sets.push({ at: addDays(now, -2), reps: 8 })
    expect(context()?.due.some((x) => x.muscle === 'chest') ?? false).toBe(false)
    expect(catchUpContext({}, now, ['chest'], [])).toBeUndefined()
    expect(catchUpContext({ chest: addDays(now, -24) }, now, [], [])).toBeUndefined()
  })

  it('reserves chest for a scheduled Push tomorrow, and honours a change to today’s time or shoulder check', () => {
    const state = athlete()
    const gym = state.gym!, prefs = gym.prefs!
    gym.sessions.push(...[38, 29, 15].map((days) => logged('incline' + days, days, ['incline-db-press'])))
    const regular = gymToday(state, { now, minutes: 55, focus: 'pull', location: GYM_PLACE })
    const input = { location: GYM_PLACE, minutes: 55, focus: 'pull' as const, sessions: gym.sessions, youth: true, now,
      capacity: bodyweightCapacity(state, now), ...steerInput(regular, prefs.musclesPriority) }
    expect(buildGymSession({ ...input, minutes: 18 }).items.some((it) => it.catchUp)).toBe(false)
    expect(buildGymSession({ ...input, musclesOff: ['chest'] }).items.some((it) => it.catchUp?.muscle === 'chest')).toBe(false)
    const sore = buildGymSession({ ...input, avoidJoints: ['shoulders'], volumeFactor: 0.6 })
    expect(sore.items.some((it) => it.catchUp)).toBe(false)
    const next = { ...state, gym: { ...gym, prefs: { ...prefs, minutesByDay: [0, 55, 50, 0, 0, 50, 0], gymWeekdays: [1, 2, 5],
      focusByDay: [null, 'pull', 'push', null, null, 'pull', null] as typeof prefs.focusByDay } } }
    for (const focus of [undefined, 'pull'] as const) {
      const choice = gymToday(next, { now, minutes: 55, focus, location: GYM_PLACE })
      const plan = buildGymSession({ ...input, catchUp: choice.catchUp, ...steerInput(choice, prefs.musclesPriority) })
      expect(choice.catchUp?.due.some(({ muscle }) => muscle === 'chest' || muscle === 'chest-upper') ?? false).toBe(false)
      expect(plan.items.some((it) => it.catchUp && GYM_EXERCISE_BY_ID[it.exerciseId].primary.some((m) => m === 'chest' || m === 'chest-upper'))).toBe(false)
    }
  })

  it('reserves related muscle regions for actual training while applying a disabled target individually', () => {
    const last = { chest: addDays(now, -15), 'chest-upper': addDays(now, -15), triceps: addDays(now, -15), 'triceps-long': addDays(now, -15), calves: now }
    const due = (upcoming: ('chest' | 'triceps-long')[], excluded: ('chest-upper')[] = []) =>
      catchUpContext(last, now, [], upcoming, excluded)?.due.map((d) => d.muscle) ?? []
    expect(due(['chest'])).toEqual(expect.arrayContaining(['triceps', 'triceps-long']))
    expect(due(['chest', 'triceps-long'])).toEqual([])
    expect(due([], ['chest-upper'])).toContain('chest')
  })

  it.each([['quads', 'leg-extension'], ['calves', 'floor-calf-raise']] as const)(
    'keeps the movements on Upper and makes room for explicitly prioritised %s', (muscle, exercise) => {
      const state = athlete(), gym = state.gym!
      gym.prefs = { ...gym.prefs!, musclesPriority: [muscle], minutesByDay: [0, 75, 0, 0, 55, 0, 0],
        gymWeekdays: [1, 4], focusByDay: [null, 'upper', null, null, 'push', null, null] }
      const presses = ['db-bench-press', 'db-lateral-raise', 'cable-pushdown', 'db-curl', 'incline-db-press']
      gym.sessions = [...[32, 24, 17].map((d) => logged('lower' + d, d, [exercise, 'db-lateral-raise', 'overhead-cable-extension'])),
        ...[12, 9, 6].map((d) => logged('upper' + d, d, d === 9 ? [...presses, 'overhead-cable-extension'] : presses)),
        logged('back', 3, ['db-row', 'db-curl', 'db-lateral-raise', 'cable-pushdown', 'incline-db-press'])]
      const selected = gymToday(state, { now, minutes: 75, focus: 'upper', location: GYM_PLACE })
      const input = { focus: 'upper' as const, location: GYM_PLACE, minutes: 75, sessions: gym.sessions, youth: true, now,
        goals: gym.prefs.goals, capacity: bodyweightCapacity(state, now), volumeFactor: selected.volumeFactor,
        ...steerInput(selected, [muscle]) }
      const plan = buildGymSession(input)
      expect(plan.items.some((it) => it.catchUp?.muscle === muscle)).toBe(true)
      expect(plan.items.map((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern)).toEqual(expect.arrayContaining(['vertical-pull', 'horizontal-pull']))
      expect(planViolations(input, plan)).toEqual([])
    },
  )
})

import { describe, expect, it, vi } from 'vitest'
import { GYM_EXERCISES, GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { GYM_PLACE, makeAthlete, runLoop } from '../plan/wholeAthleteLoop'
import { addDays } from '../time'
import { bodyweightCapacity } from './bodyweight'
import { buildGymSession, type GymFocus, type GymPlan } from './builder'
import { isLongHeadExtension, longHeadWorkDue } from './focus'
import type { GymSession } from './types'

const now = new Date(2026, 10, 29, 10).getTime()
const goals = { strength: 3, skills: 3, physique: 5, power: 0, endurance: 0 }
const fresh = makeAthlete({ skills: [], birthYear: 2011, active: 'gym', prefs: { goals } })
const capacity = bodyweightCapacity(fresh, now)
const place = GYM_PLACE
const build = (focus: GymFocus, minutes = 55, overrides: Partial<Parameters<typeof buildGymSession>[0]> = {}) =>
  buildGymSession({ location: place, focus, minutes, sessions: [], goals, now, youth: true, capacity, ...overrides })
const patterns = (plan: GymPlan) => plan.items.filter((i) => !i.finisher).map((i) => GYM_EXERCISE_BY_ID[i.exerciseId].pattern)
const log = (plan: GymPlan, at: number, warmup = false): GymSession => ({
  id: String(at), name: plan.name, locationId: place.id, startedAt: at, endedAt: at + 30 * 60_000,
  exercises: plan.items.map((it) => ({ exerciseId: it.exerciseId,
    sets: Array.from({ length: it.sets }, () => ({ at, reps: 8, warmup })) })),
})

describe('movement coverage under real session limits', () => {
  it('builds all five splits for an athlete starting without a strength baseline', () => {
    expect(capacity.introductory).toBe(true)
    for (const minutes of [30, 45, 60]) {
      const required = {
        pull: ['vertical-pull', 'horizontal-pull', 'biceps'],
        push: ['horizontal-press', 'vertical-press', 'lateral-raise', 'triceps'],
        upper: ['incline-press', 'vertical-pull', 'horizontal-pull', 'vertical-press'],
        full: ['squat', 'horizontal-press', 'vertical-pull', 'horizontal-pull'],
        lower: ['squat', 'hinge'],
      }
      for (const [focus, roles] of Object.entries(required)) {
        const plan = build(focus as GymFocus, minutes)
        expect(patterns(plan), `${focus} ${minutes}`).toEqual(expect.arrayContaining(roles))
        expect(plan.items.reduce((sets, i) => sets + i.sets, 0)).toBeLessThanOrEqual(8)
        expect(plan.estimatedMin).toBeLessThanOrEqual(minutes)
      }
    }
  })

  it('uses logged working sets to alternate a constrained lower-body or pulling slot', () => {
    const first = build('full')
    const prior = log(first, addDays(now, -3))
    const next = build('full', 55, { sessions: [prior] })
    expect(patterns(first)).toContain('squat')
    expect(patterns(next)).toEqual(expect.arrayContaining(['hinge', 'vertical-pull', 'horizontal-pull']))
    expect(patterns(build('full', 55, { sessions: [log(first, addDays(now, -3), true)] }))).toEqual(patterns(first))
    const short = build('upper', 20, { capacity: undefined })
    expect(patterns(short)).toContain('vertical-pull')
    expect(patterns(build('upper', 20, { capacity: undefined, sessions: [log(short, addDays(now, -2))] }))).toContain('horizontal-pull')
    const drill = log(short, addDays(now, -2))
    drill.exercises = [{ exerciseId: 'scapular-pull-up', sets: drill.exercises[0].sets }]
    expect(patterns(build('upper', 20, { capacity: undefined, sessions: [drill] }))).toContain('vertical-pull')
  })

  it.each(['upper', 'full'] as const)('fits a practice set for the second pulling angle on a 25-minute starter %s', (focus) => {
    const gymOnly = { goals: { ...goals, skills: 0 } }
    const plan = build(focus, 25, gymOnly)
    const pulls = plan.items.filter((it) => ['horizontal-pull', 'vertical-pull'].includes(GYM_EXERCISE_BY_ID[it.exerciseId].pattern))
    expect(pulls.map((it) => it.sets).sort()).toEqual([1, 2])
    expect(pulls.every((it) => GYM_EXERCISE_BY_ID[it.exerciseId].compound && it.restSec >= 120)).toBe(true)
    expect(plan.items).toHaveLength(4)
    expect(plan.estimatedMin).toBeLessThanOrEqual(25)
    expect(plan.notes.some((line) => line.includes('another visit'))).toBe(false)

    const short = build(focus, 24, gymOnly)
    expect(short.notes.some((line) => line.includes('time budget leaves a row for another visit'))).toBe(true)
    const limited = build(focus, 24, { ...gymOnly, location: { ...place, equipment: ['floor', 'dumbbells'] } })
    expect(limited.notes.some((line) => line.startsWith('No pull-up or pulldown today'))).toBe(true)
    expect(limited.notes.some((line) => line.includes('another visit'))).toBe(false)
  })

  it('uses a short skill-day Upper accessory for the week’s leading chest deficit while keeping the main movements', () => {
    const plan = build('upper', 24, { warmUpMin: 2, athletePriority: [],
      priority: ['chest', 'side-delts'], weeklyPriority: ['chest', 'side-delts'] })
    expect(patterns(plan)).toEqual(expect.arrayContaining(['incline-press', 'vertical-press', 'vertical-pull']))
    const chestSets = plan.items.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].primary.includes('chest'))
    expect(chestSets.reduce((sum, it) => sum + it.sets, 0)).toBe(4)
    expect(plan.estimatedMin).toBeLessThanOrEqual(24)
    expect(plan.items.every((it) => it.sets === 2)).toBe(true)

    const alone = build('upper', 25, { location: { ...place, equipment: ['floor', 'dumbbells'] },
      goals: { ...goals, skills: 0 }, priority: ['chest-upper', 'side-delts'], weeklyPriority: ['chest-upper', 'side-delts'] })
    expect(patterns(alone)).toEqual(expect.arrayContaining(['horizontal-press', 'vertical-press', 'horizontal-pull']))
    expect(alone.items.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].primary.includes('chest'))).toHaveLength(1)
  })

  it('keeps real compounds on mixed days even when a favorite is a scapular drill', () => {
    for (const focus of ['pull', 'upper', 'full'] as const) {
      const p = build(focus, 35, { ratings: { 'scapular-pull-up': 'love' } })
      const vertical = p.items.find((i) => GYM_EXERCISE_BY_ID[i.exerciseId].pattern === 'vertical-pull')!
      expect(GYM_EXERCISE_BY_ID[vertical.exerciseId].compound).toBe(true)
      expect(patterns(p)).toContain('horizontal-pull')
    }
  })

  it('explains a missing direction and declines a split when only accessories fit the equipment', () => {
    const dumbbells = build('full', 45, { location: { ...place, equipment: ['floor', 'dumbbells'] } })
    expect(patterns(dumbbells)).toContain('horizontal-pull')
    expect(dumbbells.notes.some((n) => n.startsWith('No pull-up or pulldown today'))).toBe(true)
    const floor = build('pull', 45, { location: { ...place, equipment: ['floor'] } })
    expect(floor.items).toEqual([])
    expect(floor.estimatedMin).toBe(0)
    expect(floor.notes.some((n) => n.startsWith('No row today'))).toBe(true)
  })

  it('uses recent direct extension work to choose the triceps angle and respects equipment, ratings and recovery', () => {
    const push = build('push')
    const extension = push.items.find((it) => isLongHeadExtension(GYM_EXERCISE_BY_ID[it.exerciseId]))!
    expect(extension.sets).toBe(2)
    const ordinary = { ...push, items: push.items.filter((it) => it !== extension) }
    expect(longHeadWorkDue([log(ordinary, addDays(now, -2)), log(push, addDays(now, -2), true), log(push, addDays(now, 1))], now)).toBe(true)
    expect(longHeadWorkDue([log(push, addDays(now, -6))], now)).toBe(false)
    expect(longHeadWorkDue([log(push, addDays(now, -7))], now)).toBe(true)
    const avoid = Object.fromEntries(GYM_EXERCISES.filter(isLongHeadExtension).map((e) => [e.id, 'avoid' as const]))
    expect(build('push', 45, { ratings: avoid }).items.some((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'triceps')).toBe(true)
    const exclusions: Partial<Parameters<typeof buildGymSession>[0]>[] = [{ ratings: avoid }, { avoidJoints: ['elbows'] }, { spare: ['front-delts', 'triceps'] }]
    for (const extra of exclusions) {
      const without = build('push', 45, extra)
      expect(without.items.some((it) => isLongHeadExtension(GYM_EXERCISE_BY_ID[it.exerciseId]))).toBe(false)
    }
    const band = build('push', 45, { location: { ...place, equipment: ['band'] } })
    expect(band.items.map((it) => it.exerciseId)).toContain('band-overhead-extension')
    const capped = build('push', 55, { capacity: { ...capacity, introductory: false, buildUpSetLimit: 11 },
      volumeFactor: 1.2, athletePriority: ['chest'], priority: ['chest', 'chest-upper', 'side-delts'] })
    expect(capped.items.some((it) => isLongHeadExtension(GYM_EXERCISE_BY_ID[it.exerciseId]))).toBe(true)
    expect(capped.items.reduce((n, it) => n + it.sets, 0)).toBeLessThanOrEqual(11)
    const full = build('full', 48, { priority: ['triceps-long'], athletePriority: ['triceps-long'] })
    expect(patterns(full)).toEqual(expect.arrayContaining(['horizontal-press', 'vertical-pull', 'horizontal-pull']))
  })

  it.each([
    ['Push/Pull/Lower', ['push', 'pull', 'lower'], 4],
    ['Upper/Lower/Upper', ['upper', 'lower', 'upper'], 4],
    ['Full body', ['full', 'full', 'full'], 3],
  ] as const)('fits direct long-head work into a four-week %s schedule', (_, focuses, minimumWeeks) => {
    const state = makeAthlete({ skills: [], birthYear: 2010, active: 'gym', prefs: {
      gymWeekdays: [1, 3, 5], focusByDay: [null, focuses[0], null, focuses[1], null, focuses[2], null],
      minutesByDay: [0, 50, 0, 50, 0, 50, 0], musclesPriority: [], goals: { ...goals, skills: 0 },
    } })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const out = runLoop(state, { from: new Date(2026, 9, 12), days: 28, truthStart: {}, setClock: (t) => vi.setSystemTime(t) })
      const weeks = new Set<number>()
      for (const [i, day] of out.days.entries()) {
        if (!day.gym) continue
        const exercises = day.gym.items.map((it) => GYM_EXERCISE_BY_ID[it.id])
        if (exercises.some(isLongHeadExtension)) {
          expect(['push', 'upper', 'full']).toContain(day.gym.focus)
          weeks.add(Math.floor(i / 7))
        }
        if (day.gym.focus === 'pull') expect(exercises.map((e) => e.pattern)).toEqual(expect.arrayContaining(['vertical-pull', 'horizontal-pull', 'biceps']))
        if (day.gym.focus === 'full') expect(exercises.map((e) => e.pattern)).toEqual(expect.arrayContaining(['vertical-pull', 'horizontal-pull']))
      }
      expect(weeks.size).toBeGreaterThanOrEqual(minimumWeeks)
    } finally {
      if (process.env.FAKE_NOW) vi.setSystemTime(new Date(process.env.FAKE_NOW))
      else vi.useRealTimers()
    }
  })
})

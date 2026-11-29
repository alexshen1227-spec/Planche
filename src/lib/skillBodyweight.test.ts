import { describe, expect, it } from 'vitest'
import type { AppState, CheckIn, EquipmentId, Session, SetLog, Workout } from '../types'
import { accessoryProgression, finalizeWorkout, finalizeWorkoutWithPlan, lightDose } from '../data/workouts'
import { youthWarmup } from '../data/youthWarmup'
import { startingState } from './skillLoop'
import { addDays } from './time'
import { workSets } from './volume'
import type { GymSession } from './gym/types'
import { defaultGym, defaultPrefs } from './gym/state'
import { bodyweightCapacity } from './gym/bodyweight'

const now = new Date(2026, 10, 23, 18).getTime()
const ago = (days: number) => addDays(now, -days)

function athlete(kit: EquipmentId[] = ['floor', 'pullup-bar'], starts?: number, days = 30): AppState {
  const state = startingState({ skills: ['frontlever'], equipment: kit, sessionMinutes: 40 })
  state.profile.birthYear = 2010
  state.gym = defaultGym(kit, 'kg', ago(30))
  if (starts !== undefined) state.tracks!.frontlever!.assessment = {
    at: ago(days), placedStepId: 'fl-hang', confidence: 'good', gapIds: [], answers: { pullups: starts },
  }
  return state
}

function skill(day: number, id: string, counts: number[], target: number, extra: Partial<SetLog> = {}): Session {
  const at = ago(day)
  return { id: String(at), startedAt: at, endedAt: at + 1800000, workoutName: 'Practice', workoutKind: 'auto', stepId: 'foundations',
    rpe: 7, sets: counts.map((value, i) => ({ exerciseId: id, kind: 'reps', value, target, section: 'strength', at: at + 1000 * i, ...extra })) }
}

function gym(day: number, id: string, counts: number[]): GymSession {
  const at = ago(day)
  return { id: String(at), startedAt: at, endedAt: at + 1800000, locationId: 'home', name: 'Pull',
    exercises: [{ exerciseId: id, sets: counts.map((reps, i) => ({ reps, rpe: 8, at: at + 1000 * i })) }] }
}

const build = (state: AppState, check?: CheckIn) => finalizeWorkout(state, { source: 'auto' }, check, now)
const block = (w: Workout, id: string) => w.blocks.find((b) => b.exerciseId === id && b.section !== 'warmup')
const dose = (sets: number, count: number) => ({ sets, target: { kind: 'reps', reps: count } })
const pullTemplate = (state: AppState, check?: CheckIn) => finalizeWorkout(state, { source: 'template', templateId: 'pull-strength' }, check, now)

describe('pulling on a skill day uses the equipment and recent work the athlete actually has', () => {
  it.each([
    { kit: ['floor', 'pullup-bar'], easier: 'partial-pull-up', reps: 3 },
    { kit: ['floor', 'pullup-bar', 'box'], easier: 'negative-pullup', reps: 3 },
    { kit: ['floor', 'pullup-bar', 'band'], easier: 'band-assisted-pull-up', reps: 5, row: 'band-seated-row' },
    { kit: ['floor', 'rings'], easier: 'foot-assisted-ring-pull-up', reps: 5, row: 'inverted-row' },
  ])('a first session with $kit', ({ kit, easier, reps, row }) => {
    const state = athlete(kit as EquipmentId[])
    for (const workout of [build(state), pullTemplate(state)]) {
      expect(block(workout, 'pullup')).toBeUndefined()
      expect(block(workout, easier)).toMatchObject(dose(2, reps))
      if (row) expect(block(workout, row)).toMatchObject(dose(2, 8))
    }
    expect(workSets('frontlever').strength.has(easier)).toBe(true)
  })

  it('trades one easier set for one strict trial after two separate practice days, including a gym day', () => {
    const state = athlete(['floor', 'pullup-bar', 'box'], 0)
    state.sessions = [skill(7, 'negative-pullup', [4, 4], 4)]
    expect(block(build(state), 'pullup')).toBeUndefined()
    const ready = { ...state, gym: { ...state.gym!, sessions: [gym(3, 'band-assisted-pull-up', [8, 8])] } }
    for (const workout of [build(ready), pullTemplate(ready)]) {
      expect(block(workout, 'pullup')).toMatchObject(dose(1, 1))
      expect(block(workout, 'negative-pullup')?.sets).toBe(1)
    }
    expect(block(build({ ...ready, sessions: [...ready.sessions, skill(2, 'pullup', [0], 1)] }), 'pullup')).toBeUndefined()
  })

  it('holds a trial back for joint pain, high effort, a light day, a partial set or a second visit on the same date', () => {
    const state = athlete(undefined, 0)
    const practice = skill(7, 'negative-pullup', [4, 4], 4)
    const done = skill(3, 'negative-pullup', [4, 4], 4)
    for (const pending of [
      skill(7, 'negative-pullup', [4, 4], 4),
      skill(3, 'negative-pullup', [4, 4], 4, { rpe: 9 }),
      skill(3, 'negative-pullup', [4, 4], 4, { light: true }),
      skill(3, 'negative-pullup', [4, 4], 4, { repaired: ['section'] }),
      { ...done, completion: 'partial' as const, skippedRounds: 1 },
    ]) expect(block(build({ ...state, sessions: [practice, pending] }), 'pullup')).toBeUndefined()
    for (const joints of ['niggle', 'pain'] as const) {
      const w = build({ ...state, sessions: [practice, done] }, { at: now, joints, regions: ['shoulder'], energy: 'fresh' })
      expect(block(w, 'pullup')).toBeUndefined()
    }
  })

  it('uses a recent strict gym set in either direction and never promotes assisted or weighted reps to a strict count', () => {
    const state = athlete(undefined, 0)
    const fromGym = (visit: GymSession, start = state) => build({ ...start, gym: { ...start.gym!, sessions: [visit] } })
    expect(block(fromGym(gym(3, 'pull-up', [8, 8])), 'pullup')).toMatchObject(dose(3, 5))
    expect(block(fromGym(gym(3, 'pull-up', [1, 1]), athlete(undefined, 10)), 'pullup')).toMatchObject(dose(2, 1))
    expect(block(fromGym(gym(3, 'pull-up', [0, 0]), athlete(undefined, 10)), 'pullup')).toBeUndefined()
    const loaded = gym(3, 'pull-up', [8, 8])
    for (const set of loaded.exercises[0].sets) set.kg = 12
    expect(block(fromGym(loaded), 'pullup')).toBeUndefined()
    expect(block(fromGym(gym(3, 'assisted-pull-up', [8, 8])), 'pullup')).toBeUndefined()
  })

  it('uses a strict starting set until a newer session replaces it and never resurrects an out-of-date assessment', () => {
    const state = athlete(undefined, 0)
    state.gym = { ...state.gym!, prefs: { ...defaultPrefs(now), pullupStartingSet: { at: ago(5), reps: 3 } } }
    expect(block(build(state), 'pullup')).toMatchObject(dose(2, 2))
    expect(block(build({ ...state, sessions: [skill(3, 'pullup', [0], 1)] }), 'pullup')).toBeUndefined()
    expect(block(build(athlete(undefined, 10, 500)), 'pullup')).toBeUndefined()
    const older = athlete(undefined, 10, 80)
    expect(block(build({ ...older, sessions: [skill(45, 'pullup', [0], 1)] }), 'pullup')).toBeUndefined()
  })
})

describe('support targets after missed, unfinished, or reduced work', () => {
  it('credits strict skill reps to gym capacity only when the sets are comparable', () => {
    const state = athlete(undefined, 0)
    const capacity = (extra: Partial<SetLog>) => bodyweightCapacity({
      ...state, sessions: [skill(3, 'pullup', [8, 8], 8, extra)],
    }, now).base.pullups
    expect(capacity({})).toBe(8)
    for (const flags of [
      { assist: 'band' }, { light: true }, { endReason: 'interruption' }, { repaired: ['section'] },
      { section: 'warmup' }, { at: now + 1000 }, { form: { rating: 'slipped', confirmed: true } },
    ] satisfies Partial<SetLog>[]) expect(capacity(flags)).toBe(0)
  })

  it('sizes the planche press from newer strict gym push-ups in either direction', () => {
    const planche = (start: number, counts: number[], previous?: Session) => {
      const state = startingState({ skills: ['planche'], equipment: ['floor', 'wall', 'band'], sessionMinutes: 35 })
      state.profile.birthYear = 2010
      state.assessment = { at: ago(24), placedStepId: 'foundations', confidence: 'good', gapIds: [], answers: { pushups: start } }
      state.gym = { ...defaultGym(state.profile.equipment), sessions: [gym(3, 'push-up', counts)] }
      if (previous) state.sessions = [previous]
      return build(state)
    }
    const achieved = planche(0, [12, 12])
    const actual = block(achieved, 'pushup')
    expect(actual?.target.kind).toBe('reps')
    expect(actual?.note).toContain('sets in the gym')
    expect(block(achieved, 'knee-pushup')).toBeUndefined()
    expect(block(planche(12, [1, 1]), 'pushup')).toMatchObject(dose(2, 1))
    expect(block(planche(12, [0, 0]), 'pushup')).toBeUndefined()
    const skillWins = block(planche(0, [1, 1], skill(2, 'pushup', [6, 6], 6)), 'pushup')
    expect(skillWins?.target).toEqual({ kind: 'reps', reps: 7 })
  })

  it('starts Foundations pressing from a scalable set when placement was skipped or has expired', () => {
    const state = startingState({ skills: ['planche'], equipment: ['floor', 'wall', 'band'], sessionMinutes: 35 })
    state.profile.birthYear = 2010
    const stale = { ...state, assessment: { at: ago(500), placedStepId: 'foundations', confidence: 'good', gapIds: [],
      answers: { pushups: 10 } } } satisfies AppState
    const superseded = { ...stale, assessment: { ...stale.assessment, at: ago(80) },
      gym: { ...defaultGym(state.profile.equipment), sessions: [gym(45, 'push-up', [0])] } }
    for (const start of [state, stale, superseded]) {
      const w = build(start)
      expect(block(w, 'ppp-hold')).toBeDefined()
      expect(block(w, 'pushup')).toBeUndefined()
      expect(block(w, 'pppu')).toBeUndefined()
      expect(block(w, 'knee-pushup')).toMatchObject(dose(2, 5))
      expect(block(w, 'knee-pushup')?.note).toMatch(/Start with knee push-ups/)
    }
    const practice = [skill(8, 'knee-pushup', [10, 10], 10), skill(3, 'knee-pushup', [10, 10], 10)]
    expect(block(build({ ...state, sessions: practice }), 'pushup')).toMatchObject(dose(1, 1))
    const confirmed = build({ ...state, sessions: [...practice, skill(1, 'pushup', [1], 1)] })
    expect(block(confirmed, 'pushup')?.target).toEqual({ kind: 'reps', reps: 1 })
    expect(block(confirmed, 'pushup')?.note).not.toContain('in the gym')
  })

  it('returns from a failed gym push-up to one strict trial after two easier skill visits, then resets a miss', () => {
    const state = startingState({ skills: ['planche'], equipment: ['floor'], sessionMinutes: 40 })
    state.assessment = { at: ago(30), placedStepId: 'foundations', confidence: 'good', gapIds: [], answers: { pushups: 0 } }
    state.gym = { ...defaultGym(['floor']), sessions: [gym(20, 'push-up', [0])] }
    state.sessions = [skill(9, 'knee-pushup', [12, 12], 10), skill(4, 'knee-pushup', [12, 12], 10)]
    const ready = build(state)
    expect(block(ready, 'pushup')).toMatchObject(dose(1, 1))
    expect(block(ready, 'knee-pushup')!.sets).toBe(2)
    const slipped = skill(4, 'knee-pushup', [12, 12, 2], 10)
    slipped.sets[2].form = { rating: 'slipped', confirmed: true }
    expect(block(build({ ...state, sessions: [state.sessions[0], slipped] }), 'pushup')).toBeUndefined()
    const missed = build({ ...state, sessions: [...state.sessions, skill(2, 'pushup', [0], 1)] })
    expect(block(missed, 'pushup')).toBeUndefined()
    expect(block(missed, 'knee-pushup')).toBeDefined()
  })

  it('describes only rest after a low-energy check-in with widespread pain', () => {
    const check: CheckIn = { at: now, joints: 'pain', regions: ['shoulder', 'lower-back', 'knee'], energy: 'tired' }
    const { plan, workout } = finalizeWorkoutWithPlan(athlete(), { source: 'auto' }, check, now)
    expect(plan.loadPermission).toBe('none')
    expect(workout.blocks.map((b) => b.exerciseId)).toEqual(['supported-rest'])
    const text = plan.decisions.map((d) => d.text).join(' ')
    expect(text).not.toMatch(/working sets|today still counts|walking and easy hip/i)
  })

  it('applies a template readiness reduction to the dose an athlete has earned', () => {
    const state = athlete(['floor', 'pullup-bar', 'rings'], 10)
    state.sessions = [skill(3, 'inverted-row', [10, 10], 10)]
    const regular = block(pullTemplate(state), 'inverted-row')!
    const sore = block(pullTemplate(state, { at: now, joints: 'niggle', regions: ['wrist'], energy: 'fresh' }), 'inverted-row')!
    expect(regular.target).toEqual({ kind: 'reps', reps: 11 })
    expect(sore.target).toEqual({ kind: 'reps', reps: 9 })
    expect(sore.light).toBe(true)
  })

  it('includes zero-rep attempts and holds a successful partial at its last dose', () => {
    const next = (s: Session) => accessoryProgression({ sessions: [s] }, 'pppu', 'reps', now)
    expect(next(skill(4, 'pppu', [6, 0, 0], 6))).toMatchObject({ change: 'down', target: 1 })
    expect(next(skill(4, 'pppu', [0, 0], 6))).toMatchObject({ change: 'down', target: 1 })
    const partial = { ...skill(4, 'pppu', [6], 6), completion: 'partial' as const, skippedRounds: 1 }
    expect(next(partial)).toMatchObject({ change: 'repeat', target: 6 })
    expect(next(skill(4, 'pppu', [6, 6], 6, { repaired: ['section'] }))).toBeUndefined()
  })

  it('keeps a one-rep or one-second easy dose within capacity, including the youth primer', () => {
    const b = { exerciseId: 'pullup', sets: 2, section: 'strength' as const, restSec: 90 }
    expect(lightDose({ ...b, target: { kind: 'reps', reps: 1 } }).target).toEqual({ kind: 'reps', reps: 1 })
    expect(lightDose({ ...b, target: { kind: 'hold', sec: 1 } }).target).toEqual({ kind: 'hold', sec: 1 })
    const primer = youthWarmup(athlete().profile, 'frontlever', 'fl-hang', [], 1, now).find((b) => b.exerciseId === 'active-hang')
    expect(primer?.target).toEqual({ kind: 'hold', sec: 1 })
  })
})

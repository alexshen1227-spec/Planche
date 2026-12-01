// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import TrainingApp from '../TrainingApp'
import type { AppState, Session } from '../types'
import { STEP_BY_ID } from '../data/progressions'
import { finalizeWorkoutWithPlan, isPainSafe, maxTestWorkout } from '../data/workouts'
import { loadDraft, saveDraft } from '../lib/draft'
import { placementRecord } from '../lib/placement'
import { makeAthlete } from '../lib/plan/wholeAthleteLoop'
import { writeTodayChoice } from '../lib/plan/todayChoice'
import { measuredMaxIn, sessionLearningPoint, testWasAttempted } from '../lib/progression'
import { resumeSkillWorkout } from '../lib/resumeSkillWorkout'
import { StoreProvider } from '../lib/store'
import { addDays } from '../lib/time'

const now = new Date(2026, 10, 30, 12).getTime()
const ready = { joints: 'good', energy: 'ok', at: now } as const
const requested = { source: 'test', stepId: 'straddle', placeId: 'home' } as const
function athlete(birthYear: number | undefined, straddle = 8, compliant = false): AppState {
  const state = makeAthlete({ skills: ['planche'], steps: { planche: 'straddle' }, birthYear, active: 'home', kit: ['floor'] })
  state.assessment = placementRecord('planche', { 'straddle-planche': straddle, 'one-leg-planche': 12 }, addDays(now, -24))
  state.sessions = (compliant ? [24, 21, 18, 15, 12, 9, 6, 3] : [3]).map((daysAgo): Session => {
    const at = addDays(now, -daysAgo)
    return { id: `day-${daysAgo}`, workoutName: 'Practice', workoutKind: 'auto', stepId: 'straddle', startedAt: at,
      endedAt: at + 180_000, baseTargetSec: 3,
      sets: compliant ? [0, 1, 2, 3].map((i) => ({ exerciseId: 'straddle-planche', section: 'main', kind: 'hold', target: 3,
        value: 3, at: at + i * 60_000, surface: 'floor', calledAtTarget: true, endReason: 'target' })) :
        [{ exerciseId: 'pushup', section: 'strength', kind: 'reps', target: 8, value: 8, at: at + 60_000 }] }
  })
  return state
}
const build = (state: AppState, source: 'test' | 'auto' | 'micro' = 'test') =>
  finalizeWorkoutWithPlan(state, source === 'test' ? requested : { source, skills: ['planche'], placeId: 'home' }, ready, now)
const click = (name: string | RegExp, root: HTMLElement = document.body) => fireEvent.click(within(root).getByRole('button', { name }))
function beginAndLogWarmup(player: HTMLElement) {
  click(/Begin session/, player)
  click('Begin set', player)
  click(/Log \d+ reps/, player)
}
const stored = () => JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState
function mount(state: AppState) {
  localStorage.setItem('planchelab.v1', JSON.stringify(state))
  render(<StoreProvider><TrainingApp bench={null} onWorkoutChange={() => {}} /></StoreProvider>)
}
async function startChecked() {
  const check = await screen.findByRole('dialog', { name: 'Readiness check-in' }, { timeout: 5000 })
  click(/All good/, check)
  click('Okay', check)
  click('Start session', check)
  return screen.findByRole('dialog', { name: /training session/ })
}
beforeAll(async () => { await Promise.all([import('./Train'), import('./Path'), import('./SessionPlayer')]) })
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => { cleanup(); localStorage.clear(); sessionStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals() })

it.each([2010, undefined])('prepares an ordinary working hold for a teen or missing age (%s), with a known easier hold on each side when needed', (birthYear) => {
  const state = athlete(birthYear)
  for (const source of ['test', 'micro'] as const) {
    const { workout, plan } = build(state, source)
    const main = workout.blocks.filter((b) => b.section === 'main')
    expect(main).toHaveLength(1)
    expect(main[0]).toMatchObject({ exerciseId: 'straddle-planche', role: 'skill', sets: 1, target: { kind: 'hold' } })
    expect(main[0].target.kind === 'hold' && main[0].target.sec).toBeLessThanOrEqual(Math.min(5, plan.workingHoldSec))
    expect(workout.blocks.filter((b) => b.section === 'warmup')).toEqual(expect.arrayContaining([
      expect.objectContaining({ exerciseId: 'wrist-rocks', sets: 2 }), expect.objectContaining({ exerciseId: 'scap-pushup', sets: 2 }),
      expect.objectContaining({ target: expect.objectContaining({ kind: 'hold' }) }),
    ]))
    expect(workout.focus).toMatch(/target with time in reserve/)
    expect(workout.kind).toBe(source === 'test' ? 'auto' : 'micro')
    const easier = build(athlete(birthYear, 0), source).workout
    expect(easier.blocks.filter((b) => b.section === 'main')).toMatchObject([{ exerciseId: 'one-leg-planche', sets: 2, role: 'skill' }])
    expect(easier.blocks.some((b) => b.exerciseId === 'straddle-planche')).toBe(false)
  }
})

it('keeps adult maximum testing and the automatic diagnostic effort available on an eligible adult day', () => {
  const state = athlete(1990, 8, true)
  expect(build(state).workout).toMatchObject({ kind: 'test', name: 'Max Test · Straddle Planche' })
  expect(build(state).workout.blocks.find((b) => b.section === 'main')).toMatchObject({ sets: 3, target: { kind: 'hold', sec: 15 } })
  expect(build(state, 'auto').workout.blocks.find((b) => b.section === 'main')).toMatchObject({ role: 'attempt', retest: true, sets: 1 })
})

it('uses the established easier shape after an unassisted attempt ended at zero', () => {
  const state = athlete(2010)
  state.sessions[0].sets = [{ at: state.sessions[0].endedAt, exerciseId: 'straddle-planche', section: 'main', kind: 'hold',
    value: 0, target: 3, endReason: 'effort', surface: 'floor' }]
  expect(build(state).workout.blocks.filter((b) => b.section === 'main')).toMatchObject([{ exerciseId: 'one-leg-planche', sets: 2 }])
})

it('offers only one longer working round after three clean, comfortable days and keeps it out of partial, difficult or painful practice', () => {
  const state = athlete(2010, 6, true)
  const knownLimit = state.assessment
  state.assessment = undefined
  state.sessions = state.sessions.slice(-3).map((s) => ({ ...s, baseTargetSec: 5, completion: 'full', rpe: 7,
    sets: s.sets.map((h) => ({ ...h, target: 5, value: 5, form: { rating: 'clean', confirmed: true } })) }))
  const rounds = (s: AppState) => build(s, 'auto').workout.blocks.filter((b) => b.section === 'main' && b.exerciseId === 'straddle-planche')
  const full = rounds(state)
  expect(full.filter((b) => b.target.kind === 'hold' && b.target.sec === 6)).toMatchObject([{ sets: 1, role: 'skill' }])
  expect(full.at(-1)?.note).toMatch(/repeat 5s or finish earlier/)
  expect(rounds({ ...state, assessment: knownLimit }).some((b) => b.note?.includes('three practice days'))).toBe(false)
  for (const recent of [{ completion: 'partial' as const }, { rpe: 9 }]) {
    const held = rounds({ ...state, sessions: state.sessions.map((s, i) => i === 2 ? { ...s, ...recent } : s) })
    expect(held.some((b) => b.note?.includes('three practice days'))).toBe(false)
  }
  const unconfirmed = rounds({ ...state, sessions: state.sessions.map((s, i) => i === 2 ? { ...s, sets: s.sets.map((h) => ({ ...h, form: undefined })) } : s) })
  expect(unconfirmed.some((b) => b.note?.includes('three practice days'))).toBe(false)
  expect(unconfirmed.reduce((n, b) => n + b.sets, 0)).toBe(full.reduce((n, b) => n + b.sets, 0))
  expect(isPainSafe(finalizeWorkoutWithPlan(state, { source: 'auto' }, { ...ready, joints: 'pain', regions: ['elbow'] }, now).workout)).toBe(true)
})

it('rechecks age, current kit and readiness at launch for a request that was previously eligible', () => {
  const state = athlete(1990)
  expect(build(state).workout.kind).toBe('test')
  const younger = { ...state, profile: { ...state.profile, birthYear: 2010 } }
  expect(build(younger).workout.kind).toBe('auto')
  const pain = finalizeWorkoutWithPlan(younger, requested, { ...ready, joints: 'pain', regions: ['wrist'] }, now)
  expect(isPainSafe(pain.workout)).toBe(true)
  const rest = finalizeWorkoutWithPlan(younger, { ...requested, insideRest: { hours: 16, ruleHours: 48 } }, ready, now)
  expect(rest.workout.id).not.toMatch(/^form-check/)
  const lever = makeAthlete({ skills: ['frontlever'], birthYear: 2010, kit: ['floor', 'pullup-bar'], active: 'home' })
  const leverRequest = { source: 'test', stepId: 'fl-tuck', placeId: 'home', kit: ['floor', 'pullup-bar'] } as const
  expect(finalizeWorkoutWithPlan(lever, { ...leverRequest, kit: [...leverRequest.kit] }, ready, now).workout.id).toMatch(/^form-check/)
  lever.profile.equipment = ['floor']
  lever.gym!.locations = lever.gym!.locations.map((p) => p.id === 'home' ? { ...p, equipment: ['floor'] } : p)
  expect(finalizeWorkoutWithPlan(lever, { ...leverRequest, kit: [...leverRequest.kit] }, ready, now).workout.id).not.toMatch(/^form-check/)
})

it('previews the teen form check on Train, starts through readiness, and saves a camera-free target call as working practice', async () => {
  mount(athlete(2010))
  expect(screen.getByRole('button', { name: 'Form check' })).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button', { name: 'Train' })[0])
  fireEvent.click(await screen.findByRole('button', { name: 'Preview form check' }, { timeout: 5000 }))
  const preview = screen.getByRole('dialog', { name: /form check.*workout preview/i })
  expect(preview.textContent).toMatch(/time in reserve/)
  expect(preview.textContent).not.toMatch(/fresh max attempts|max clean hold/i)
  click('Start', preview)
  const player = await startChecked()
  beginAndLogWarmup(player)
  const workout = loadDraft()!.workout
  const warmup = workout.blocks.filter((b) => b.section === 'warmup')
  expect(warmup.some((b) => b.exerciseId === 'scap-pushup' && b.sets === 2)).toBe(true)
  click('Skip rest', player)
  for (const _block of warmup.slice(1)) click('Skip exercise', player)
  const main = workout.blocks.find((b) => b.section === 'main')!
  expect(main.target.kind).toBe('hold')
  const target = main.target.kind === 'hold' ? main.target.sec : 0
  click(/lead-in$/, player)
  click('Skip lead-in', player)
  vi.setSystemTime(now + target * 1000)
  click('Stop hold', player)
  click('Save session', player)
  const session = stored().sessions.at(-1)!
  expect(session.workoutKind).toBe('auto')
  expect(session.sets.filter((s) => s.section === 'main')).toMatchObject([{ exerciseId: 'straddle-planche', target, calledAtTarget: true }])
  expect(testWasAttempted(session)).toBe(false)
  expect(measuredMaxIn(session)).toBe(false)
  expect(sessionLearningPoint(session, 'straddle').floorAt).toBe(target)
})

it('opens the current step’s form check from Path and keeps the underage athlete on a known easier hold', async () => {
  mount(athlete(2010, 0))
  fireEvent.click(screen.getAllByRole('button', { name: 'Path' })[0])
  await screen.findByRole('heading', { name: 'The Road to Planche' }, { timeout: 5000 })
  click(/Straddle Planche.*current/i, screen.getByRole('main'))
  click('Do a form check')
  const player = await startChecked()
  beginAndLogWarmup(player)
  expect(loadDraft()!.workout.blocks.filter((b) => b.section === 'main')).toMatchObject([{ exerciseId: 'one-leg-planche', sets: 2 }])
})

it('replaces the Home form check with optional recovery when the athlete reports wrist pain at launch', async () => {
  mount(athlete(2010))
  click('Form check')
  const check = await screen.findByRole('dialog', { name: 'Readiness check-in' })
  click(/Painful/, check)
  click('Wrist', check)
  click('Okay', check)
  click('Start session', check)
  const player = await screen.findByRole('dialog', { name: /training session/ })
  expect(within(player).getByRole('button', { name: /Begin optional recovery/ })).toBeTruthy()
  expect(within(player).queryByRole('button', { name: 'Begin session' })).toBeNull()
})

it('opens an old teen max draft for review and saves its interrupted reading and earlier work without offering more maximum rounds', async () => {
  const sessionId = 'historical-max'
  const startedAt = now - 600_000
  const warm = { at: startedAt + 60_000, exerciseId: 'wrist-circles', kind: 'reps', section: 'warmup', value: 10, target: 10 } as const
  saveDraft({ sessionId, workout: maxTestWorkout('straddle'), startedAt, blockIndex: 2, setIndex: 0, logs: [warm],
    wasHolding: false, holdElapsed: 0, interrupted: 3, interruptedRaw: 4, interruptedAt: { bi: 2, si: 0, stoppedAt: now }, restEndsAt: null })
  mount(athlete(2010))
  const summary = await screen.findByRole('dialog', { name: /training session/ })
  expect(within(summary).getByRole('heading', { name: 'Your last hold was interrupted' })).toBeTruthy()
  expect(within(summary).getByRole('heading', { name: 'Finished early' })).toBeTruthy()
  click(/^Log 3s/, summary)
  click('Save session', summary)
  const saved = stored().sessions.find((s) => s.id === sessionId)!
  expect(saved.sets).toMatchObject([warm, { exerciseId: 'straddle-planche', raw: 4, value: 3, timing: { method: 'interrupted' } }])
  expect(saved.remaining).toBeUndefined()
})

it('resumes only ordinary rounds from an older teen workout and offers a working check if only the old automatic maximum was left', () => {
  const state = athlete(2010)
  const earlier = state.sessions[0]
  const at = now - 45 * 60_000
  const maximum = { ...maxTestWorkout('straddle').blocks.at(-1)!, sets: 1, role: 'attempt' as const, retest: true }
  const ordinary = { ...maximum, sets: 2, target: { kind: 'hold', sec: 3 } as const, role: 'skill' as const, retest: false }
  const partial: Session = { ...earlier, startedAt: at, endedAt: at + 60_000, sets: [], completion: 'partial', remaining: { blocks: [maximum, ordinary] } }
  state.sessions = [partial]
  const continued = resumeSkillWorkout(state, partial.id, ready, now)!.workout
  expect(continued.blocks).toMatchObject([{ role: 'skill', sets: 2, target: { sec: 3 } }])
  expect(continued.continuation?.id).toBe(partial.id)
  const only = { ...state, sessions: [{ ...partial, remaining: { blocks: [maximum] } }] }
  const checked = resumeSkillWorkout(only, partial.id, ready, now)!.workout
  expect(checked.id).toMatch(/^form-check/)
  expect(checked.blocks.filter((b) => b.section === 'main')).toMatchObject([{ role: 'skill', sets: 1 }])
})

it('opens an ordinary Home session after eight compliant visits with working targets and no automatic max cue', async () => {
  const state = athlete(2010, 8, true)
  const { plan } = build(state, 'auto')
  expect(plan).toMatchObject({ challengeAllowed: true, queueRetest: false, queueUnlockAttempt: false, suggestMaxTest: false })
  expect(plan.decisions.map((d) => d.text).join(' ')).not.toMatch(/next max clean hold|opens with one max/i)
  writeTodayChoice({ kind: 'calisthenics' }, now)
  mount(state)
  click(/Start today.s session/)
  const player = await startChecked()
  beginAndLogWarmup(player)
  const main = loadDraft()!.workout.blocks.filter((b) => b.section === 'main')
  expect(main.some((b) => b.role === 'attempt' || b.retest)).toBe(false)
  const working = main.filter((b) => b.exerciseId === 'straddle-planche')
  expect(working.length).toBeGreaterThan(0)
  expect(working.every((b) => b.target.kind === 'hold' && b.target.sec < STEP_BY_ID.straddle.unlockSec)).toBe(true)
})

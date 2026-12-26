// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { AppState, CheckIn, SkillRoutine, WorkoutRequest } from '../types'
import TrainingApp from '../TrainingApp'
import { SessionPlayer } from './SessionPlayer'
import { StoreProvider, mergeExternalState, normalizeState, reducer } from '../lib/store'
import { loadDraft, SKILL_DRAFT_KEY, type SessionDraft } from '../lib/draft'
import { remainingSkillWork } from '../lib/skillSession'
import { resumeSkillWorkout } from '../lib/resumeSkillWorkout'
import { SKILL_BUILDER_KEY, STORAGE_KEY } from '../lib/storageKeys'
import { makeAthlete } from '../lib/plan/wholeAthleteLoop'
import { writeTodayChoice } from '../lib/plan/todayChoice'
import { readSkillRoutine } from '../lib/skillRoutine'
import { adjustsSetToSet } from '../lib/autoregulate'
import { finalizeWorkout, isPainSafe, requestFor } from '../data/workouts'
import { isFilmable } from '../lib/poseForm'
import SkillSessionBuilder from '../components/SkillSessionBuilder'

const now = new Date(2026, 11, 24, 12).getTime()
const ready = { at: now, joints: 'good', energy: 'ok' } as const
const athlete = (birthYear = 1995) => {
  const state = makeAthlete({ skills: ['planche', 'frontlever'], steps: { planche: 'straddle' },
    birthYear, active: 'home', kit: ['floor', 'parallettes'] })
  state.settings.recordForm = false
  state.settings.autoAnalyze = false
  state.settings.warmup = false
  return state
}
const sample: SkillRoutine = { name: 'Straight arms', warmup: false, items: [
  { exerciseId: 'one-leg-planche', sets: 2, target: 4, restSec: 115, firstSide: 'right' },
  { exerciseId: 'pushup', sets: 2, target: 7, restSec: 55 },
  { exerciseId: 'straddle-planche', sets: 1, target: 3, restSec: 0 },
] }
const request: WorkoutRequest = { source: 'template', routine: sample, placeId: 'home', routineCamera: { film: true, autoAnalyze: true } }
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY)!) as AppState
const click = (name: string | RegExp, root: HTMLElement = document.body) => fireEvent.click(within(root).getByRole('button', { name }))
const change = (name: string, value: string, i = 0) => fireEvent.change(screen.getAllByLabelText(name)[i], { target: { value } })
const add = (name: string) => {
  click('Add exercise')
  change('Search exercises', name)
  click(name)
}
const mount = () => render(<StoreProvider><TrainingApp bench={null} onWorkoutChange={() => {}} /></StoreProvider>)
beforeAll(async () => { await Promise.all([import('./Train'), import('./SessionPlayer')]) })
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem(STORAGE_KEY, JSON.stringify(athlete()))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); sessionStorage.clear() })

it('builds a timed hold and a rep block, passes the real readiness screen and saves a normal played session', async () => {
  mount()
  fireEvent.click(screen.getAllByRole('button', { name: 'Train' })[0])
  fireEvent.click(await screen.findByRole('button', { name: 'Build a session' }, { timeout: 5000 }))
  const builder = await screen.findByRole('dialog', { name: 'Build a session' })
  change('Session name', 'Friday practice')
  add('Straddle Planche')
  expect(within(builder).getByText('Form judge')).toBeTruthy()
  change('Sets', '1')
  change('Hold (s)', '4')
  change('Rest (s)', '75')
  add('Push-Up')
  change('Sets', '1', 1)
  change('Reps', '7')
  click('Save routine')
  expect(Object.values(stored().skillRoutines!)[0]).toMatchObject({ name: 'Friday practice', items: [
    { exerciseId: 'straddle-planche', sets: 1, target: 4, restSec: 75 },
    { exerciseId: 'pushup', sets: 1, target: 7 },
  ] })
  click('Review session')
  click('Start session', builder)
  const check = await screen.findByRole('dialog', { name: 'Readiness check-in' }, { timeout: 5000 })
  click(/All good/, check)
  click('Okay', check)
  click('Start session', check)
  const player = await screen.findByRole('dialog', { name: /training session/ })
  expect(player.textContent).toContain('Friday practice')
  click(/Begin session/, player)
  // Before the first hold the player keeps a snapshot, but won't auto-resume an empty workout.
  const workout = (JSON.parse(localStorage.getItem(SKILL_DRAFT_KEY)!) as SessionDraft).workout
  expect(workout.request?.routine?.name).toBe('Friday practice')
  const main = workout.blocks.find((b) => b.section === 'main')!
  expect(main).toMatchObject({ exerciseId: 'straddle-planche', target: { kind: 'hold', sec: 4 }, restSec: 75 })
  for (const _ of workout.blocks.filter((b) => b.section === 'warmup')) click('Skip exercise', player)
  click(/lead-in$/, player)
  click('Skip lead-in', player)
  vi.setSystemTime(now + 4100)
  click('Stop hold', player)
  expect(loadDraft()?.logs.some((s) => s.exerciseId === 'straddle-planche')).toBe(true)
  click('Skip rest', player)
  fireEvent.click(await within(player).findByRole('button', { name: 'Begin set' }))
  vi.setSystemTime(now + 80_000)
  click('Log 7 reps', player)
  click('Save session', player)
  expect(stored().sessions).toMatchObject([{ workoutName: 'Friday practice', workoutKind: 'template', sets: [
    { exerciseId: 'straddle-planche', target: 4, section: 'main', timing: { method: 'stopwatch' } },
    { exerciseId: 'pushup', target: 7, value: 7 },
  ] }])
  expect(stored().sessions[0].quickName).toBeUndefined()
  expect(stored().skillRoutines).toBeTruthy()
})

it('keeps the exact exercise sequence across check-in, repeat, side expansion, and partial continuation', () => {
  const state = athlete()
  const workout = finalizeWorkout(state, request, ready, now)
  expect(workout.kind).toBe('template')
  expect(workout.request?.routineCamera).toEqual({ film: true, autoAnalyze: true })
  expect(workout.blocks.filter((b) => b.section !== 'warmup')).toMatchObject([
    { exerciseId: 'one-leg-planche', sets: 4, target: { kind: 'hold', sec: 4 }, firstSide: 'right', restSec: 115, section: 'main' },
    { exerciseId: 'pushup', sets: 2, target: { kind: 'reps', reps: 7 }, restSec: 55 },
    { exerciseId: 'straddle-planche', sets: 1, target: { kind: 'hold', sec: 3 }, restSec: 0, section: 'main' },
  ])
  expect(isFilmable(workout.blocks.find((b) => b.section === 'main')!.exerciseId)).toBe(true)
  expect(finalizeWorkout(state, requestFor(workout), ready, now).blocks).toEqual(workout.blocks)
  const first = workout.blocks.findIndex((b) => b.section === 'main')
  const set = { at: now, exerciseId: 'one-leg-planche', value: 4, kind: 'hold', target: 4, section: 'main', side: 'right' } as const
  const remaining = remainingSkillWork(workout, [set], { [first]: [now] })
  state.sessions = [{ id: 'custom', workoutName: workout.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 60_000, endedAt: now, completion: 'partial', sets: [set], remaining }]
  const resumed = resumeSkillWorkout(state, 'custom', { ...ready, at: now + 2000 }, now + 2000)
  expect(resumed?.workout.blocks.find((b) => b.section === 'main')).toMatchObject({ firstSide: 'left', sets: 3 })
  expect(resumed?.workout.name).toContain(sample.name)
})

it('lists interleaved holds and reps in playback order on the player briefing', () => {
  const workout = finalizeWorkout(athlete(), request, ready, now)
  render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} /></StoreProvider>)
  const text = screen.getByRole('dialog', { name: /training session/ }).textContent!
  expect(text).toMatch(/One-Leg Ext\. Planche.*Push-Up.*Straddle Planche/s)
})

it('keeps personal targets fixed between sets and caps the primer at the short hold it prepares', () => {
  const routine = { ...sample, warmup: true, items: [
    { exerciseId: 'planche-lean', sets: 3, target: 1, restSec: 60 },
    { exerciseId: 'pushup', sets: 3, target: 8, restSec: 45 },
  ] }
  const workout = finalizeWorkout(athlete(2011), { ...request, routine }, ready, now)
  const primer = workout.blocks.find((b) => b.exerciseId === 'planche-lean' && b.section === 'warmup')
  expect(primer?.target).toMatchObject({ kind: 'hold', sec: 1 })
  for (const b of workout.blocks.filter((b) => b.userPlanned)) {
    expect(adjustsSetToSet(b, workout.kind, false)).toBe(false)
    expect(adjustsSetToSet({ ...b, userPlanned: undefined }, workout.kind, false)).toBe(true)
  }
})

it('keeps a session camera opt-out and chosen stretches even after saving and continuing', () => {
  const state = athlete()
  state.settings.recordForm = true
  const routineCamera = { film: false, autoAnalyze: false }
  const routine = { ...sample, items: [
    { exerciseId: 'pushup', sets: 1, target: 5, restSec: 40 },
    { exerciseId: 'wrist-stretch', sets: 1, target: 15, restSec: 10 },
  ] }
  const workout = finalizeWorkout(state, { ...request, routine, routineCamera }, ready, now)
  const set = { at: now, exerciseId: 'pushup', value: 5, target: 5, kind: 'reps', section: 'strength' } as const
  const remaining = remainingSkillWork(workout, [set], { 0: [now] })
  state.sessions = [{ id: 'replay', workoutName: workout.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 60_000, endedAt: now, completion: 'partial', sets: [set], remaining }]
  const resumed = resumeSkillWorkout(normalizeState(state), 'replay', { ...ready, at: now + 2000 }, now + 2000)
  expect(resumed?.workout.request?.routineCamera).toEqual(routineCamera)
  expect(resumed?.workout.blocks).toMatchObject([{ exerciseId: 'wrist-stretch', userPlanned: true }])
})

it('checks recent pressing work for handstand push-ups even though handstands are a balance skill', () => {
  const state = athlete()
  const at = now - 4 * 3_600_000
  state.sessions = [{ id: 'earlier', workoutName: 'Pressing', workoutKind: 'template', stepId: state.stepId,
    startedAt: at, endedAt: at + 10_000, sets: [1, 2, 3].map((i) => ({ at: at + i * 1000, exerciseId: 'straddle-planche',
      kind: 'hold', value: 5, section: 'main', target: 5 })) }]
  const routine = { ...sample, items: [{ exerciseId: 'wall-hspu', sets: 5, target: 3, restSec: 90 }] }
  const workout = finalizeWorkout(state, { ...request, routine, kit: ['floor', 'wall'] }, ready, now)
  expect(workout.request?.insideRest?.hours).toBe(4)
  expect(workout.blocks.find((b) => b.exerciseId === 'wall-hspu')).toMatchObject({ light: true })
})

it('keeps youth warm-ups, readiness reductions and unavailable equipment checks on custom requests', () => {
  const state = athlete(2011)
  const built = finalizeWorkout(state, request, ready, now)
  expect(built.blocks.some((b) => b.section === 'warmup' && b.exerciseId === 'scap-pushup' && b.sets >= 2)).toBe(true)
  expect(built.blocks.every((b) => b.role !== 'attempt' && !b.retest)).toBe(true)
  const pain = finalizeWorkout(state, request, { ...ready, joints: 'pain', regions: ['wrist'] }, now)
  expect(isPainSafe(pain)).toBe(true)
  expect(pain.blocks.some((b) => b.exerciseId === 'straddle-planche')).toBe(false)
  const unavailable = { ...sample, items: [{ ...sample.items[0], exerciseId: 'active-hang' }] }
  expect(isPainSafe(finalizeWorkout(state, { ...request, routine: unavailable }, ready, now))).toBe(true)
  const tired = finalizeWorkout(state, request, { ...ready, energy: 'tired' }, now)
  expect(tired.blocks.filter((b) => b.section === 'main').every((b) => b.light)).toBe(true)
  expect(request.routine?.items[0].sets).toBe(2)
})

it('allows repeated blocks and rearranging, persists drafts and keeps camera choices local to the run', () => {
  vi.stubGlobal('MediaRecorder', class {})
  vi.stubGlobal('navigator', { userAgent: navigator.userAgent, mediaDevices: { getUserMedia: vi.fn() } })
  const start = vi.fn()
  const open = () => render(<StoreProvider><SkillSessionBuilder onClose={() => {}} startWorkout={start} placeId="home" /></StoreProvider>)
  open()
  add('Push-Up')
  click('Duplicate')
  change('Reps', '9', 1)
  click('Move exercise 2 up')
  click('Remove exercise 2')
  add('Straddle Planche')
  change('Sets', '', 1)
  expect((screen.getByRole('button', { name: 'Review session' }) as HTMLButtonElement).disabled).toBe(true)
  change('Sets', '21', 1)
  cleanup()
  open()
  expect((screen.getByLabelText('Reps') as HTMLInputElement).value).toBe('9')
  expect((screen.getAllByLabelText('Sets')[1] as HTMLInputElement).value).toBe('21')
  expect((screen.getByRole('button', { name: 'Review session' }) as HTMLButtonElement).disabled).toBe(true)
  change('Sets', '2', 1)
  fireEvent.click(screen.getByLabelText('Film supported sets'))
  fireEvent.click(screen.getByLabelText('Auto form check'))
  click('Review session')
  click('Start session')
  expect(start.mock.calls[0][0]).toMatchObject({ source: 'template', routine: { items: [
    { exerciseId: 'pushup', target: 9 }, { exerciseId: 'straddle-planche', sets: 2 },
  ] }, routineCamera: { film: true, autoAnalyze: true } })
  expect(stored().settings.recordForm).toBe(false)
  expect(JSON.parse(localStorage.getItem(SKILL_BUILDER_KEY)!).routineCamera).toBeUndefined()
})

it('explains unsupported recording before starting and falls back to a timer', () => {
  vi.stubGlobal('MediaRecorder', undefined)
  const state = athlete()
  state.settings.recordForm = true
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  const start = vi.fn()
  render(<StoreProvider><SkillSessionBuilder onClose={() => {}} startWorkout={start} placeId="home" /></StoreProvider>)
  add('Straddle Planche')
  expect(screen.getByText(/browser can’t record video/)).toBeTruthy()
  expect(screen.queryByLabelText('Film supported sets')).toBeNull()
  click('Review session')
  expect(screen.getByText('Timer')).toBeTruthy()
  click('Start session')
  expect(start.mock.calls[0][0].routineCamera.film).toBe(false)
})

it('continues at the routine venue and scales complete left/right pairs after a lighter check-in', () => {
  const state = athlete()
  writeTodayChoice({ placeId: 'home' }, now)
  const routine = { ...sample, items: [
    { exerciseId: 'pushup', sets: 1, target: 5, restSec: 40 },
    sample.items[0],
    { exerciseId: 'active-hang', sets: 1, target: 8, restSec: 45 },
  ] }
  const workout = finalizeWorkout(state, { ...request, placeId: 'gym', routine }, ready, now)
  const set = { at: now, exerciseId: 'pushup', value: 5, target: 5, kind: 'reps', section: 'strength' } as const
  const remaining = remainingSkillWork(workout, [set], { 0: [now] })
  state.sessions = [{ id: 'pairs', workoutName: workout.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 60_000, endedAt: now, completion: 'partial', sets: [set], remaining }]
  const tired = { ...ready, at: now + 1000, energy: 'tired' } as const
  const resumed = resumeSkillWorkout(state, 'pairs', tired, tired.at)
  expect(resumed?.workout.request?.placeId).toBe('gym')
  expect(resumed?.workout.blocks.map((b) => b.exerciseId)).toEqual(['one-leg-planche', 'active-hang'])
  const pairs = resumed!.workout.blocks[0]
  expect(pairs.firstSide).toBe('right')
  expect(pairs.sets % 2).toBe(0)
  const home = resumeSkillWorkout(state, 'pairs', tired, tired.at, 'home')
  expect(home?.workout.request?.placeId).toBe('home')
  expect(home?.workout.deferredBlocks?.map((b) => b.exerciseId)).toEqual(['active-hang'])
  remaining!.blocks[0] = { ...remaining!.blocks[0], sets: 5, firstSide: 'left' }
  const odd = resumeSkillWorkout(state, 'pairs', tired, tired.at)!.workout.blocks[0]
  expect(odd.firstSide).toBe('left')
  expect(odd.sets % 2).toBe(1)
})

it('applies a reduced check-in once across save, reload and continuation', () => {
  const state = athlete()
  const routine = { ...sample, items: [
    { exerciseId: 'pushup', sets: 1, target: 5, restSec: 40 },
    { exerciseId: 'straddle-planche', sets: 8, target: 10, restSec: 100 },
  ] }
  const check: CheckIn = { ...ready, joints: 'niggle', regions: ['wrist'] }
  const workout = finalizeWorkout(state, { ...request, routine }, check, now)
  const planned = workout.blocks.find((b) => b.exerciseId === 'straddle-planche' && b.userPlanned)!
  expect(planned.target).toMatchObject({ sec: 8 })
  expect(planned.sets).toBeLessThan(8)
  const set = { at: now, exerciseId: 'pushup', value: 4, target: 4, kind: 'reps', section: 'strength' } as const
  const before = workout.blocks.findIndex((b) => b.exerciseId === 'pushup')
  const remaining = remainingSkillWork(workout, [set], { [before]: [now] },
    Object.fromEntries(workout.blocks.slice(0, before).map((b, i) => [i, b.sets])))
  state.sessions = [{ id: 'once', workoutName: workout.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 60_000, endedAt: now, completion: 'partial', sets: [set], remaining }]
  const continued = resumeSkillWorkout(normalizeState(state), 'once', { ...check, at: now + 1000 }, now + 1000)
  expect(continued?.workout.name).toBe(workout.name)
  expect(continued?.workout.blocks).toMatchObject([{ exerciseId: 'straddle-planche', target: planned.target, sets: planned.sets }])
})

it('restores personal plans from backups, merges independently and keeps deletion over a stale tab', () => {
  const base = athlete()
  const save = (id: string) => reducer(base, { type: 'SET_SKILL_ROUTINE', id, routine: sample })
  const merged = mergeExternalState(save('first'), normalizeState(save('second')))
  expect(Object.keys(merged.skillRoutines!).sort()).toEqual(['first', 'second'])
  const removed = reducer(merged, { type: 'SET_SKILL_ROUTINE', id: 'first' })
  expect(mergeExternalState(normalizeState(removed), merged).skillRoutines).toEqual({ second: sample })
  for (const patch of [{ exerciseId: 'toString' }, { target: -1 }, { sets: 1.5 }, { restSec: 1201 }]) {
    expect(readSkillRoutine({ ...sample, items: [{ ...sample.items[0], ...patch }] })).toBeUndefined()
  }
  const sanitized = readSkillRoutine({ ...sample, items: [{ ...sample.items[0], role: 'attempt', retest: true }] })
  expect(sanitized?.items).toEqual([sample.items[0]])
})

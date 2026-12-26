// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppState, Session, StepId, TrainingSurface, Workout } from '../types'
import { initialState, StoreProvider } from '../lib/store'
import { STEPS, STEP_BY_ID } from '../data/progressions'
import { SessionPlayer, SkillWorkoutGate } from './SessionPlayer'
import { loadDraft, saveDraft } from '../lib/draft'
import { peekNextBlock } from '../lib/plan/nextBlock'
import { resumeSkillWorkout } from '../lib/resumeSkillWorkout'
import { makeAthlete } from '../lib/plan/wholeAthleteLoop'
import { skillView } from '../lib/skills'
import { readSignals } from '../lib/signals'
import { buildPlan } from '../lib/coach'
import { finalizeWorkoutWithPlan } from '../data/workouts'
import { barMet, cameraFreePractice, qualifyingProgress } from '../lib/progression'
import { addDays } from '../lib/time'
import { atPlanPlace, skillWorkoutSurface } from '../lib/plan/trainingPlace'
import { writeTodayChoice } from '../lib/plan/todayChoice'
import { Path } from './Path'

/**
 * What the athlete hears during a hold, driven through the real player on a
 * fake clock. Found by an independent review: a banked call lands on
 * held = target + allowance, and when that is a multiple of five the spoken
 * count in the same tick cancelled "Target"; and a minimum dose's short
 * next-shape holds were banked like a bar.
 */

const spoken: { word: string; at: number }[] = []
let t0 = 0
vi.mock('../lib/audio', () => ({
  sfx: new Proxy({}, { get: () => () => {} }),
  speak: (word: string) => spoken.push({ word, at: (Date.now() - t0) / 1000 }),
  buzz: () => {},
  configureAudio: () => {},
}))
vi.mock('../lib/confetti', () => ({ confetti: () => {} }))

function seed(stepId: StepId, walkBackSec?: number): AppState {
  const base = initialState()
  return {
    ...base,
    settings: { ...base.settings, ...(walkBackSec !== undefined ? { walkBackSec } : {}) },
    onboarded: true,
    stepId,
    baseStepId: stepId,
    unlocked: STEPS.filter((s) => s.order <= STEP_BY_ID[stepId].order).map((s) => s.id),
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  vi.setSystemTime(Date.UTC(2026, 10, 1, 9))
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  localStorage.clear()
  spoken.length = 0
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

/** Begin the session and its first hold, skipping the lead-in; time 0 = Go. */
function startHold(workout: Workout, stepId: StepId, walkBackSec?: number) {
  const state = seed(stepId, walkBackSec)
  if (workout.skills?.includes('frontlever')) state.profile.equipment.push('pullup-bar')
  localStorage.setItem('planchelab.v1', JSON.stringify(state))
  render(
    <StoreProvider>
      <SessionPlayer workout={workout} onExit={() => {}} />
    </StoreProvider>,
  )
  const player = screen.getByRole('dialog', { name: /training session/ })
  const click = (name: RegExp) =>
    act(() => {
      fireEvent.click(within(player).getByRole('button', { name }))
    })
  click(/Begin session/)
  click(/lead-in$/)
  click(/Skip lead-in/)
  t0 = Date.now()
  spoken.length = 0
}

function holdFor(sec: number) {
  for (let i = 0; i < sec * 10; i++) {
    act(() => {
      vi.advanceTimersByTime(100)
    })
  }
}

describe('hand support at the selected venue', () => {
  const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  function athlete(inverse = false) {
    const now = new Date(2026, 10, 27, 12).getTime() // Friday
    vi.setSystemTime(now)
    const state = makeAthlete({ skills: ['planche'], steps: { planche: 'advtuck' }, birthYear: 2010,
      kit: inverse ? ['floor', 'parallettes'] : ['floor'], active: 'home', prefs: { placeByDay: [null, null, null, null, null, 'gym', null] } })
    state.profile.preferredSurface = inverse ? 'parallettes' : 'floor'
    const school = state.gym!.locations.find((p) => p.id === 'gym')!
    school.name = 'School weights'
    school.equipment = inverse ? ['floor'] : ['floor', 'parallettes']
    for (const [surface, value, ago] of [['floor', 4, 10], ['parallettes', 15, 6]] as const) {
      const at = addDays(now, -ago)
      state.sessions.push({ id: surface, startedAt: at, endedAt: at + 300_000, stepId: 'advtuck', workoutName: 'Planche', workoutKind: 'auto',
        sets: [1, 2, 3].map((n) => ({ exerciseId: 'adv-tuck-planche', kind: 'hold', section: 'main', target: 3,
          value, surface, at: at + n * 40_000, endReason: 'effort' })) })
    }
    localStorage.setItem('planchelab.v1', JSON.stringify(state))
    return state
  }
  it('takes a school form check from support selection through an interrupted first hold, reload, and a correctly attributed save', () => {
    const state = athlete()
    const now = Date.now()
    const request = atPlanPlace(state, { source: 'test', stepId: 'advtuck', skills: ['planche'] }, undefined, now)
    expect(request).toMatchObject({ placeId: 'gym', kit: ['floor', 'parallettes'] })
    const form = (support: TrainingSurface) => finalizeWorkoutWithPlan(state, { ...request, surface: support }, undefined, now).workout
    const floor = form('floor').blocks.find((b) => b.role === 'skill')!
    const bars = form('parallettes').blocks.find((b) => b.role === 'skill')!
    expect(floor.target.kind === 'hold' && bars.target.kind === 'hold' && bars.target.sec > floor.target.sec).toBe(true)
    const workout = finalizeWorkoutWithPlan(state, request, undefined, now).workout
    expect(workout.id).toBe('form-check-advtuck')
    render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} /></StoreProvider>)
    expect(screen.getByText('Hand support at School weights')).toBeTruthy()
    click('Begin session')
    for (let i = 0; i < workout.blocks.findIndex((b) => b.role === 'skill'); i++) click('Skip exercise')
    expect(screen.getByRole('button', { name: 'Floor' }).getAttribute('aria-pressed')).toBe('true')
    click('Parallettes')
    expect(screen.getByRole('button', { name: 'Parallettes' }).getAttribute('aria-pressed')).toBe('true')
    click(/lead-in$/)
    click('Skip lead-in')
    act(() => vi.advanceTimersByTime(6000))
    act(() => window.dispatchEvent(new Event('pagehide')))
    const draft = loadDraft()!
    expect(draft).toMatchObject({ surface: 'parallettes', wasHolding: true, logs: [], workout: { request: { surface: 'parallettes', placeId: 'gym' } } })
    expect(draft.workout.blocks[draft.blockIndex].target).toEqual(bars.target)
    cleanup()
    render(<StoreProvider><SessionPlayer workout={draft.workout} resumeFrom={draft} onExit={() => {}} /></StoreProvider>)
    expect((screen.getByRole('button', { name: 'Floor' }) as HTMLButtonElement).disabled).toBe(true)
    click(/^Log [\d.]+s$/)
    if (!screen.queryByRole('button', { name: 'Save session' })) { click('Exit session'); click(/Finish early/) }
    click('Save session')
    const saved = JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState
    const visit = saved.sessions.find((session) => session.id === draft.sessionId)!
    expect(visit).toMatchObject({ placeId: 'gym', sets: [{ exerciseId: 'adv-tuck-planche', surface: 'parallettes',
      target: bars.target.kind === 'hold' ? bars.target.sec : 0, timing: { method: 'interrupted' } }] })
    expect(saved.profile).toMatchObject({ preferredSurface: 'floor', equipment: ['floor'] })
    expect(skillWorkoutSurface(saved, request, Date.now())).toBe('parallettes')
  })

  it('keeps a floor-only venue on the floor, including when continuing saved parallette rounds from home', () => {
    const state = athlete(true)
    const now = Date.now()
    const request = atPlanPlace(state, { source: 'auto', skills: ['planche'] }, 'gym', now)
    expect(request.kit).toEqual(['floor'])
    const workout = finalizeWorkoutWithPlan(state, request, undefined, now).workout
    render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} /></StoreProvider>)
    expect(screen.queryByRole('button', { name: 'Parallettes' })).toBeNull()
    expect(screen.getByText('Hand support at School weights').parentElement?.textContent).toContain('Floor')
    const schoolTarget = workout.blocks.find((b) => b.role === 'skill' && b.exerciseId === 'adv-tuck-planche')!.target
    const at = now - 60_000
    state.sessions.push({ id: 'unfinished', startedAt: at - 600_000, endedAt: at, savedAt: at, stepId: 'advtuck',
      placeId: 'home', workoutKind: 'auto', workoutName: 'At home', completion: 'partial', sets: [
        { exerciseId: 'adv-tuck-planche', kind: 'hold', section: 'main', target: 9, value: 9, surface: 'parallettes', at }],
      remaining: { placeId: 'home', surface: 'parallettes', skills: ['planche'], blocks: [
        { exerciseId: 'adv-tuck-planche', role: 'skill', section: 'main', sets: 2, target: { kind: 'hold', sec: 9 }, restSec: 90 }] } })
    writeTodayChoice({ placeId: 'home' }, now)
    const same = resumeSkillWorkout(state, 'unfinished', undefined, now)!.workout
    expect(same.request?.surface).toBe('parallettes')
    expect(same.blocks[0].target).toEqual({ kind: 'hold', sec: 9 })
    writeTodayChoice({ placeId: 'gym' }, now)
    const moved = resumeSkillWorkout(state, 'unfinished', undefined, now)!.workout
    expect(moved.request).toMatchObject({ placeId: 'gym', surface: 'floor' })
    expect(moved.blocks[0].target).toEqual(schoolTarget)
    expect(state.sessions.at(-1)!.sets[0].surface).toBe('parallettes')
  })
})

it('lets only the active tab save a restored hold, preserving its id and its unfinished rounds', () => {
  const workout: Workout = { id: 'wall', name: 'Wall practice', focus: '', minutes: 15, kind: 'auto', skills: ['handstand'],
    blocks: [{ exerciseId: 'wall-handstand', section: 'main', role: 'skill', sets: 3, target: { kind: 'hold', sec: 20 }, restSec: 45 }] }
  const at = Date.now() - 60_000
  localStorage.setItem('planchelab.v1', JSON.stringify(seed('foundations')))
  saveDraft({ workout, startedAt: at, phase: 'summary', endedAt: at + 30_000, finishedEarly: true, wasHolding: false,
    holdElapsed: 0, restEndsAt: null, blockIndex: 0, setIndex: 1,
    logs: [{ exerciseId: 'wall-handstand', kind: 'hold', section: 'main', target: 20, value: 20.7, at: at + 22_000 }] })
  const oldDraft = loadDraft()!
  const closeFirst = vi.fn()
  const first = render(<StoreProvider><SkillWorkoutGate workout={workout} resumeFrom={oldDraft} onExit={closeFirst} /></StoreProvider>)
  const originalSave = screen.getByRole('button', { name: 'Save session' })
  const id = loadDraft()!.sessionId
  expect(id).toBeTruthy()
  render(<StoreProvider><SkillWorkoutGate workout={workout} resumeFrom={loadDraft()} onExit={vi.fn()} /></StoreProvider>)
  expect(screen.getByRole('dialog', { name: 'Workout open in another tab' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Continue in this tab' }))
  fireEvent.click(originalSave)
  expect(JSON.parse(localStorage.getItem('planchelab.v1')!).sessions).toHaveLength(0)
  const key = 'planchelab.skillWriter'
  fireEvent(window, new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }))
  expect(closeFirst).toHaveBeenCalledOnce()
  first.unmount()
  fireEvent.click(screen.getByRole('button', { name: 'Save session' }))
  const history: AppState['sessions'] = JSON.parse(localStorage.getItem('planchelab.v1')!).sessions
  expect(history).toHaveLength(1)
  expect(history[0]).toMatchObject({ id, sets: oldDraft.logs, completion: 'partial', remaining: { blocks: [{ sets: 2 }] } })
  expect(loadDraft()).toBeNull()
})

it.each([false, true])('stops a front lever session after a joint report, including across reload (corrected: %s)', (corrected) => {
  const workout: Workout = {
    id: 'lever', name: 'Front lever', focus: '', minutes: 10, kind: 'auto', skills: ['frontlever'],
    blocks: [{ exerciseId: 'tuck-front-lever', sets: 3, target: { kind: 'hold', sec: 5 }, restSec: 60, section: 'main', role: 'skill' }],
    request: { source: 'auto', gymAfter: { focus: 'upper', minutes: 25, avoidJoints: [], musclesOff: [], volumeFactor: 1 } },
  }
  const button = (name: string | RegExp) => screen.getByRole('button', { name })
  startHold(workout, 'foundations')
  holdFor(11.2)
  fireEvent.click(button('Stop hold'))
  fireEvent.click(button('Clean'))
  expect(screen.getByText('raised')).toBeTruthy()
  fireEvent.click(button('Pain or discomfort?'))
  fireEvent.click(button('Pain'))
  fireEvent.click(button('Shoulder'))
  fireEvent.click(button('Wrist'))
  act(() => { vi.advanceTimersByTime(65_000) })
  fireEvent.click(button('Record it'))
  expect(screen.getByRole('heading', { name: 'Training stopped' })).toBeTruthy()
  expect(screen.queryByText('raised')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Skip rest' })).toBeNull()
  const draft = loadDraft()!
  expect(draft.logs).toHaveLength(1)
  expect(draft.logs[0]).toMatchObject({ value: 8.9, target: 5, form: { rating: 'clean' } })
  cleanup()
  render(<StoreProvider><SessionPlayer workout={workout} resumeFrom={draft} onExit={() => {}} /></StoreProvider>)
  fireEvent.keyDown(window, { key: 's' })
  fireEvent.keyDown(window, { code: 'Space' })
  expect(screen.getByText(/Pain \(shoulder, wrist\) recorded/i)).toBeTruthy()
  if (corrected) {
    fireEvent.click(button(/Undo — I tapped/))
    expect(screen.queryByRole('heading', { name: 'Training stopped' })).toBeNull()
    expect(button(/lead-in$/)).toBeTruthy()
    expect(loadDraft()!.logs).toEqual(draft.logs)
    expect(loadDraft()!.attemptReport).toBeUndefined()
  } else {
    fireEvent.click(button('Save session'))
    const state: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    expect(state.sessions).toHaveLength(1)
    expect(state.sessions[0]).toMatchObject({ completion: 'partial', sets: draft.logs })
    expect(state.sessions[0].remaining).toBeUndefined()
    expect(state.symptoms?.at(-1)).toMatchObject({ joints: 'pain', regions: ['shoulder', 'wrist'] })
    expect(peekNextBlock(Date.now())).toBeNull()
  }
})

describe('what the athlete hears during a hold', () => {
  const interruptedFlag: Workout = { id: 'short-flag', name: 'Short flag practice', focus: '', minutes: 10, kind: 'auto', skills: ['flag'],
    blocks: [{ exerciseId: 'tuck-flag', section: 'main', role: 'skill', sets: 4, target: { kind: 'hold', sec: 3 }, firstSide: 'right', restSec: 30 }] }
  function foreground(visible: boolean) {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: visible ? 'visible' : 'hidden' })
    act(() => document.dispatchEvent(new Event('visibilitychange')))
  }
  const click = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }))

  it('carries an odd set into the next independently scheduled flag visit through the actual player and Save', () => {
    const start = makeAthlete({ skills: ['flag'], steps: { flag: 'flag-tuck' }, birthYear: 2010, kit: ['floor', 'pole'], active: 'home' })
    localStorage.setItem('planchelab.v1', JSON.stringify(start))
    const request = { source: 'auto' as const, skills: ['flag' as const], minutes: 35 }
    const { workout } = finalizeWorkoutWithPlan(start, request, undefined, Date.now())
    const keyIndex = workout.blocks.findIndex((b) => b.exerciseId === 'tuck-flag' && b.section === 'main' && b.role === 'skill')
    expect(keyIndex).toBeGreaterThanOrEqual(0)
    const ui = render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} /></StoreProvider>)
    click(/Begin session/)
    for (let i = 0; i < keyIndex; i++) click('Skip exercise')
    for (const side of ['Left', 'Right', 'Left']) {
      expect(screen.getByText(`${side} side`, { exact: true })).toBeTruthy()
      click(/lead-in$/)
      click('Skip lead-in')
      act(() => vi.advanceTimersByTime(8000))
      click('Stop hold')
      click('Skip rest')
      act(() => vi.advanceTimersByTime(100))
    }
    click('Exit session')
    click(/Finish early/)
    click('Save session')
    const saved: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    expect(saved.sessions[0].sets.map((s) => s.side)).toEqual(['left', 'right', 'left'])
    expect(saved.sessions[0].remaining?.blocks.find((b) => b.exerciseId === 'tuck-flag')?.firstSide).toBe('right')
    ui.unmount()
    vi.setSystemTime(addDays(Date.now(), 4))
    const next = finalizeWorkoutWithPlan(saved, request, undefined, Date.now())
    expect(next.workout.continuation).toBeUndefined()
    const idx = next.workout.blocks.findIndex((b) => b.exerciseId === 'tuck-flag' && b.section === 'main' && b.role === 'skill')
    expect(next.workout.blocks[idx].firstSide).toBe('right')
    render(<StoreProvider><SessionPlayer workout={next.workout} onExit={() => {}} /></StoreProvider>)
    click(/Begin session/)
    for (let i = 0; i < idx; i++) click('Skip exercise')
    expect(screen.getByText('Right side', { exact: true })).toBeTruthy()
    expect(screen.getByText('fewer recent rounds on this side')).toBeTruthy()
  })

  it('takes a self-rated hold from training to the next-step self-assessment without inventing filmed progress', () => {
    const athlete = seed('foundations', 1)
    const old = addDays(Date.now(), -4)
    athlete.sessions = [{ id: 'first-self-check', startedAt: old, endedAt: old + 300_000, stepId: 'foundations',
      workoutKind: 'auto', workoutName: 'Foundations', sets: [{ exerciseId: 'ppp-hold', kind: 'hold', section: 'main',
        value: 31, target: 30, at: old + 90_000, form: { rating: 'clean', confirmed: true } }] }]
    localStorage.setItem('planchelab.v1', JSON.stringify(athlete))
    const onViewPractice = vi.fn()
    const workout: Workout = { id: 'two-planks', name: 'Foundations', focus: '', minutes: 10, kind: 'auto', skills: ['planche'],
      blocks: [{ exerciseId: 'ppp-hold', section: 'main', role: 'skill', sets: 2, target: { kind: 'hold', sec: 30 }, restSec: 60 }] }
    const player = render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} onViewPractice={onViewPractice} /></StoreProvider>)
    click(/Begin session/)
    expect(screen.getByText(/After the hold, rate the shape you kept/)).toBeTruthy()
    click(/lead-in$/)
    click('Skip lead-in')
    act(() => vi.advanceTimersByTime(38_000))
    click('Stop hold')
    fireEvent.click(screen.getByText('Check my form without filming'))
    expect(screen.getByText('Ribs down, glutes squeezed, body one straight line')).toBeTruthy()
    click('Clean')
    expect(screen.getByText(/Your Clean rating is saved as self-rated practice/)).toBeTruthy()
    click('Check my form without filming')
    act(() => vi.advanceTimersByTime(65_000))
    expect(screen.getByText('Rest over — finish reviewing to continue')).toBeTruthy()
    click('Check my form without filming')
    click('Exit session')
    click(/Finish early/)
    click('Save session')
    click(/View Planche practice on Path/i)
    expect(onViewPractice).toHaveBeenCalledWith('planche')
    const saved: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    expect(cameraFreePractice(saved, 'foundations', Date.now())).toMatchObject({ sets: 2, days: 2 })
    expect(saved.stepId).toBe('foundations')
    player.unmount()
    render(<StoreProvider><Path startWorkout={() => {}} initialSkill="planche" /></StoreProvider>)
    const practice = screen.getByRole('region', { name: 'Practice without filming' })
    expect(within(practice).getByText(/2 of 2 separate practice days at 30s rated Clean by you/)).toBeTruthy()
    click('Review Planche Lean readiness')
    click('Skip ahead to Planche Lean')
    click('I understand')
    expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('checkbox', { name: /I can already enter and leave Planche Lean in control/ }))
    click('Continue')
    click(/Yes — move me to Planche Lean/)
    const placed: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    expect(placed.stepId).toBe('lean')
    expect(qualifyingProgress(placed, 'foundations').value).toBe(0)
    expect(barMet(placed, 'foundations')).toBe(false)
    expect(placed.achievements).toEqual(saved.achievements)
    const next = finalizeWorkoutWithPlan(placed, { source: 'auto', skills: ['planche'], minutes: 35 }, undefined, addDays(Date.now(), 4))
    expect(next.workout.blocks.some((b) => b.exerciseId === 'planche-lean' && b.section === 'main')).toBe(true)
  })

  it.each(['pain', 'missing pole'] as const)('keeps a teen’s self-check visible without proposing a harder flag during %s', (limit) => {
    const flag = 'flag-tuck'
    const athlete = makeAthlete({ skills: ['flag'], steps: { flag }, birthYear: 2010, kit: limit === 'pain' ? ['floor', 'pole'] : ['floor'], active: 'home' })
    athlete.sessions = [-8, -4].map((d) => {
      const at = addDays(Date.now(), d)
      return { id: String(at), startedAt: at, endedAt: at + 90_000, stepId: 'foundations', workoutKind: 'auto', workoutName: 'Flag practice',
        skills: { flag: { stepId: flag } }, sets: (['left', 'right'] as const).map((side, i) => ({ exerciseId: 'tuck-flag', kind: 'hold',
          section: 'main', value: STEP_BY_ID[flag].unlockSec, target: STEP_BY_ID[flag].unlockSec, side, at: at + i * 60_000, form: { rating: 'clean', confirmed: true } })) }
    })
    if (limit === 'pain') athlete.symptoms = [{ id: 'shoulder-pain', at: Date.now() - 60_000, joints: 'pain', source: 'manual', regions: ['shoulder'] }]
    localStorage.setItem('planchelab.v1', JSON.stringify(athlete))
    render(<StoreProvider><Path startWorkout={() => {}} initialSkill="flag" /></StoreProvider>)
    const card = within(screen.getByRole('region', { name: 'Practice without filming' }))
    expect(card.getByText(/2 of 2 separate practice days.*on both sides rated Clean by you/)).toBeTruthy()
    expect(card.queryByRole('button', { name: /readiness/ })).toBeNull()
    expect(card.getByText(limit === 'pain' ? /coach clears normal training/ : /needs suitable equipment/)).toBeTruthy()
  })

  it('restores a short first hold across midnight, focuses the decision and timestamps the original side on Save', () => {
    vi.setSystemTime(new Date(2026, 9, 31, 23, 59, 30))
    startHold(interruptedFlag, 'tuck', 5)
    holdFor(1.8)
    const stoppedAt = Date.now()
    foreground(false)
    act(() => vi.advanceTimersByTime(120_000))
    foreground(true)
    const interrupted = loadDraft()!
    expect(interrupted).toMatchObject({ interrupted: 0, interruptedRaw: 1.8, interruptedAt: { bi: 0, si: 0, stoppedAt, side: 'right' },
      wasHolding: false, logs: [], pausedMs: 120_000 })
    cleanup()
    render(<StoreProvider><SessionPlayer workout={interrupted.workout} resumeFrom={interrupted} onExit={() => {}} /></StoreProvider>)
    const heading = screen.getByRole('heading', { name: 'Your last hold was interrupted' })
    expect(document.activeElement).toBe(heading)
    expect(document.getElementById(heading.getAttribute('aria-describedby')!)?.textContent).toMatch(/Tuck Flag · right side.*1\.8s/)
    fireEvent.keyDown(heading, { code: 'Space' })
    expect((screen.getByRole('button', { name: /lead-in$/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(loadDraft()?.interrupted).toBe(0)
    click('Exit session')
    click(/Finish early/)
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Your last hold was interrupted' }))
    click('Log 0s')
    click('Save session')
    const [saved] = (JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState).sessions
    expect(saved).toMatchObject({ pausedMs: 120_000, sets: [{ at: stoppedAt, side: 'right', value: 0, raw: 1.8, timing: { method: 'interrupted' } }] })
    expect(saved.remaining?.blocks[0]).toMatchObject({ sets: 3, firstSide: 'left' })
    expect(loadDraft()).toBeNull()
  })

  it('lets an athlete redo a subsecond first hold from a raw pagehide snapshot without adding a set', () => {
    startHold(interruptedFlag, 'tuck', 5)
    holdFor(0.7)
    act(() => window.dispatchEvent(new Event('pagehide')))
    const draft = loadDraft()!
    expect(draft).toMatchObject({ wasHolding: true, holdElapsed: 0.7, logs: [] })
    cleanup()
    render(<StoreProvider><SessionPlayer workout={draft.workout} resumeFrom={draft} onExit={() => {}} /></StoreProvider>)
    expect(screen.getByRole('button', { name: 'Log 0s' })).toBeTruthy()
    click('Redo the set')
    expect(screen.getByText('Right side', { exact: true })).toBeTruthy()
    expect((screen.getByRole('button', { name: /lead-in$/ }) as HTMLButtonElement).disabled).toBe(false)
    expect(loadDraft()).toBeNull()
    expect((JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState).sessions).toHaveLength(0)
  })

  it('keeps the completed right hold, then logs a recovered left hold at its own stop time', () => {
    startHold(interruptedFlag, 'tuck', 5)
    holdFor(8)
    click('Stop hold')
    click('Skip rest')
    act(() => vi.advanceTimersByTime(100))
    click(/lead-in$/)
    click('Skip lead-in')
    holdFor(3.2)
    const stoppedAt = Date.now()
    foreground(false)
    act(() => vi.advanceTimersByTime(120_000))
    const draft = loadDraft()!
    cleanup()
    foreground(true)
    render(<StoreProvider><SessionPlayer workout={draft.workout} resumeFrom={draft} onExit={() => {}} /></StoreProvider>)
    click(/^Log 0.9s$/)
    click('Exit session')
    click(/Finish early/)
    click('Save session')
    const [saved] = (JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState).sessions
    expect(saved).toMatchObject({ pausedMs: 120_000, sets: [
      { side: 'right', value: 5.7, timing: { method: 'stopwatch' } },
      { side: 'left', at: stoppedAt, raw: 3.2, value: 0.9, timing: { method: 'interrupted' } },
    ] })
    expect(saved.remaining?.blocks[0]).toMatchObject({ sets: 2, firstSide: 'right' })
  })

  it('uses the original pause time for an older interrupted draft and lets the athlete explicitly leave the hold out', () => {
    const pausedAt = Date.now() - 120_000
    saveDraft({ sessionId: 'legacy-short-flag', workout: interruptedFlag, startedAt: pausedAt - 8000, pausedAt,
      blockIndex: 0, setIndex: 1, logs: [{ exerciseId: 'tuck-flag', section: 'main', kind: 'hold', target: 3, value: 3, side: 'right', at: pausedAt - 5000 }],
      wasHolding: false, holdElapsed: 0, restEndsAt: null, phase: 'ready', interrupted: 0, interruptedRaw: 1.1, interruptedAt: { bi: 0, si: 1 } })
    const legacy = loadDraft()!
    render(<StoreProvider><SessionPlayer workout={legacy.workout} resumeFrom={legacy} onExit={() => {}} /></StoreProvider>)
    expect(loadDraft()?.interruptedAt?.stoppedAt).toBe(pausedAt)
    click('Exit session')
    click(/Finish early/)
    expect((screen.getByRole('button', { name: 'Save session' }) as HTMLButtonElement).disabled).toBe(true)
    click('Leave it out')
    click('Save session')
    const [saved] = (JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState).sessions
    expect(saved.sets.map((set) => set.side)).toEqual(['right'])
    expect(saved.remaining?.blocks[0]).toMatchObject({ sets: 3, firstSide: 'left' })
  })

  it('uses the first side for this exercise in a legacy mixed workout and saves the actual side', () => {
    const athlete = makeAthlete({ skills: ['flag', 'frontlever'], steps: { flag: 'flag-tuck', frontlever: 'fl-oneleg' },
      kit: ['floor', 'pole', 'pullup-bar'], active: 'home' })
    const lever = STEP_BY_ID['fl-oneleg'].keyExerciseId
    const earlier = (id: string, values: number[], days: number): Session => {
      const at = Date.now() - days * 86_400_000
      return { id, startedAt: at, endedAt: at + 1_000_000, workoutName: 'Skill practice', workoutKind: 'auto', stepId: 'foundations',
        skills: { flag: { stepId: 'flag-tuck' }, frontlever: { stepId: 'fl-oneleg' } },
        sets: values.map((value, i) => ({ at: at + i * 60_000, value, target: 12, exerciseId: id, kind: 'hold',
          section: 'main', side: i % 2 ? 'right' : 'left', endReason: 'effort' })) }
    }
    athlete.sessions = [earlier('tuck-flag', [4, 10, 4, 10, 4, 10], 9), earlier(lever, [9, 3, 9, 3], 5)]
    localStorage.setItem('planchelab.v1', JSON.stringify(athlete))
    const workout: Workout = { id: 'earlier-mixed-draft', name: 'Lever and flag', focus: '', minutes: 15, kind: 'auto', skills: ['frontlever', 'flag'],
      blocks: [lever, 'tuck-flag'].map((exerciseId) => ({ exerciseId, section: 'main', role: 'skill', sets: 2, target: { kind: 'hold', sec: 5 }, restSec: 45 })) }
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} /></StoreProvider>)
    click(/Begin session/)
    expect(screen.getByText('Right side', { exact: true })).toBeTruthy()
    expect(screen.getByText('shorter holds on this side')).toBeTruthy()
    click(/lead-in$/)
    click('Skip lead-in')
    holdFor(5.8)
    click('Stop hold')
    click('Skip rest')
    act(() => { vi.advanceTimersByTime(100) })
    expect(screen.getByText('Left side', { exact: true })).toBeTruthy()
    click('Exit session')
    click(/Finish early/)
    click('Save session')
    const saved: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    const last = saved.sessions.find((s) => s.workoutName === workout.name)!
    expect(last.sets[0].side).toBe('right')
    expect(last.remaining?.blocks.map((b) => [b.exerciseId, b.firstSide])).toEqual([[lever, 'left'], ['tuck-flag', 'left']])
  })

  it('preserves explicit skips and distinguishes one logged flag pair from eight prescribed rounds after a reload', () => {
    const athlete = makeAthlete({ skills: ['flag'], steps: { flag: 'flag-tuck' }, kit: ['floor', 'pole'], active: 'home' })
    localStorage.setItem('planchelab.v1', JSON.stringify(athlete))
    const workout: Workout = { id: 'flag-opener', name: 'Flag practice', focus: '', minutes: 25, kind: 'auto', skills: ['flag'], blocks: [
      { exerciseId: 'wrist-circles', section: 'warmup', sets: 1, target: { kind: 'reps', reps: 10 }, restSec: 15 },
      { exerciseId: 'tuck-flag', section: 'main', role: 'skill', sets: 8, firstSide: 'left', target: { kind: 'hold', sec: 3 }, restSec: 45 },
    ] }
    const click = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }))
    const ui = render(<StoreProvider><SessionPlayer workout={workout} onExit={() => {}} /></StoreProvider>)
    click(/Begin session/)
    click('Skip exercise')
    const draft = loadDraft()!
    expect(draft.skippedByBlock).toEqual({ 0: 1 })
    ui.unmount()
    render(<StoreProvider><SessionPlayer workout={workout} resumeFrom={draft} onExit={() => {}} /></StoreProvider>)
    for (const side of ['Left', 'Right']) {
      expect(screen.queryByText(/side best/i)).toBeNull()
      click(/lead-in$/)
      click('Skip lead-in')
      holdFor(side === 'Left' ? 10 : 8)
      click('Stop hold')
      click('Skip rest')
      act(() => { vi.advanceTimersByTime(100) })
    }
    expect(screen.getByText(/Left side best/i)).toBeTruthy()
    click('Exit session')
    click(/Finish early/)
    click('Save session')
    const saved: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    expect(saved.sessions[0]).toMatchObject({ skippedRounds: 1, plannedMainRounds: { 'tuck-flag': 8 }, completion: 'partial' })
    expect(saved.sessions[0].remaining?.blocks.map((b) => [b.exerciseId, b.sets, b.firstSide])).toEqual([['tuck-flag', 6, 'left']])
    const flag = skillView(saved, 'flag')
    const next = Date.now() + 3 * 86_400_000
    expect(readSignals(flag, next).partialMainDose).toEqual({ completed: 2, planned: 8 })
    const plan = buildPlan(flag, next)
    expect(plan.decisions.map((d) => d.text).join(' ')).toMatch(/2 of 8 planned/)
    expect(plan.decisions.map((d) => d.text).join(' ')).not.toMatch(/hit nearly every set/)
    expect(['volume', 'density', 'intensity']).not.toContain(plan.strategy)
  })
  it('resumes the eased target displayed before saving early', () => {
    const workout: Workout = { id: 'hangs', name: 'Active hangs', focus: '', minutes: 15, kind: 'auto', skills: ['frontlever'],
      blocks: [{ exerciseId: 'active-hang', sets: 4, target: { kind: 'hold', sec: 15 }, section: 'main', restSec: 60, role: 'skill' }] }
    startHold(workout, 'foundations')
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    holdFor(5.9)
    click('Stop hold')
    click('Skip rest')
    act(() => { vi.advanceTimersByTime(100) })
    click(/lead-in$/)
    click('Skip lead-in')
    holdFor(4.5)
    click('Stop hold')
    expect(screen.getByText('eased')).toBeTruthy()
    const target = Number(screen.getByText('eased').previousElementSibling?.textContent?.replace('s', ''))
    expect(target).toBeGreaterThan(0)
    expect(target).toBeLessThan(15)
    click('Exit session')
    click(/Finish early/)
    click('Save session')
    const state: AppState = JSON.parse(localStorage.getItem('planchelab.v1')!)
    expect(state.sessions[0].remaining?.blocks[0]).toMatchObject({ sets: 2, target: { kind: 'hold', sec: target } })
    expect(resumeSkillWorkout(state, state.sessions[0].id, undefined, Date.now())?.workout.blocks[0].target).toEqual({ kind: 'hold', sec: target })
  })
  it('keeps "Target" when the banked call lands on a five-second count', () => {
    // A 20s unlock attempt with the phone across the room: the call is at 25s
    // held, the same tick as the "25" count.
    startHold(
      {
        id: 'attempt',
        name: 'Attempt',
        focus: '',
        minutes: 5,
        kind: 'auto',
        blocks: [
          { exerciseId: 'tuck-planche', sets: 1, target: { kind: 'hold', sec: 20 }, restSec: 180, section: 'main', role: 'attempt' },
        ],
      },
      'tuck',
    )
    holdFor(26)
    const words = spoken.map((s) => s.word)
    expect(words).toContain('Target')
    // Nothing spoken after the call in that second, so nothing cut it off.
    const call = spoken.find((s) => s.word === 'Target')!
    expect(call.at).toBeGreaterThanOrEqual(25)
    expect(spoken.filter((s) => s.at >= call.at && s.word !== 'Target')).toEqual([])
  })

  it('keeps "Target" when a measured walk lands the call just before a count', () => {
    // A 4.6s measured walk: the call at 24.6s, the "25" count 0.4s later.
    startHold(
      {
        id: 'attempt',
        name: 'Attempt',
        focus: '',
        minutes: 5,
        kind: 'auto',
        blocks: [
          { exerciseId: 'tuck-planche', sets: 1, target: { kind: 'hold', sec: 20 }, restSec: 180, section: 'main', role: 'attempt' },
        ],
      },
      'tuck',
      4.6,
    )
    holdFor(27)
    const call = spoken.find((s) => s.word === 'Target')!
    expect(call).toBeDefined()
    expect(call.at).toBeLessThan(25)
    expect(spoken.filter((s) => s.at > call.at && s.at < call.at + 1.5)).toEqual([])
  })

  it('calls a minimum dose’s short next-shape hold at its own target, not a banked one', () => {
    startHold(
      {
        id: 'micro',
        name: 'Minimum dose',
        focus: '',
        minutes: 5,
        kind: 'micro',
        blocks: [
          { exerciseId: 'frog-stand', sets: 1, target: { kind: 'hold', sec: 3 }, restSec: 40, section: 'main', role: 'bridge' },
        ],
      },
      'lean',
    )
    holdFor(9)
    const call = spoken.find((s) => s.word === 'Target')
    expect(call).toBeDefined()
    expect(call!.at).toBeLessThan(4)
  })
})

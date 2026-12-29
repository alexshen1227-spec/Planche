// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import RoutineLibrary from '../components/RoutineLibrary'
import { GymSetTimer } from '../components/gym/GymSetTimer'
import { finalizeWorkout } from '../data/workouts'
import { resumePartial, sessionFromDraft } from '../lib/gym/draft'
import { liftMinutes, personalDraftItems, personalGymPlan, personalPreset } from '../lib/gym/personalPlan'
import { continueGymSession, sanitizeGym } from '../lib/gym/state'
import { gymDurationSec, historyEntries, progressTotals } from '../lib/progressTotals'
import { nextTimeLines } from '../lib/gym/sessionLines'
import { resumeSkillWorkout } from '../lib/resumeSkillWorkout'
import { entryLoad } from '../lib/gym/units'
import { movePersonalLifts, peekNextBlock, rememberNextBlock } from '../lib/plan/nextBlock'
import { dayStage, pendingRoutineOpener } from '../lib/plan/screens'
import { GYM_PLACE, makeAthlete } from '../lib/plan/wholeAthleteLoop'
import { readSkillRoutine } from '../lib/skillRoutine'
import { countsSkillDay, readSkillRemainder, remainingSkillWork } from '../lib/skillSession'
import { STORAGE_KEY } from '../lib/storageKeys'
import { StoreProvider } from '../lib/store'
import type { AppState, SkillRoutine } from '../types'

const now = new Date(2026, 11, 24, 12).getTime()
const athlete = () => {
  const state = makeAthlete({ skills: ['planche'], steps: { planche: 'straddle' }, birthYear: 2010,
    kit: ['floor', 'parallettes', 'pullup-bar'] })
  state.settings.recordForm = state.settings.warmup = false
  return state
}
const row = { exerciseId: 'db-row', sets: 2, target: 9, restSec: 80, kg: 8.5 }
const mixed: SkillRoutine = { name: 'Back day', warmup: false, placeId: 'gym',
  items: [{ exerciseId: 'pullup', sets: 2, target: 3, restSec: 110 }],
  lifts: [row, { exerciseId: 'db-curl', sets: 3, target: 10, restSec: 60, kg: 5 }] }
const stored = () => (JSON.parse(localStorage.getItem(STORAGE_KEY)!) as AppState).skillRoutines!
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const change = (name: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const mount = () => {
  const startWorkout = vi.fn()
  const startGym = vi.fn()
  render(<StoreProvider><RoutineLibrary startWorkout={startWorkout} startGym={startGym} showGym={vi.fn()} /></StoreProvider>)
  return { startWorkout, startGym }
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...athlete(), skillRoutines: { stored: mixed } }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); sessionStorage.clear() })

it('counts both sides in the estimate and fills the shorter timed side only after confirmation', () => {
  expect(liftMinutes([{ exerciseId: 'side-plank', sets: 3, target: 30, restSec: 60 }], 0)).toBe(5)
  vi.useRealTimers()
  vi.useFakeTimers()
  const use = vi.fn()
  render(<GymSetTimer title="Side plank" seconds={30} bothSides onUse={use} onClose={() => {}} />)
  click('Start side 1')
  act(() => vi.advanceTimersByTime(33000))
  click('Start side 2')
  act(() => vi.advanceTimersByTime(20100))
  click('Stop early')
  expect(use).not.toHaveBeenCalled()
  click('Use 17s')
  expect(use).toHaveBeenCalledWith(17)
})

it('creates a gym-only preset, edits a separate copy after reload and deletes only the original', () => {
  mount()
  click('New routine')
  change('Routine name', 'Arms')
  click('Add gym exercise')
  change('Search gym exercises', 'curl')
  click('Dumbbell curl')
  change(/Per dumbbell/, '5.5')
  click('Save routine')
  cleanup()
  const { startGym, startWorkout } = mount()
  click('Copy Arms')
  change('Routine name', 'Arms II')
  click('Save routine')
  click('Edit Arms II')
  change(/Per dumbbell/, '6')
  click('Update routine')
  click('Start Arms')
  click('Start session')
  expect(startWorkout).not.toHaveBeenCalled()
  expect(startGym.mock.calls[0][0].personal).toMatchObject({ name: 'Arms', lifts: [{ exerciseId: 'db-curl', kg: 5.5 }] })
  click('Delete Arms')
  click('Delete routine')
  expect(Object.values(stored()).map((r) => r.name).sort()).toEqual(['Arms II', 'Back day'])
  expect(Object.values(stored()).find((r) => r.name === 'Arms II')?.lifts?.[0].kg).toBe(6)
})

it('keeps a different unfinished editor draft safe when editing through a saved preview', () => {
  mount()
  click('New routine')
  change('Routine name', 'Planche practice')
  click('Close')
  click('Start Back day')
  click('Edit')
  expect(screen.getByText('Replace your unsaved draft?')).toBeTruthy()
  click('Cancel')
  click('Continue editing')
  expect((screen.getByLabelText('Routine name') as HTMLInputElement).value).toBe('Planche practice')
  expect(stored().stored).toEqual(mixed)
})

it.each([0, 1, 6])('scales the editable Back day starter to %i reported pull-ups', (reps) => {
  const state = athlete()
  state.gym!.prefs!.pullupStartingSet = { at: now - 1000, reps }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  mount()
  click('Use Back day template')
  click('Save routine')
  expect(Object.values(stored())[0].items[0]).toMatchObject({
    exerciseId: reps === 0 ? 'partial-pull-up' : 'pullup', sets: reps === 1 ? 1 : 2, target: reps === 6 ? 3 : 1,
  })
})

it('starts calisthenics first and keeps the exact gym prescription through saving an incomplete first block', () => {
  const { startWorkout, startGym } = mount()
  click('Start Back day')
  click('Start session')
  expect(startGym).not.toHaveBeenCalled()
  const request = startWorkout.mock.calls[0][0]
  const workout = finalizeWorkout(athlete(), request, { at: now, joints: 'good', energy: 'ok' }, now)
  const set = { at: now, exerciseId: 'pullup', value: 3, target: 3, kind: 'reps', section: 'strength' } as const
  const remaining = remainingSkillWork(workout, [set], { 0: [now] })
  const reopened = readSkillRemainder(JSON.parse(JSON.stringify(remaining)))
  expect(reopened?.gymAfter?.personal).toEqual({ name: 'Back day', lifts: mixed.lifts })
  const state = athlete()
  state.gym!.locations.push({ ...GYM_PLACE, name: 'Another gym', id: 'second', unit: 'lb' })
  state.sessions = [{ id: 'interrupted', workoutName: mixed.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 90000, endedAt: now, completion: 'partial', sets: [set], remaining: reopened }]
  const resumed = resumeSkillWorkout(state, 'interrupted', undefined, now + 10000, 'second')
  expect(resumed?.workout.request?.gymAfter).toMatchObject({ placeId: 'second', personal: { lifts: mixed.lifts } })
  expect(reopened?.gymAfter?.placeId).toBe('gym')
  state.gym!.sessions.push({ id: 'later', name: 'Another workout', locationId: 'gym', startedAt: now + 12000,
    endedAt: now + 40000, exercises: [{ exerciseId: 'db-curl', sets: [{ at: now + 32000, kg: 5, reps: 8 }] }] })
  const chosen = resumeSkillWorkout(state, 'interrupted', undefined, now + 50000, 'gym')
  expect(chosen?.workout.request?.gymAfter?.personal?.name).toBe('Back day')
  expect(resumeSkillWorkout(state, 'interrupted', undefined, now + 86400000, 'gym')).toBeUndefined()
})

it('rejects invalid or unknown lifts without silently turning a mixed workout into calisthenics', () => {
  for (const patch of [{ sets: 0 }, { target: 1.5 }, { kg: -1 }, { restSec: 1201 }, { exerciseId: 'unknown' }])
    expect(readSkillRoutine({ ...mixed, lifts: [{ ...row, ...patch }] })).toBeUndefined()
  expect(readSkillRoutine({ ...mixed, lifts: {} })).toBeUndefined()
  expect(readSkillRoutine({ ...mixed, lifts: [{ ...row, completed: true }] })?.lifts).toEqual([row])
  expect(readSkillRoutine({ ...mixed, items: [], lifts: [] })).toBeUndefined()
})

it('checks current progression eligibility again before playing a saved routine', () => {
  const state = athlete()
  state.gym!.sessions = [120, 122].map((days) => {
    const startedAt = now - days * 86400000
    const sets = [1, 2, 3].map((i) => ({ at: startedAt + i * 60000, reps: 10, rpe: 6 }))
    return { id: 'visit' + days, name: 'Jumps', locationId: 'gym', startedAt, endedAt: startedAt + 200000,
      exercises: [{ exerciseId: 'pogo-hop', sets }] }
  })
  state.skillRoutines = { jumps: { name: 'Jump day', placeId: 'gym', items: [], warmup: false,
    lifts: [{ exerciseId: 'box-jump', sets: 2, target: 3, restSec: 90 }] } }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  mount()
  click('Start Jump day')
  expect(screen.getByText(/Box jump.*within 12 weeks/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Start session' })).toBeNull()
  click('Edit routine')
  expect(screen.getByLabelText('Change gym exercise 1')).toBeTruthy()
})

it('retains exact sets, local units and rests without adding lifts, and respects equipment and readiness', () => {
  const gym = athlete().gym!
  const p = personalPreset(mixed, 'gym')!
  const place = { ...GYM_PLACE, unit: 'lb' as const }
  const plan = personalGymPlan(p.personal!, gym, place, true, [], [], false, p.warmUpMin, now)
  expect(plan.items.map((i) => [i.exerciseId, i.sets, i.restSec])).toEqual([['db-row', 2, 80], ['db-curl', 3, 60]])
  const draft = personalDraftItems(plan, place, gym)
  expect(draft[0].suggestion?.kg).toBeUndefined()
  expect(draft[0].sets).toEqual(Array(2).fill({ done: false, reps: 9, load: entryLoad(8.5, 'lb'), repsEdited: true, loadEdited: true }))
  expect(personalGymPlan(p.personal!, gym, gym.locations[0], true, [], [], false, 2, now).items).toHaveLength(0)
  expect(personalGymPlan(p.personal!, gym, place, true, [], ['biceps'], false, 2, now).items.map(i => i.exerciseId)).toEqual(['db-row'])
  expect(personalGymPlan(p.personal!, gym, place, true, ['elbows'], [], false, 2, now).items).toHaveLength(0)
  const easy = personalGymPlan(p.personal!, gym, place, true, [], [], true, 2, now)
  expect(easy.items[0].sets).toBe(1)
  expect(easy.items[0].suggestion.kg).toBeUndefined()
  const lighter = personalGymPlan(p.personal!, gym, place, true, [], [], false, 2, now, 0.7)
  expect(lighter.items.map((it) => it.sets)).toEqual([1, 2])
  expect(lighter.items.every((it) => it.plan.targetRpe <= 7)).toBe(true)
  const fresh = personalGymPlan(p.personal!, gym, place, true, [], [], false, 2, now, 1.3)
  expect(fresh.items.map((it) => it.sets)).toEqual([2, 3])
  expect(p.personal!.lifts).toEqual(mixed.lifts)
})

it('matches previous weights to repeated lift blocks only when their sets line up', () => {
  const gym = athlete().gym!
  gym.sessions = [{ id: 'old', name: 'Rows', locationId: 'gym', startedAt: now - 100000, endedAt: now - 50000,
    exercises: [20, 12].map((kg, i) => ({ exerciseId: 'db-row', sets: [{ at: now - 90000 + 10000 * i, kg, reps: 9 }] })) }]
  const plan = personalGymPlan({ name: 'Rows', lifts: [20, 12].map((kg) => ({ ...row, sets: 1, kg })) },
    gym, GYM_PLACE, true, [], [], false, 2, now)
  expect(personalDraftItems(plan, GYM_PLACE, gym).map((item) => item.previous?.[0].load)).toEqual([20, 12])
  plan.items[0].sets = 2
  expect(personalDraftItems(plan, GYM_PLACE, gym).every((item) => !item.previous)).toBe(true)
})

it('shows each row block’s own next-time guidance and never displays a fixed target as a range', () => {
  const lines = nextTimeLines({ id: 'visit', locationId: 'gym', name: 'Back day', startedAt: now - 500000, endedAt: now,
    exercises: [
      { exerciseId: 'db-row', sets: [{ at: now - 400000, reps: 5, warmup: true }] },
      { exerciseId: 'db-row', repRange: [8, 8], sets: [{ at: now - 300000, kg: 16, reps: 8 }] },
      { exerciseId: 'db-row', repRange: [12, 12], sets: [{ at: now - 100000, kg: 10, reps: 12 }] },
    ] }, [], GYM_PLACE, true, now + 2000)
  expect(lines.map((line) => line.logIndex)).toEqual([1, 2])
  expect(lines.map((line) => line.text)).toEqual(['Next time: 16 kg × 8', 'Next time: 10 kg × 12'])
  expect(lines[0].why).not.toContain('add a rep')
})

it('offers the lifts after a custom opener of prep drills without counting this as a skill day', () => {
  const state = athlete()
  state.sessions = [{ id: 'prep', workoutName: mixed.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 90000, endedAt: now - 61000, completion: 'full',
    sets: [{ exerciseId: 'arm-circles', at: now - 65000, value: 10, kind: 'reps', target: 10, section: 'warmup' }] }]
  expect(countsSkillDay(state.sessions[0])).toBe(false)
  rememberNextBlock(personalPreset(mixed, 'gym')!, now - 60000, 'prep')
  expect(dayStage(state, { kind: 'calisthenics' }, now)).toBe('lifts-next')
})

it('preserves the identity of repeated lifts when a partial workout is restored and saved', () => {
  const gym = athlete().gym!
  const plan = personalGymPlan({ name: 'Rows', lifts: [16, 10].map((kg) => ({ ...row, sets: 2, kg })) },
    gym, GYM_PLACE, true, [], [], false, 2, now)
  const items = personalDraftItems(plan, GYM_PLACE, gym)
  items[0].sets[0].done = true
  const first = sessionFromDraft({ id: 'rows', locationId: 'gym', startedAt: now - 100000, name: 'Rows', items }, now)
  const previous = sanitizeGym({ ...gym, sessions: [first] })!.sessions[0]
  const draft = resumePartial(previous, [], GYM_PLACE, now + 3600000)!
  for (const item of draft.items) for (const set of item.sets) set.done = true
  const saved = continueGymSession(previous, sessionFromDraft(draft, now + 3610000))
  expect(gymDurationSec(sanitizeGym({ ...gym, sessions: [saved] })!.sessions[0])).toBe(110)
  expect(saved.exercises.map((e) => e.sets.map((s) => s.kg))).toEqual([[16, 16], [10, 10]])
})

it('keeps deferred lifts after other training, then recognizes the matching gym visit after reload', () => {
  const state = athlete()
  const gym = state.gym!
  state.sessions = [{ id: 'opening', workoutName: mixed.name, workoutKind: 'template', stepId: state.stepId,
    startedAt: now - 3600000, endedAt: now - 3500000, completion: 'full',
    sets: [{ exerciseId: 'pullup', at: now - 3550000, value: 3, kind: 'reps', target: 3, section: 'strength' }] }]
  const preset = { ...personalPreset(mixed, 'gym')!, openerSessionId: 'opening' }
  rememberNextBlock(preset, now - 3500000, 'opening')
  movePersonalLifts('another', 'home', now)
  expect(peekNextBlock(now)).toMatchObject({ placeId: 'gym' })
  movePersonalLifts('opening', 'home', now)
  expect(peekNextBlock(now)).toMatchObject({ placeId: 'home', personal: preset.personal })
  expect(preset.placeId).toBe('gym')
  movePersonalLifts('opening', 'gym', now)
  const unrelated = { id: 'other', name: mixed.name, locationId: 'gym', startedAt: now - 3400000, endedAt: now - 3300000,
    exercises: [{ exerciseId: 'db-row', sets: [{ kg: 10, reps: 8, at: now - 3350000 }] }] }
  gym.sessions.push(unrelated)
  expect(dayStage(state, { kind: 'gym' }, now)).toBe('lifts-next')
  state.sessions.push({ ...state.sessions[0], id: 'partial', workoutName: 'Other work', startedAt: now - 600000,
    endedAt: now - 300000, completion: 'partial', remaining: {
      blocks: [{ exerciseId: 'pushup', sets: 1, target: { kind: 'reps', reps: 6 }, section: 'strength', restSec: 90 }],
    } })
  expect(dayStage(state, { kind: 'gym' }, now)).toBe('skill-partial')
  expect(pendingRoutineOpener(state, now)?.id).toBe('opening')
  state.sessions.pop()
  const plan = personalGymPlan(preset.personal!, gym, GYM_PLACE, true, [], [], false, 2, now)
  const items = personalDraftItems(plan, GYM_PLACE, gym)
  for (const item of items) for (const set of item.sets) { set.done = true; set.at = now - 1000 }
  gym.sessions.push(sessionFromDraft({ id: 'match', openerSessionId: preset.openerSessionId, name: mixed.name,
    startedAt: now - 100000, locationId: 'gym', items }, now))
  state.gym = sanitizeGym(JSON.parse(JSON.stringify(gym)))
  expect(dayStage(state, { kind: 'gym' }, now)).toBe('done')
  expect(pendingRoutineOpener(state, now)).toBeUndefined()
  expect(progressTotals(state)).toMatchObject({ sessions: 2, mixedSessions: 1, skillSets: 1, gymSets: 6, sets: 7 })
  const history = historyEntries(state.sessions, state.gym!.sessions)
  expect(history).toHaveLength(2)
  expect(history[0]).toMatchObject({ id: 'opening', lifts: { id: 'match' } })
  state.sessions = []
  expect(progressTotals(state)).toMatchObject({ sessions: 2, mixedSessions: 0 })
  expect(historyEntries([], state.gym!.sessions)).toHaveLength(2)
})

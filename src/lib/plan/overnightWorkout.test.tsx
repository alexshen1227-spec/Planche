// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TrainingApp from '../../TrainingApp'
import { TrainingHeatmap } from '../../components/charts'
import type { AppState, Session, SetLog } from '../../types'
import { StoreProvider } from '../store'
import { latestPartialToday, loadDraft as loadGymDraft, saveDraft as saveGymDraft, sessionFromDraft } from '../gym/draft'
import { loadDraft as loadSkillDraft } from '../draft'
import { latestSkillPartial, remainingSkillWork } from '../skillSession'
import { resumeSkillWorkout } from '../resumeSkillWorkout'
import { makeAthlete } from './wholeAthleteLoop'
import { dayStage, trainedToday, trainingWeek } from './screens'
import { weeklySummary } from './weekly'
import { recordedTrainingDay } from './skillWeek'
import { goalDaysInWeekOf, weeklyVolume } from '../stats'
import { dayKey } from '../time'
import { readDayMarks } from './nextBlock'
import { NEXT_BLOCK_HOURS, savedWorkout } from './savedWorkout'

const night = new Date(2026, 10, 29, 23, 58).getTime() // Sunday into Monday
const morning = night + 4 * 60_000
const expiry = night + NEXT_BLOCK_HOURS * 3_600_000
const startedAt = night - 15 * 60_000
// The first navigation imports the real Train and workout screens in this test.
const lazyScreen = { timeout: 8000 }
const squat = sessionFromDraft({
  id: 'night-lifts', name: 'Evening lifts', locationId: 'gym', startedAt, unavailableEquipment: ['cable'],
  items: [{ exerciseId: 'goblet-squat', plan: { range: [6, 12], targetRpe: 7 }, unit: 'lb', restSec: 90,
    sets: [{ done: true, at: night - 1000, reps: 8, load: 15, rpe: 7 }, { done: false, reps: 9, load: 15, repsEdited: true }] }],
}, night)
const firstSide: SetLog = { exerciseId: 'supported-flag', section: 'main', kind: 'hold', value: 4, target: 4, side: 'left', at: night - 1000 }
const flag: Session = {
  id: 'night-skills', workoutName: 'Evening flag practice', workoutKind: 'template', stepId: 'foundations',
  startedAt, endedAt: night, sets: [firstSide], placeId: 'gym', completion: 'partial', plannedRounds: 2,
  remaining: remainingSkillWork({
    id: 'flag', name: 'Evening flag practice', kind: 'template', focus: '', minutes: 5, skills: ['flag'],
    request: { source: 'template', placeId: 'gym' },
    blocks: [{ exerciseId: 'supported-flag', section: 'main', skill: 'flag', sets: 2, target: { kind: 'hold', sec: 4 }, restSec: 30 }],
  }, [firstSide], { 0: [firstSide.at] }),
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(night)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function athlete(kind: 'gym' | 'skill') {
  const state = makeAthlete({ skills: ['flag'], active: 'home', birthYear: 2011 })
  state.gym!.locations = state.gym!.locations.map((p) => p.id === 'gym' ? { ...p, equipment: [...p.equipment, 'pole'] } : p)
  if (kind === 'gym') state.gym!.sessions = [squat]
  else state.sessions = [flag]
  return state
}
const stored = () => JSON.parse(localStorage.getItem('planchelab.v1')!) as AppState
const click = (name: string | RegExp, root: HTMLElement = document.body) => fireEvent.click(within(root).getByRole('button', { name }))
const offer = () => screen.getByRole('region', { name: 'Last night’s saved workout' })
function mount(kind: 'gym' | 'skill') {
  localStorage.setItem('planchelab.v1', JSON.stringify(athlete(kind)))
  render(<StoreProvider><TrainingApp bench={null} onWorkoutChange={() => {}} /></StoreProvider>)
}
function crossMidnight() {
  vi.setSystemTime(morning)
  fireEvent(window, new Event('focus'))
}

it.each(['gym', 'skill'] as const)('offers the latest %s partial until the grace boundary, without claiming a new training day', (kind) => {
  const state = athlete(kind)
  const select = (at: number) => kind === 'gym' ? latestPartialToday(state.gym!.sessions, at) : latestSkillPartial(state.sessions, at)
  expect(select(night - 1)).toBeUndefined()
  expect(select(night)?.id).toBe(kind === 'gym' ? squat.id : flag.id)
  expect(select(expiry - 1)?.id).toBe(select(night)?.id)
  expect(select(expiry)).toBeUndefined()
  expect(select(expiry + 86_400_000)).toBeUndefined()
  expect(trainedToday(state, morning)).toBe(false)
  expect(dayStage(state, { kind: 'calisthenics' }, morning)).toBe('open')
  const early = new Date(2026, 10, 24, 2).getTime()
  const stillToday = new Date(2026, 10, 24, 22).getTime()
  const earlier = { startedAt: early, endedAt: early + 60_000 }
  const gym = kind === 'gym' ? [{ ...squat, ...earlier }] : []
  const skills = kind === 'skill' ? [{ ...flag, ...earlier }] : []
  expect(savedWorkout(gym, skills, stillToday)).toMatchObject({ kind, overnight: false })
})

it.each(['gym', 'skill'] as const)('ignores future logs and never reopens the %s prescription behind a newer completed workout', (kind) => {
  const state = athlete(kind)
  const full = { id: 'later', startedAt: night + 1000, endedAt: morning + 60_000, completion: 'full' as const, remaining: undefined }
  for (const laterKind of ['gym', 'skill']) {
    const gym = [...state.gym!.sessions, ...(laterKind === 'gym' ? [{ ...squat, ...full }] : [])]
    const skills = [...state.sessions, ...(laterKind === 'skill' ? [{ ...flag, ...full }] : [])]
    for (const order of [false, true]) {
      if (order) { gym.reverse(); skills.reverse() }
      expect(savedWorkout(gym, skills, morning)?.kind).toBe(kind)
      expect(savedWorkout(gym, skills, full.endedAt)).toBeUndefined()
      expect(latestPartialToday(gym, full.endedAt, skills)).toBeUndefined()
      expect(resumeSkillWorkout({ ...state, sessions: skills, gym: { ...state.gym!, sessions: gym } }, flag.id, undefined, full.endedAt)).toBeUndefined()
    }
  }
})

it('opens the original gym visit from Home, checks readiness, and appends only the remaining set', async () => {
  mount('gym')
  expect(screen.getByRole('button', { name: 'Continue 1 remaining set' })).toBeTruthy()
  crossMidnight()
  click('Continue 1 remaining set', offer())
  const check = await screen.findByRole('dialog', { name: 'Before you start' }, lazyScreen)
  click(/Nothing hurts.*start/, check)
  const player = await screen.findByRole('dialog', { name: 'Gym session' }, lazyScreen)
  expect(loadGymDraft()).toMatchObject({ id: squat.id, resumeFrom: night, locationId: 'gym', unavailableEquipment: ['cable'],
    items: [{ exerciseId: 'goblet-squat', unit: 'lb', sets: [{ done: false, reps: 9, load: 15, repsEdited: true }] }] })
  const pending = within(player).getAllByLabelText(/^Complete set /)
  expect(pending).toHaveLength(1)
  fireEvent.click(pending[0])
  click('7', player)
  click('Finish', player)
  click('Save session')
  const sessions = stored().gym!.sessions
  expect(sessions).toHaveLength(1)
  expect(sessions[0]).toMatchObject({ id: squat.id, startedAt, completion: 'full', locationId: 'gym' })
  expect(sessions[0].remaining).toBeUndefined()
  expect(sessions[0].exercises[0].sets[0]).toEqual(squat.exercises[0].sets[0])
  expect(sessions[0].exercises[0].sets.map((s) => s.reps)).toEqual([8, 9])
})

it('offers the same flag workout on Home and Train and logs just the owed side at the original pole', async () => {
  mount('skill')
  expect(screen.getByRole('button', { name: 'Continue skill workout' })).toBeTruthy()
  crossMidnight()
  expect(within(offer()).getByRole('button', { name: 'Continue skill workout' })).toBeTruthy()
  fireEvent.click(screen.getAllByRole('button', { name: 'Train' })[0])
  await screen.findByRole('group', { name: 'Minutes you have today' }, lazyScreen)
  click('Continue skill workout', offer())
  const check = await screen.findByRole('dialog', { name: 'Readiness check-in' }, lazyScreen)
  click(/All good/, check)
  click('Okay', check)
  click('Start session', check)
  const player = await screen.findByRole('dialog', { name: /Evening flag practice.*training session/ }, lazyScreen)
  click(/Begin session/, player)
  expect(within(player).getByText('Right side', { exact: true })).toBeTruthy()
  click(/lead-in$/, player)
  click('Skip lead-in', player)
  vi.setSystemTime(morning + 7000)
  click('Stop hold', player)
  const draft = loadSkillDraft()!
  expect(draft.workout.request).toMatchObject({ placeId: 'gym', kit: expect.arrayContaining(['pole']) })
  expect(draft.workout.blocks).toHaveLength(1)
  expect(draft.workout.blocks[0]).toMatchObject({ exerciseId: firstSide.exerciseId, firstSide: 'right', sets: 1 })
  click('Save session', player)
  const sessions = stored().sessions
  expect(sessions).toHaveLength(1)
  expect(sessions[0]).toMatchObject({ id: flag.id, startedAt, completion: 'full', placeId: 'gym' })
  expect(sessions[0].remaining).toBeUndefined()
  expect(sessions[0].sets[0]).toMatchObject(firstSide)
  expect(sessions[0].sets.map((set) => set.side)).toEqual(['left', 'right'])
  const at = Date.now(), state = stored(), right = sessions[0].sets[1]
  expect(trainedToday(state, at)).toEqual({ skill: true, gym: false })
  expect(dayStage(state, { kind: 'calisthenics' }, at)).toBe('done')
  expect([...goalDaysInWeekOf(state, night, at)]).toEqual([[dayKey(night), 'calisthenics']])
  expect([...goalDaysInWeekOf(state, at, at)]).toEqual([[dayKey(at), 'calisthenics']])
  expect(trainingWeek(state, at)).toMatchObject({ days: 1, cal: 1 })
  expect(weeklySummary(state, at)).toMatchObject({ skillSessions: 1, holdSec: right.value })
  expect(weeklyVolume(state, 2, at).map((w) => w.skillSec)).toEqual([firstSide.value, Math.round(right.value)])
  expect(recordedTrainingDay(state, at).visits).toMatchObject([{ id: flag.id, at: right.at, sets: 1, places: ['The gym'] }])
  cleanup()
  render(<TrainingHeatmap sessions={sessions} weeks={2} />)
  for (const set of sessions[0].sets) {
    fireEvent.change(screen.getByLabelText('Inspect a date'), { target: { value: dayKey(set.at) } })
    expect(screen.getByText(`1 skill session · 1 working set · ${Math.round(set.value)}s held`)).toBeTruthy()
  }
})

it.each(['gym', 'skill'] as const)('lets the athlete end last night’s %s workout from Train without ending today', async (kind) => {
  vi.setSystemTime(morning)
  mount(kind)
  fireEvent.click(screen.getAllByRole('button', { name: 'Train' })[0])
  await screen.findByRole('group', { name: 'Minutes you have today' }, lazyScreen)
  click('End last night’s workout here', offer())
  expect(screen.queryByRole('region', { name: 'Last night’s saved workout' })).toBeNull()
  const state = stored()
  const saved = kind === 'gym' ? state.gym!.sessions[0] : state.sessions[0]
  expect(saved).toMatchObject({ startedAt, endedAt: night, completion: 'partial' })
  expect(saved.remaining).toBeUndefined()
  expect(trainedToday(state, morning)).toBe(false)
  expect(readDayMarks(morning).ended).toBe(false)
  expect(dayStage(state, { kind: 'calisthenics' }, morning)).toBe('open')
})

it('removes the overnight offer from an open Home screen exactly eight hours after the save', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(expiry - 1)
  mount('gym')
  expect(offer()).toBeTruthy()
  act(() => vi.advanceTimersByTime(1))
  expect(screen.queryByRole('region', { name: 'Last night’s saved workout' })).toBeNull()
  expect(stored().gym!.sessions[0].remaining).toBeTruthy()
})

it.each(['expired', 'another draft'] as const)('rechecks the requested gym workout after the readiness form is opened (%s)', async (change) => {
  vi.setSystemTime(morning)
  mount('gym')
  click('Continue 1 remaining set', offer())
  const check = await screen.findByRole('dialog', { name: 'Before you start' }, lazyScreen)
  if (change === 'expired') vi.setSystemTime(expiry)
  else saveGymDraft({ id: 'other', name: 'Another visit', startedAt: morning, locationId: 'home', items: [] })
  click(/Nothing hurts.*start/, check)
  expect(screen.queryByRole('dialog', { name: 'Gym session' })).toBeNull()
  expect(loadGymDraft()?.id).toBe(change === 'expired' ? undefined : 'other')
  expect(stored().gym!.sessions[0].remaining).toBeTruthy()
})

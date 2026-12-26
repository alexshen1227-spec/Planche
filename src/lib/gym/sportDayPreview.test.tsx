// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Dashboard } from '../../views/Dashboard'
import { Train } from '../../views/Train'
import { StoreProvider } from '../store'
import { makeAthlete } from '../plan/wholeAthleteLoop'
import { planWeekAhead } from '../plan/planner'
import { writeTodayChoice } from '../plan/todayChoice'
import { loadDraft } from './draft'
import { buildGymSession } from './builder'
import { lowerBodyMovement } from './focus'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'

const monday = new Date(2026, 10, 30, 17).getTime()
function setUp(game: boolean) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(monday)
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  const state = makeAthlete({ skills: [], birthYear: 2011, active: 'gym', prefs: {
    goals: { strength: 4, physique: 4, skills: 0, power: 0, endurance: 0 }, musclesPriority: [],
    minutesByDay: [0, 45, 0, 45, 0, 45, 0], gymWeekdays: [1, 3, 5], focusByDay: [null, game ? 'lower' : 'pull', null, 'push', null, 'pull', null],
    sportSchedule: game ? [{ weekday: 2, hour: 12, kind: 'game', minutes: 75, rpe: 8, legs: true }] : [],
  } })
  localStorage.setItem('planchelab.v1', JSON.stringify(state))
  return state
}
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('keeps a manual Lower off the game-day schedule and offers an actual named alternative on Home and Train', () => {
  setUp(true)
  writeTodayChoice({ kind: 'gym', gymFocus: 'lower', minutes: 45 }, monday)
  const home = render(<StoreProvider><Dashboard startWorkout={vi.fn()} startGym={vi.fn()} go={vi.fn()} viewSession={vi.fn()} /></StoreProvider>)
  expect(screen.getByText(/Lower body is unavailable today because of your usual game tomorrow/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Start' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Use the coach’s Upper body workout' })).toBeTruthy()
  home.unmount()
  render(<StoreProvider><Train startWorkout={vi.fn()} /></StoreProvider>)
  expect(screen.queryByRole('button', { name: 'Exercise guide for Hanging leg raise' })).toBeNull()
  expect((screen.getByRole('button', { name: 'Start session' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByText(/you switched off/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'See Upper body instead' }))
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }))
  fireEvent.click(screen.getByRole('button', { name: /nothing hurts.*start/i }))
  expect(screen.getByRole('dialog', { name: 'Gym session' })).toBeTruthy()
  const draft = loadDraft()!
  expect(draft.name).toBe('Upper body')
  expect(draft.items.some((item) => lowerBodyMovement(GYM_EXERCISE_BY_ID[item.exerciseId]))).toBe(false)
})

it('shows the fitted Pull time separately from the 45 available and carries the shown workout through Start', () => {
  const state = setUp(false)
  const week = planWeekAhead(state, monday)
  const fitted = week.remainingLifts.find((lift) => lift.at === week.days[0].at)!
  expect(fitted.estimatedMin).toBeLessThan(30)
  const line = `About ${fitted.estimatedMin} min · 45 min available`
  const home = render(<StoreProvider><Dashboard startWorkout={vi.fn()} startGym={vi.fn()} go={vi.fn()} viewSession={vi.fn()} /></StoreProvider>)
  expect(within(screen.getByRole('region', { name: 'Today’s session' })).getByText(line)).toBeTruthy()
  home.unmount()
  render(<StoreProvider><Train startWorkout={vi.fn()} /></StoreProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Pull' }))
  expect(within(screen.getByRole('region', { name: 'Today’s session' })).getByText(line)).toBeTruthy()
  expect(screen.getByText(`About ${fitted.estimatedMin} minutes with warm-up and rests.`)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Start session' }))
  fireEvent.click(screen.getByRole('button', { name: /nothing hurts.*start/i }))
  const draft = loadDraft()!
  expect(draft.planMinutes).toBe(45)
  expect(draft.items.map((it) => [it.exerciseId, it.sets.length])).toEqual(fitted.items.map((it) => [it.exerciseId, it.sets]))
})

it('explains a Saturday evening game still protecting Monday afternoon and offers Lower at the 48-hour boundary', () => {
  const state = setUp(false)
  const gym = state.gym!
  gym.prefs!.sportSchedule = [{ weekday: 6, kind: 'game', hour: 17, minutes: 80, legs: true, rpe: 8 }]
  const manual = { todayKind: 'gym' as const, todayFocus: 'lower' as const, todayMinutes: 45, todayPlace: gym.locations[1] }
  const before = planWeekAhead(state, monday - 60_000, manual).days[0].plan
  expect(before.gymUnavailable).toMatch(/usual game on Saturday.*ends Monday at 5:00pm/)
  const returned = planWeekAhead(state, monday, manual)
  expect(returned.days[0].plan.gymUnavailable).toBeUndefined()
  expect(returned.remainingLifts[0].items.some((it) => lowerBodyMovement(GYM_EXERCISE_BY_ID[it.exerciseId]))).toBe(true)
})

it('keeps a leg accessory on a restricted Lower when it is genuine leg work and attributes explicit settings accurately', () => {
  const state = setUp(false), location = state.gym!.locations[1]
  const musclesOff = ['quads', 'hamstrings', 'glutes', 'adductors', 'tibialis-anterior'] as const
  const input = { location, focus: 'lower' as const, minutes: 40, youth: true, now: monday, sessions: [], musclesOff: [...musclesOff] }
  const calves = buildGymSession({ ...input, priority: ['calves'] })
  expect(calves.items.some((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'calf')).toBe(true)
  const blocked = buildGymSession({ ...input, musclesOff: [...musclesOff, 'calves'] })
  expect(blocked.items).toHaveLength(0)
  expect(blocked.notes.join(' ')).toContain('works a muscle you switched off')
})

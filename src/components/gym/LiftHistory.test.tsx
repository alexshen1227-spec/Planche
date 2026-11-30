// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { initialState, reducer, StoreProvider } from '../../lib/store'
import { defaultGym, defaultPrefs } from '../../lib/gym/state'
import type { GymSession } from '../../lib/gym/types'
import { Stats } from '../../views/Stats'

const day = (d: number) => new Date(2025, 10, d, 12).getTime()
function visit(d: number, place: string, exerciseId: string, reps: number, kg?: number, warmup?: boolean): GymSession {
  const at = day(d)
  return { id: `visit-${d}`, name: 'Practice', locationId: place, startedAt: at, endedAt: at + 60_000,
    exercises: [{ exerciseId, sets: [{ reps, kg, warmup, at }] }] }
}

function openProgress(skills: number, sessions: GymSession[]) {
  const gym = defaultGym([], 'kg')
  gym.locations.push({ ...gym.locations[0], id: 'other', name: 'School gym' })
  gym.sessions = sessions
  gym.prefs = defaultPrefs()
  gym.prefs.goals.skills = skills
  localStorage.setItem('planchelab.v1', JSON.stringify({ ...initialState(), onboarded: true, gym }))
  render(<StoreProvider><Stats /></StoreProvider>)
  expect(screen.getByRole('link', { name: 'Lift history' }).getAttribute('href')).toBe('#lift-history')
  return within(screen.getByRole('region', { name: 'Lift history' }))
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => { cleanup(); localStorage.clear() })

it.each([0, 4])('opens comparable working sets from Progress with skill goal %s', (skills) => {
  const region = openProgress(skills, [visit(1, 'home', 'assisted-pull-up', 5, 20), visit(2, 'other', 'assisted-pull-up', 6, 30),
    visit(3, 'home', 'assisted-pull-up', 8), visit(4, 'home', 'assisted-pull-up', 5, 0),
    visit(5, 'home', 'split-squat', 10), visit(6, 'home', 'leg-curl', 12, 10, true), visit(7, 'home', 'db-curl', 0, 12)])
  const lift = region.getByRole('combobox', { name: 'Exercise' }) as HTMLSelectElement
  expect(Array.from(lift.options, (option) => option.value)).toEqual(['split-squat', 'assisted-pull-up'])
  fireEvent.change(lift, { target: { value: 'assisted-pull-up' } })
  const comparison = within(region.getByLabelText('Last two comparable sessions'))
  expect(comparison.getByText('20 kg')).toBeTruthy()
  expect(comparison.getByText('No assistance')).toBeTruthy()
  expect(region.getByText('8 reps (Assistance unrecorded)')).toBeTruthy()
  fireEvent.change(region.getByRole('combobox', { name: 'Gym for machine history' }), { target: { value: 'other' } })
  expect(region.getByText('6 reps (30 kg assistance)')).toBeTruthy()
  expect(region.queryByLabelText('Last two comparable sessions')).toBeNull()
})

it('keeps a long history browsable and lets the athlete open their oldest working sets', () => {
  const region = openProgress(0, Array.from({ length: 7 }, (_, i) => visit(i + 1, 'home', 'split-squat', i + 5)))
  expect(region.queryByText('5 reps')).toBeNull()
  fireEvent.click(region.getByRole('button', { name: 'Show 2 earlier sessions' }))
  expect(region.getByText('5 reps')).toBeTruthy()
  fireEvent.click(region.getByRole('button', { name: 'Show recent sessions' }))
  expect(region.queryByText('5 reps')).toBeNull()
})

it('switches the best set, latest set and chart together when the athlete picks a different load', () => {
  const logs = [visit(1, 'home', 'split-squat', 12), visit(2, 'home', 'split-squat', 14),
    visit(3, 'home', 'split-squat', 6, 7.5), visit(4, 'home', 'split-squat', 8, 7.5)]
  const region = openProgress(0, logs)
  const measure = region.getByRole('combobox', { name: 'Measurement' }) as HTMLSelectElement
  const bodyweight = [...measure.options].find((o) => o.text.includes('at bodyweight'))!
  fireEvent.change(measure, { target: { value: bodyweight.value } })
  expect(region.getByRole('img', { name: /Most reps at bodyweight/ })).toBeTruthy()
  expect(region.getByText('Latest comparable set').nextElementSibling?.textContent).toBe('14 reps')
  const loaded = [...measure.options].find((o) => o.text.includes('7.5 kg'))!
  fireEvent.change(measure, { target: { value: loaded.value } })
  expect(region.getByRole('img', { name: /Most reps at 7.5 kg/ })).toBeTruthy()
  expect(region.getByText('Latest comparable set').nextElementSibling?.textContent).toBe('8 reps')
})

it('corrects just the edited fields from the lift chart while another tab is editing the same set', () => {
  const saved = visit(2, 'home', 'db-row', 8, 20)
  saved.exercises[0].sets[0].rpe = 8
  saved.exercises.push({ exerciseId: 'leg-curl', sets: [{ at: saved.startedAt + 1000, kg: 25, reps: 10 }] })
  const region = openProgress(0, [visit(1, 'home', 'db-row', 7, 18), saved])
  fireEvent.click(region.getAllByRole('button', { name: /Review .*row/i })[0])
  const sheet = within(screen.getByRole('dialog', { name: 'Review lift' }))
  expect(sheet.queryByRole('heading', { name: 'Leg curl' })).toBeNull()
  expect(sheet.queryByRole('button', { name: 'Delete session' })).toBeNull()
  fireEvent.click(sheet.getByRole('button', { name: /Correct set 1/ }))
  const reps = sheet.getByRole('textbox', { name: 'reps' })
  const save = sheet.getByRole('button', { name: 'Save' }) as HTMLButtonElement
  fireEvent.change(reps, { target: { value: '2.5' } })
  expect(save.disabled).toBe(true)
  fireEvent.change(reps, { target: { value: '9' } })
  fireEvent.change(sheet.getByLabelText('Effort (RPE)'), { target: { value: '7.5' } })
  const base = JSON.parse(localStorage.getItem('planchelab.v1')!)
  const remote = reducer(base, { type: 'GYM', op: { op: 'correctSet', sessionId: saved.id, exerciseIndex: 0, setIndex: 0, kg: 22.5 } })
  fireEvent(window, new StorageEvent('storage', { key: 'planchelab.v1', newValue: JSON.stringify(remote) }))
  expect((sheet.getByLabelText('Load (kg)') as HTMLInputElement).value).toBe('22.5')
  fireEvent.click(save)
  expect(sheet.getByText('9 reps · 22.5 kg · effort 7.5')).toBeTruthy()
  fireEvent.click(sheet.getByRole('button', { name: /Correct set 1/ }))
  fireEvent.click(sheet.getByLabelText('Warm-up set'))
  fireEvent.change(sheet.getByLabelText('Effort (RPE)'), { target: { value: '' } })
  fireEvent.click(sheet.getByRole('button', { name: 'Save' }))
  expect(sheet.getByText('Warm-up · 9 reps · 22.5 kg')).toBeTruthy()
  expect(region.queryByLabelText('Last two comparable sessions')).toBeNull()
})

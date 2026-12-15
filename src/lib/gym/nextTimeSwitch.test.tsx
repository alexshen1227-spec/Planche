// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { initialState, StoreProvider } from '../store'
import { GymPlayer } from '../../components/gym/GymPlayer'
import { defaultGym } from './state'
import { loadDraft, sessionFromDraft, type DraftItem, type GymDraft } from './draft'

// At the heaviest weight here the workout offers the coach's switch, and a switched lift offers the way back: the
// athlete can always override the coach's pick (2026-12).
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('switches to the alternative and back, keeping the two lifts linked', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  const gym = defaultGym(['floor'])
  gym.locations[0].equipment = [...gym.locations[0].equipment, 'dumbbells', 'bench', 'barbell', 'squat-rack']
  localStorage.setItem('planchelab.v1', JSON.stringify({ ...initialState(), onboarded: true, gym }))
  const bench: DraftItem = {
    exerciseId: 'db-bench-press', unit: 'kg', restSec: 120, plan: { range: [8, 12], targetRpe: 8 },
    suggestion: { kind: 'at-top-weight', reps: [8, 12], targetRpe: 8, kg: 22.5, targetReps: 13, progressBy: 'switch',
      alternative: { exerciseId: 'bench-press', kg: 42.5 }, why: 'This is the heaviest weight here and every set reached 12.' },
    sets: Array.from({ length: 3 }, () => ({ reps: 13, load: 22.5, done: false })),
  }
  const draft: GymDraft = { id: 'push', name: 'Push', startedAt: Date.now() - 600_000, locationId: gym.locations[0].id, items: [bench] }
  render(<StoreProvider><GymPlayer draft={draft} location={gym.locations[0]} onClose={() => undefined} /></StoreProvider>)
  const player = within(screen.getByRole('dialog', { name: 'Gym session' }))
  fireEvent.click(player.getByRole('button', { name: 'Switch to barbell bench press' }))
  const switched = loadDraft()!.items[0]
  expect(switched).toMatchObject({ exerciseId: 'bench-press', swappedFrom: 'db-bench-press', swapReason: 'outgrown' })
  expect(player.getByText('In place of Dumbbell bench press.')).toBeTruthy()
  fireEvent.click(player.getByRole('button', { name: 'Keep dumbbell bench press' }))
  const back = loadDraft()!.items[0]
  expect(back).toMatchObject({ exerciseId: 'db-bench-press', swappedFrom: 'bench-press' })
  expect(back.swapReason).toBeUndefined()
  // Kept over the alternative for today: no switch offered again in this workout.
  expect(player.queryByRole('button', { name: 'Switch to barbell bench press' })).toBeNull()
  const saved = sessionFromDraft({ ...loadDraft()!, items: [{ ...back, sets: back.sets.map((s) => ({ ...s, done: true })) }] }, Date.now())
  expect(saved.exercises[0]).toMatchObject({ exerciseId: 'db-bench-press', swappedFrom: 'bench-press' })
})

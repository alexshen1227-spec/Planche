// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { GymPlayer } from '../../components/gym/GymPlayer'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { makeAthlete, GYM_PLACE } from '../plan/wholeAthleteLoop'
import { StoreProvider } from '../store'
import { addDays } from '../time'
import { bodyweightCapacity } from './bodyweight'
import { buildGymSession } from './builder'
import { draftItemFromPlan, loadDraft, resumePartial, sessionFromDraft, type GymDraft } from './draft'
import { gymRecords } from './progression'
import { GYM_PLAN_REVISION, replanGymDraft } from './replan'
import { remainingSeconds } from './visitAdjustment'
import { gymWarmUp, rehearsalCue } from './warmUp'

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

it('guides a new athlete through the reserved minutes, resumes the rehearsal, and credits only their first real set', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  const now = Date.now(), athlete = makeAthlete({ skills: [], active: 'gym', birthYear: new Date(now).getFullYear() - 16 })
  localStorage.setItem('planchelab.v1', JSON.stringify(athlete))
  const plan = buildGymSession({ location: GYM_PLACE, focus: 'pull', minutes: 45, capacity: bodyweightCapacity(athlete, now),
    youth: true, sessions: [], now })
  const draft: GymDraft = { id: 'first', startedAt: now, name: plan.name, locationId: GYM_PLACE.id, planMinutes: 45,
    planRevision: GYM_PLAN_REVISION, items: plan.items.map((it) => draftItemFromPlan(it, GYM_PLACE, [])) }
  const mount = (d: GymDraft) => render(<StoreProvider><GymPlayer draft={d} location={GYM_PLACE} onClose={vi.fn()} /></StoreProvider>)
  const first = mount(draft), originalSeconds = remainingSeconds(draft, now)
  fireEvent.click(within(screen.getByRole('region', { name: 'Gym warm-up' })).getByRole('button', { name: 'Easy movement done' }))
  const active = loadDraft()!
  expect(remainingSeconds(active, now)).toBe(originalSeconds - 180)
  expect(replanGymDraft(active, draft, now).warmUpProgress).toEqual(active.warmUpProgress)
  first.unmount()
  const rehearsal = mount(active)
  const card = screen.getByRole('region', { name: 'Gym warm-up' })
  expect(within(card).getByText(/Rehearse .*pulldown|Rehearse .*assisted pull-up/i)).toBeTruthy()
  expect(within(card).getByText(/light setting|plenty of assistance/)).toBeTruthy()
  expect(within(card).queryByRole('button', { name: 'Easy movement done' })).toBeNull()
  fireEvent.click(within(card).getByRole('button', { name: 'Warm-up complete' }))
  const ready = loadDraft()!, warmOnly = sessionFromDraft(ready, now)
  expect(warmOnly.exercises).toEqual([])
  expect(gymRecords([warmOnly])).toEqual({})
  expect(remainingSeconds(ready, now)).toBe(originalSeconds - 360)
  rehearsal.unmount()
  mount(ready)
  expect(screen.queryByRole('region', { name: 'Gym warm-up' })).toBeNull()
  expect(screen.getByText(/0\/8 sets/)).toBeTruthy()
  const set = ready.items[0].sets[0]
  set.done = true; set.load = 8; set.at = now
  const partial = sessionFromDraft(ready, now + 1000)
  const resumed = resumePartial(partial, [], GYM_PLACE, now + 2000)!
  expect(partial.exercises.flatMap((log) => log.sets)).toHaveLength(1)
  expect(gymWarmUp(resumed, now + 2000, partial).remainingMin).toBe(0)
  expect(gymWarmUp(resumed, addDays(now, 1), partial).remainingMin).toBe(6)
})

it('matches the available implement and the shorter rehearsal after skill work', () => {
  for (const [id, cue] of [['db-row', /light dumbbell/], ['band-seated-row', /band tension/], ['pull-up', /feet on the ground/],
    ['assisted-pull-up', /plenty of assistance/], ['bench-press', /light training bar/], ['plank', /comfortable hold/]] as const) {
    expect(rehearsalCue(GYM_EXERCISE_BY_ID[id]), id).toMatch(cue)
  }
  const d: GymDraft = { id: 'after-opener', name: 'Pull', locationId: 'home', startedAt: Date.now(), items: [], warmUpMin: 2 }
  expect(gymWarmUp(d, d.startedAt)).toMatchObject({ phase: 'rehearse', remainingMin: 2 })
  expect(gymWarmUp({ ...d, warmUpMin: 0 }, d.startedAt).remainingMin).toBe(0)
})

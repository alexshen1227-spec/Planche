// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { GymPlayer } from '../../components/gym/GymPlayer'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { initialState, StoreProvider } from '../store'
import { loadDraft, resumePartial, sessionFromDraft, type DraftItem, type GymDraft } from './draft'
import { defaultGym, sanitizeGym } from './state'
import { adjustVisit, remainingSeconds, type VisitOptions } from './visitAdjustment'
import type { GymLocation } from './types'

const at = Date.now() - 300_000
const location: GymLocation = { id: 'home', name: 'Gym', unit: 'kg', equipment: ['floor', 'dumbbells', 'bench', 'cable', 'pullup-bar'], updatedAt: at }
const options: VisitOptions = { location, sessions: [], ratings: { 'db-row': 'love' }, youth: true, focus: 'pull' }
const item = (id: string, n: number, done = 0): DraftItem => ({
  exerciseId: id, unit: 'kg', plan: { range: [6, 10], targetRpe: 7 }, restSec: GYM_EXERCISE_BY_ID[id].compound ? 120 : 75,
  sets: Array.from({ length: n }, (_, i) => i < done ? { done: true, reps: 7, at: at - 600_000 + i * 1000, load: 12, rpe: 7 } : { done: false, reps: 8 }),
})
const workout = (items: DraftItem[]): GymDraft => ({ name: 'Pull', id: 'visit', planRevision: 7, locationId: 'home', startedAt: at - 900_000, items })
const scheduled = (d: GymDraft) => d.items.filter((i) => !i.held && i.sets.some((s) => !s.warmup && !s.done)).map((i) => i.exerciseId)
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

describe('adjusting the rest of an open visit', () => {
  it('fits fifteen minutes from now, prioritises untouched patterns and anchors and preserves the original log', () => {
    const first = item('pull-up', 5, 3)
    first.sets[1].originalTarget = { rpe: 8, count: 8 }
    const draft = { ...workout([first, item('db-row', 4), item('db-curl', 3), item('face-pull', 4)]),
      rest: { until: at + 65_000, total: 120 }, effortFor: { item: 0, set: 2 }, notes: 'Keep the neutral grip.' }
    const before = structuredClone(draft)
    const result = adjustVisit(draft, { ...options, anchors: ['pull-up', 'db-row'] }, [], 15, at)
    expect(result.seconds).toBeLessThanOrEqual(900)
    expect(result.seconds).toBeGreaterThan(650)
    expect(scheduled(result.draft)).toEqual(expect.arrayContaining(['db-row', 'db-curl']))
    expect(result.changes.length).toBeGreaterThan(0)
    expect(result.draft.items[0].sets.filter((s) => s.done)).toEqual(first.sets.slice(0, 3))
    expect(result.draft).toMatchObject({ notes: draft.notes, rest: draft.rest, effortFor: draft.effortFor })
    expect(draft).toEqual(before)
    expect(adjustVisit(result.draft, options, [], 15, at).draft.items).toEqual(result.draft.items)
  })

  it('rules out a busy station for all lifts and pickers, retains completed sets, and uses actual alternative kit', () => {
    const row = item('seated-high-cable-row', 3, 1)
    row.sets.unshift({ warmup: true, done: false, reps: 5, load: 40 })
    const source = workout([row, item('cable-curl', 2), item('db-bench-press', 1)])
    const next = adjustVisit(source, options, ['cable'], undefined, at)
    expect(next.draft.items.find((it) => it.exerciseId === 'seated-high-cable-row')).toMatchObject({ held: true, sets: [row.sets[1]] })
    expect(next.draft.items.find((it) => it.swappedFrom === 'seated-high-cable-row')).toMatchObject({ exerciseId: 'db-row', swapReason: 'equipment', sets: [
      { warmup: true, done: false }, { done: false }, { done: false },
    ] })
    expect(next.draft.items.find((it) => it.swappedFrom === 'seated-high-cable-row')?.sets[0].load).toBeUndefined()
    expect(scheduled(next.draft)).not.toContain('cable-curl')
    expect(next.draft.unavailableEquipment).toEqual(['cable'])
    expect(location.equipment).toContain('cable')
    const partial = sessionFromDraft(next.draft, at + 10_000)
    const gym = sanitizeGym({ ...defaultGym(['floor']), sessions: [partial] })!
    const reopened = resumePartial(gym.sessions[0], [], location, at + 500_000)!
    expect(reopened.unavailableEquipment).toEqual(['cable'])
    expect(reopened.items.find((it) => it.exerciseId === 'db-row')?.swapReason).toBe('equipment')
    expect(scheduled(reopened)).not.toContain('seated-high-cable-row')
    expect(gym.sessions[0].exercises.filter((e) => e.exerciseId === 'seated-high-cable-row')[0].sets).toHaveLength(1)
    expect(adjustVisit(reopened, options, [], undefined, at).draft.unavailableEquipment).toBeUndefined()
  })

  it('counts both sides of a timed exercise and keeps a one-rep strict replacement at its demonstrated dose', () => {
    const side = item('side-plank', 2, 1)
    side.sets[1].reps = 35
    expect(remainingSeconds(workout([side]), at)).toBe(70)
    const start = workout([item('lat-pulldown', 3, 1)])
    const result = adjustVisit(start, { ...options, capacity: { base: { pullups: 1 }, practiced: new Map(), reportedPullups: 1 },
      location: { ...location, equipment: ['floor', 'lat-pulldown', 'pullup-bar'] }, ratings: { 'pull-up': 'love' } },
    ['lat-pulldown'], undefined, at)
    const lift = result.draft.items.find((it) => !it.held)!
    expect(lift.exerciseId).toBe('pull-up')
    expect(lift.sets.map((s) => s.reps)).toEqual([1])
    expect(lift.plan.targetRpe).toBeLessThanOrEqual(7)
  })

  it('handles a budget shorter than active rest without inventing work or clearing a logged set', () => {
    const d = { ...workout([item('db-row', 3, 1)]), rest: { until: at + 150_000, total: 180 } }
    const out = adjustVisit(d, options, [], 1, at)
    expect(scheduled(out.draft)).toEqual([])
    expect(out.seconds).toBe(0)
    expect(out.draft.items[0].sets).toEqual([d.items[0].sets[0]])
    expect(sessionFromDraft(out.draft, at + 10_000).completion).toBe('full')
  })

  it('can save just the revised plan after resuming, without duplicating the previous working set', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const gym = defaultGym(['floor'])
    gym.locations = [location]
    const previous = sessionFromDraft(workout([item('seated-high-cable-row', 3, 1), item('db-curl', 2)]), at)
    gym.sessions = [previous]
    localStorage.setItem('planchelab.v1', JSON.stringify({ ...initialState(), onboarded: true, gym }))
    const draft = resumePartial(previous, [], location, at + 60_000)!
    render(<StoreProvider><GymPlayer draft={draft} location={location} onClose={() => undefined} /></StoreProvider>)
    const player = within(screen.getByRole('dialog', { name: 'Gym session' }))
    fireEvent.click(player.getByRole('button', { name: 'Adjust remaining workout' }))
    const adjust = within(screen.getByRole('dialog', { name: 'Adjust remaining workout' }))
    fireEvent.click(adjust.getByRole('button', { name: 'Cable station' }))
    fireEvent.click(adjust.getByRole('button', { name: 'Apply to this workout' }))
    fireEvent.click(player.getByRole('button', { name: 'Finish' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save updated workout' }))
    const saved = JSON.parse(localStorage.getItem('planchelab.v1')!).gym.sessions
    expect(saved).toHaveLength(1)
    expect(saved[0].exercises).toEqual(previous.exercises)
    expect(saved[0].remaining.unavailableEquipment).toEqual(['cable'])
    expect(scheduled(resumePartial(saved[0], [], location)!)).not.toContain('seated-high-cable-row')
  })

  it('previews and cancels, applies the change, and keeps a busy station out of Add even with unlisted equipment enabled', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const gym = defaultGym(['floor'])
    gym.locations = [location]
    const set = workout([item('seated-high-cable-row', 3, 1), item('db-curl', 3)])
    localStorage.setItem('planchelab.v1', JSON.stringify({ ...initialState(), onboarded: true, gym }))
    render(<StoreProvider><GymPlayer draft={set} location={location} onClose={() => undefined} /></StoreProvider>)
    const player = within(screen.getByRole('dialog', { name: 'Gym session' }))
    const open = () => { fireEvent.click(player.getByRole('button', { name: 'Adjust remaining workout' })); return within(screen.getByRole('dialog', { name: 'Adjust remaining workout' })) }
    let sheet = open()
    fireEvent.click(sheet.getByRole('button', { name: '15 min' }))
    fireEvent.click(sheet.getByRole('button', { name: /^Cable/i }))
    expect(sheet.getByRole('region', { name: 'Revised workout' })).toBeTruthy()
    fireEvent.click(sheet.getByRole('button', { name: 'Cancel' }))
    expect(loadDraft()!.items).toEqual(set.items)
    sheet = open()
    fireEvent.click(sheet.getByRole('button', { name: /^Cable/i }))
    fireEvent.click(sheet.getByRole('button', { name: 'Apply to this workout' }))
    expect(loadDraft()!.unavailableEquipment).toEqual(['cable'])
    fireEvent.click(player.getByRole('button', { name: 'Add an exercise' }))
    const add = within(screen.getByRole('dialog', { name: 'Add an exercise' }))
    fireEvent.click(add.getByRole('button', { name: /Include equipment/ }))
    fireEvent.change(add.getByRole('searchbox'), { target: { value: 'Seated high cable row' } })
    expect(add.queryByRole('button', { name: /^Seated high cable row/ })).toBeNull()
    expect(add.getByText(/unavailable this visit/)).toBeTruthy()
  })
})

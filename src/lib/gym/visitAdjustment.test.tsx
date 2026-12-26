// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { GymPlayer } from '../../components/gym/GymPlayer'
import { PartialWorkout } from '../../components/gym/PartialWorkout'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { initialState, StoreProvider } from '../store'
import { bodyweightCapacity } from './bodyweight'
import { buildGymSession } from './builder'
import { draftItemFromPlan, loadDraft, resumePartial, sessionFromDraft, type DraftItem, type GymDraft } from './draft'
import { replacementItem } from './draftItem'
import { defaultGym, sanitizeGym } from './state'
import { adjustVisit, remainingSeconds, type VisitOptions } from './visitAdjustment'
import { restAfterSet } from './pairedSets'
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
  it('keeps a full-range vertical pull, a row and any direct curl after a busy pulldown on Pull, Upper and Full', () => {
    const school: GymLocation = { ...location, equipment: ['floor', 'lat-pulldown', 'rings', 'dumbbells'] }
    const capacity = bodyweightCapacity(initialState(), at)
    for (const focus of ['pull', 'upper', 'full'] as const) {
      const visit = { ...options, location: school, ratings: {}, capacity, focus }
      const plan = buildGymSession({ ...visit, minutes: 45, now: at })
      const draft = workout(plan.items.map((lift) => draftItemFromPlan(lift, school, [])))
      const first = draft.items.find((it) => it.exerciseId === 'lat-pulldown')!
      first.sets[0] = { done: true, reps: 8, load: 18, rpe: 7, at }
      const result = adjustVisit(draft, visit, ['lat-pulldown'], 15, at)
      expect(result.seconds).toBeLessThanOrEqual(900)
      const pending = scheduled(result.draft)
      expect(pending).toContain('foot-assisted-ring-pull-up')
      expect(pending.some((id) => GYM_EXERCISE_BY_ID[id].pattern === 'horizontal-pull')).toBe(true)
      if (focus === 'pull') expect(pending.some((id) => GYM_EXERCISE_BY_ID[id].pattern === 'biceps')).toBe(true)
      const saved = sessionFromDraft(result.draft, at + 1000)
      expect(saved.exercises).toMatchObject([{ exerciseId: 'lat-pulldown', sets: [{ reps: 8, kg: 18, rpe: 7, at }] }])
      const reopened = resumePartial(saved, [], school, at + 120_000)!
      expect(scheduled(reopened)).toContain('foot-assisted-ring-pull-up')
      expect(scheduled(adjustVisit(reopened, { ...visit, sessions: [saved] }, [], undefined, at + 120_000).draft)).toContain('lat-pulldown')
    }
  })

  it('holds an unavailable direction and keeps long-head work even when the athlete loves another triceps exercise', () => {
    const kit: GymLocation = { ...location, equipment: ['floor', 'cable', 'dumbbells', 'bench'] }
    const pull = adjustVisit(workout([item('single-arm-pulldown', 2), item('seated-high-cable-row', 2), item('db-curl', 2)]),
      { ...options, location: kit }, ['cable'], undefined, at)
    expect(pull.changes).toContainEqual({ from: 'single-arm-pulldown', held: true, sets: 2 })
    expect(scheduled(pull.draft)).toEqual(['db-row', 'db-curl'])
    const push = adjustVisit(workout([item('hands-elevated-pike-press', 2), item('overhead-cable-extension', 2)]),
      { ...options, focus: 'push', capacity: bodyweightCapacity(initialState(), at), location: kit, ratings: { 'db-kickback': 'love' } },
      ['cable', 'bench'], undefined, at)
    expect(scheduled(push.draft)).toContain('db-overhead-extension')
    expect(GYM_EXERCISE_BY_ID[scheduled(push.draft)[0]].pattern).toBe('vertical-press')
    const noOverheadKit: GymLocation = { ...kit, equipment: ['floor', 'cable', 'bench'] }
    const limited = adjustVisit(workout([item('hands-elevated-pike-press', 2), item('cable-chest-press', 2)]),
      { ...options, focus: 'push', location: noOverheadKit, capacity: bodyweightCapacity(initialState(), at) }, ['bench'], undefined, at)
    expect(scheduled(limited.draft)).toEqual(['cable-chest-press'])
    expect(limited.changes).toContainEqual({ from: 'hands-elevated-pike-press', held: true, sets: 2 })
  })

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

  it('holds the exact remainder if a busy station has no substitute and restores it when the athlete frees it', () => {
    const place: GymLocation = { ...location, equipment: ['floor', 'cable', 'bench'] }
    const row = item('seated-high-cable-row', 3, 1)
    row.sets[1] = { done: false, reps: 9, load: 22, repsEdited: true, loadEdited: true }
    const paused = adjustVisit(workout([row]), { ...options, location: place }, ['cable'], undefined, at)
    expect(paused.changes).toEqual([{ from: row.exerciseId, held: true, sets: 2 }])
    const saved = sessionFromDraft(paused.draft, at)
    expect(saved.completion).toBe('partial')
    const gym = sanitizeGym({ ...defaultGym(['floor']), sessions: [saved] })!
    const resumed = resumePartial(gym.sessions[0], [], place, at + 60_000)!
    expect(resumed.items).toHaveLength(0)
    expect(resumePartial(gym.sessions[0], ['elbows'], place, at + 60_000)).toBeNull()
    const free = adjustVisit(resumed, { ...options, location: place, sessions: gym.sessions }, [], undefined, at + 61_000)
    expect(free.changes).toEqual([{ from: row.exerciseId, restored: true, sets: 2 }])
    expect(free.draft.items[0].sets).toEqual(row.sets.slice(1))
    expect(free.draft.deferred).toEqual([])
    expect(gym.sessions[0].exercises[0].sets).toHaveLength(1)
    expect(adjustVisit({ ...resumed, avoidJoints: ['elbows'] }, options, [], undefined, at + 61_000).draft.items).toHaveLength(0)
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    gym.locations = [place]
    localStorage.setItem('planchelab.v1', JSON.stringify({ ...initialState(), onboarded: true, gym }))
    const reopen = vi.fn()
    render(<StoreProvider><PartialWorkout session={gym.sessions[0]} onContinue={reopen} /></StoreProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Update equipment for this workout' }))
    expect(reopen).toHaveBeenCalledOnce()
  })

  it('returns only the outstanding work after logging the automatic substitute and never copies its load to the original', () => {
    const source = workout([item('seated-high-cable-row', 4, 1), item('hammer-curl', 2)])
    const busy = adjustVisit(source, options, ['cable'], 35, at).draft
    const back = busy.items.find((it) => it.swappedFrom === 'seated-high-cable-row')!
    back.sets[0] = { done: true, reps: 9, load: 17, at: at + 60_000, rpe: 8 }
    const saved = sessionFromDraft(busy, at + 61_000)
    const resumed = resumePartial(saved, [], location, at + 120_000)!
    const next = adjustVisit(resumed, { ...options, sessions: [saved] }, [], undefined, at + 120_000)
    const original = next.draft.items.find((it) => it.exerciseId === 'seated-high-cable-row')!
    expect(original.sets).toHaveLength(2)
    expect(original.swappedFrom).toBeUndefined()
    expect(original.sets.some((s) => s.load === 17)).toBe(false)
    expect(saved.exercises.map((it) => [it.exerciseId, it.sets[0].kg, it.sets[0].reps])).toEqual([['seated-high-cable-row', 12, 7], ['db-row', 17, 9]])
    expect(next.changes).toContainEqual({ from: 'db-row', to: 'seated-high-cable-row', restored: true, sets: 2 })
    const manual = replacementItem(resumed.items[0], GYM_EXERCISE_BY_ID['db-curl'], location, [saved], true, 2, at + 120_000)
    expect(manual.swapReason).toBeUndefined()
    const kept = adjustVisit({ ...resumed, items: [manual] }, { ...options, sessions: [saved] }, [], undefined, at + 121_000)
    expect(scheduled(kept.draft)).toEqual(['db-curl'])
  })

  it('retains a back-off through partials and time changes only when the harder lift was planned or logged', () => {
    for (const done of [1, 3]) {
      const parent = item('pull-up', 3, done)
      const finish = { ...item('band-assisted-pull-up', 1), finisherOf: 'pull-up' }
      const saved = sessionFromDraft(workout([parent, finish, item('db-row', 3)]), at)
      const state = sanitizeGym({ ...defaultGym(['floor']), sessions: [saved] })!
      const place: GymLocation = { ...location, equipment: [...location.equipment, 'band'] }
      const restored = resumePartial(state.sessions[0], [], place, at + 10_000)!
      const visit = { ...options, location: place, sessions: state.sessions }
      expect(adjustVisit(restored, visit, [], 40, at + 12_000).draft.items.find((it) => it.exerciseId === finish.exerciseId)?.finisherOf).toBe('pull-up')
      const shortened = adjustVisit(restored, visit, [], 3, at + 12_000)
      expect(scheduled(shortened.draft)).toContain('db-row')
      expect(scheduled(shortened.draft)).not.toContain(finish.exerciseId)
    }
    const orphan = sessionFromDraft(workout([{ ...item('band-assisted-pull-up', 1), finisherOf: 'pull-up' }, item('db-row', 1, 1)]), at)
    expect(sanitizeGym({ ...defaultGym(['floor']), sessions: [orphan] })!.sessions[0].remaining!.items[0].finisherOf).toBeUndefined()
  })

  it('handles a budget shorter than active rest without inventing work or clearing a logged set', () => {
    const d = { ...workout([item('db-row', 3, 1)]), rest: { until: at + 150_000, total: 180 } }
    const out = adjustVisit(d, options, [], 1, at)
    expect(scheduled(out.draft)).toEqual([])
    expect(out.seconds).toBe(0)
    expect(out.draft.items[0].sets).toEqual([d.items[0].sets[0]])
    expect(sessionFromDraft(out.draft, at + 10_000).completion).toBe('full')
  })

  it('keeps the absolute rest deadline across a partial save, expires it on time, and recognizes an explicitly skipped rest', () => {
    const press = item('db-floor-press', 3, 1)
    press.sets[0].at = at
    const source = workout([press])
    source.rest = restAfterSet(source, 0, 0, at)
    expect(source.rest?.until).toBe(at + 120_000)
    const partial = sessionFromDraft(source, at + 1000)
    const saved = sanitizeGym({ ...defaultGym(['floor']), sessions: [partial] })!.sessions[0]
    const resumed = resumePartial(saved, [], location, at + 2000)!
    expect(resumed.rest!.until - (at + 2000)).toBe(118_000)
    expect(resumePartial(saved, [], location, at + 120_000)?.rest).toBeUndefined()
    expect(sessionFromDraft({ ...source, rest: undefined }, at + 1000).remaining?.rest).toBeUndefined()
    const expired = { ...partial, remaining: { ...partial.remaining!, rest: { total: 120, until: at + 99_000_000 } } }
    expect(sanitizeGym({ ...defaultGym(['floor']), sessions: [expired] })!.sessions[0].remaining?.rest).toBeUndefined()
  })

  it('follows the workout player’s actual paired recovery clock before cutting volume on a short clock', () => {
    const a = item('db-curl', 3, 1), b = item('standing-calf-raise', 2)
    a.restSec = 90; b.restSec = 90
    a.pairedWith = b.exerciseId; b.pairedWith = a.exerciseId
    const source = workout([a, b])
    // Four 40-second working sets with 20, 30 and 20 seconds of recovery between them.
    expect(remainingSeconds(source, at)).toBe(230)
    expect(remainingSeconds(workout([{ ...a, pairedWith: undefined }, { ...b, pairedWith: undefined }]), at)).toBe(450)
    const fitted = adjustVisit(source, options, [], 4, at)
    expect(fitted.changes).toEqual([])
    expect(fitted.draft.items.map((it) => it.pairedWith)).toEqual([b.exerciseId, a.exerciseId])
    expect(fitted.seconds).toBe(230)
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
    cleanup()
    render(<StoreProvider><GymPlayer draft={resumePartial(saved[0], [], location)!} location={location} onClose={() => undefined} /></StoreProvider>)
    const again = within(screen.getByRole('dialog', { name: 'Gym session' }))
    fireEvent.click(again.getByRole('button', { name: 'Adjust remaining workout' }))
    const release = within(screen.getByRole('dialog', { name: 'Adjust remaining workout' }))
    fireEvent.click(release.getByRole('button', { name: 'Cable station', pressed: true }))
    expect(release.getByText(/Return to Seated high cable row for/)).toBeTruthy()
    fireEvent.click(release.getByRole('button', { name: 'Apply to this workout' }))
    fireEvent.click(again.getByRole('button', { name: 'Finish' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save updated workout' }))
    const restored = JSON.parse(localStorage.getItem('planchelab.v1')!).gym.sessions
    expect(restored).toHaveLength(1)
    expect(restored[0].exercises).toEqual(previous.exercises)
    expect(restored[0].remaining.unavailableEquipment).toBeUndefined()
    expect(scheduled(resumePartial(restored[0], [], location)!)).toContain('seated-high-cable-row')
  })

  it('shows the assisted ring pull in both the manual swap recommendations and the busy-station preview', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const school: GymLocation = { ...location, equipment: ['floor', 'lat-pulldown', 'rings', 'dumbbells'] }
    const gym = defaultGym(['floor'])
    gym.locations = [school]
    localStorage.setItem('planchelab.v1', JSON.stringify({ ...initialState(), onboarded: true, gym }))
    const draft = workout([item('lat-pulldown', 2, 1), item('db-bent-over-row', 2), item('db-curl', 2)])
    render(<StoreProvider><GymPlayer draft={draft} location={school} onClose={() => undefined} /></StoreProvider>)
    const player = within(screen.getByRole('dialog', { name: 'Gym session' }))
    fireEvent.click(player.getByRole('button', { name: 'Swap Lat pulldown' }))
    const swaps = within(screen.getByRole('dialog', { name: 'Swap Lat pulldown' }))
    const recommended = within(swaps.getAllByRole('list')[0])
    expect(recommended.getByRole('button', { name: /^Foot-assisted ring pull-up/ })).toBeTruthy()
    expect(recommended.queryByRole('button', { name: /^Scapular pull-up/ })).toBeNull()
    fireEvent.change(swaps.getByRole('searchbox'), { target: { value: 'scapular pull-up' } })
    expect(swaps.getByRole('button', { name: /^Scapular pull-up/ })).toBeTruthy()
    fireEvent.click(swaps.getByRole('button', { name: 'Close' }))
    fireEvent.click(player.getByRole('button', { name: 'Adjust remaining workout' }))
    const adjust = within(screen.getByRole('dialog', { name: 'Adjust remaining workout' }))
    fireEvent.click(adjust.getByRole('button', { name: 'Lat pulldown' }))
    expect(adjust.getByText('Swap Lat pulldown for Foot-assisted ring pull-up.')).toBeTruthy()
    fireEvent.click(adjust.getByRole('button', { name: 'Apply to this workout' }))
    expect(scheduled(loadDraft()!)).toEqual(['foot-assisted-ring-pull-up', 'db-bent-over-row', 'db-curl'])
    expect(loadDraft()!.items[0].sets).toEqual(draft.items[0].sets.slice(0, 1))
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

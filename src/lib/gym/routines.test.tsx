// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GymHub } from '../../components/gym/GymHub'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { normalizeState, StoreProvider } from '../store'
import { GYM_PLACE, makeAthlete } from '../plan/wholeAthleteLoop'
import { weekForChoice } from '../plan/currentWeek'
import { gymPreset } from '../plan/screens'
import { chooseGymRoutine } from '../plan/todayChoice'
import { buildGymSession, nextFocus } from './builder'
import { draftItemFromPlan, loadDraft, resumePartial, saveDraft, sessionFromDraft } from './draft'
import { planViolations } from './planInvariants'
import { caseFor } from './planStress'
import { mergeGym, reduceGym, sanitizeGym } from './state'
import { readRoutine } from './routines'
import type { GymRoutine, GymSession } from './types'

const at = new Date(2026, 10, 23, 16).getTime()
const goals = { skills: 0, strength: 3, physique: 4, power: 0, endurance: 0 }
const a: GymRoutine = { id: 'pull-a', name: 'Pull A', focus: 'pull', anchors: ['lat-pulldown', 'cable-row', 'hammer-curl'], updatedAt: at }
const b: GymRoutine = { ...a, id: 'pull-b', name: 'Back day B', defaultMinutes: 40, anchors: ['pull-up', 'chest-supported-db-row', 'incline-db-curl'] }
const build = (routine = a, extra: Partial<Parameters<typeof buildGymSession>[0]> = {}) =>
  buildGymSession({ routine, location: GYM_PLACE, sessions: [], youth: true, minutes: 45, goals, now: at, ...extra })
const profile = () => makeAthlete({ skills: [], birthYear: 2010, active: 'gym', prefs: { goals, minutesByDay: [60, 60, 60, 60, 60, 60, 60] } })

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

describe('saved gym routines', () => {
  it('retains main movement sets ahead of spare accessory sets when a named Full day is dialed back', () => {
    const examples = [
      { seed: 2125, anchors: ['cable-incline-press'] },
      { seed: 2197, anchors: ['pogo-hop', 'single-arm-db-shoulder-press', 'hanging-knee-raise', 'glute-bridge', 'bird-dog', 'explosive-push-up'] },
    ]
    for (const { seed, anchors } of examples) {
      const routine: GymRoutine = { ...a, name: 'Light full body', focus: 'full', anchors }
      const input = { ...caseFor(seed).input, routine }
      expect(planViolations(input, buildGymSession(input))).toEqual([])
    }
  })

  it('uses the selected variants and their own logged loads, while the coach fills the remaining work', () => {
    const previous: GymSession = { id: 'prior', name: 'Pull', locationId: GYM_PLACE.id, startedAt: at - 86400000, endedAt: at - 86000000,
      exercises: [{ exerciseId: 'cable-row', sets: [1, 2, 3].map(() => ({ at: at - 86400000, reps: 10, kg: 30, rpe: 7 })) }] }
    const plan = build(a, { sessions: [previous] })
    expect(plan.name).toBe('Pull A')
    expect(plan.items.map((i) => i.exerciseId)).toEqual(expect.arrayContaining(a.anchors))
    expect(plan.items.length).toBeGreaterThan(a.anchors.length)
    expect(plan.items.find((i) => i.exerciseId === 'cable-row')?.suggestion.kg).toBeGreaterThan(0)
    const catchUp = build(a, { minutes: 60, catchUp: { due: [{ muscle: 'chest', days: 17 }], protected: [] }, athletePriority: ['chest'] })
    expect(catchUp.items.map((i) => i.exerciseId)).toEqual(expect.arrayContaining(a.anchors))
    expect(catchUp.items.some((i) => i.catchUp?.muscle === 'chest')).toBe(true)
    expect(build(b).items.map((i) => i.exerciseId)).toEqual(expect.arrayContaining(b.anchors))
    const short = build(a, { minutes: 22 })
    expect(short.items.map((i) => i.exerciseId)).toEqual(a.anchors.slice(0, 2))
    expect(short.notes.join(' ')).toMatch(/Hammer curl.+time or set limit/)
    expect(short.estimatedMin).toBeLessThanOrEqual(22)
    const missing = build(a, { location: { ...GYM_PLACE, equipment: ['dumbbells', 'floor'] } })
    expect(missing.notes.join(' ')).toMatch(/Lat pulldown.+equipment/)
    expect(missing.items.some((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'horizontal-pull')).toBe(true)
    const sore = build(a, { avoidJoints: ['elbows'] })
    expect(sore.items.some((it) => a.anchors.includes(it.exerciseId))).toBe(false)
    expect(sore.notes.join(' ')).toMatch(/joint check/)
    const speed = build({ ...a, focus: 'athletic', name: 'Field support', anchors: ['farmer-carry'] }, { minutes: 50 })
    expect(speed.items.some((it) => it.exerciseId === 'farmer-carry')).toBe(true)
  })

  it('persists a library independently of old visits and merges edits or removals from another tab', () => {
    const state = profile()
    const one = reduceGym(state.gym, { op: 'saveRoutine', routine: a }, at)!
    const two = reduceGym(one, { op: 'saveRoutine', routine: b }, at)!
    const edited = reduceGym(one, { op: 'saveRoutine', routine: { ...a, name: 'Midweek pull', anchors: ['cable-row'] } }, at + 500)!
    const combined = mergeGym(two, edited)!
    expect(normalizeState(JSON.parse(JSON.stringify({ ...state, gym: combined }))).gym?.routines).toEqual(combined.routines)
    expect(combined.routines?.find((r) => r.id === a.id)).toMatchObject({ name: 'Midweek pull', anchors: ['cable-row'] })
    expect(readRoutine({ ...a, anchors: ['cable-row', 'db-bench-press', 'cable-row', 'missing'] })?.anchors).toEqual(['cable-row'])
    const removed = reduceGym(combined, { op: 'deleteRoutine', id: a.id }, at + 800)!
    expect(mergeGym(one, removed)?.routines?.map((r) => r.id)).toEqual([b.id])
    const plan = build(b)
    const draft = { id: 'visit', name: b.name, routine: b, locationId: GYM_PLACE.id, startedAt: at,
      items: plan.items.map((it) => draftItemFromPlan(it, GYM_PLACE, [])) }
    draft.items[0].sets[0] = { ...draft.items[0].sets[0], done: true, at }
    const partial = sessionFromDraft(draft, at + 60000)
    const saved = sanitizeGym({ ...removed, sessions: [partial] })!.sessions[0]
    expect(resumePartial(saved, [], GYM_PLACE, at + 120000)?.routine).toEqual(b)
    expect(nextFocus([saved], at + 120000)).toBe('lower')
    expect(saved.exercises[0].sets).toHaveLength(1)
  })

  it('hands today’s selected routine from the shared plan to the same lifting block after an opener', () => {
    const state = profile()
    state.gym = reduceGym(state.gym, { op: 'saveRoutine', routine: a }, at)
    const week = weekForChoice(state, { kind: 'gym', gymFocus: 'pull', routineId: a.id, minutes: 50, placeId: GYM_PLACE.id }, at)
    expect(gymPreset(week.days[0].plan.gym!).routine).toEqual(a)
    expect(week.days.slice(1).some((d) => d.plan.gym?.routine)).toBe(false)
  })

  it('seeds the day with the routine duration and keeps an explicit visit change across an edit or a blank template', () => {
    const state = profile()
    state.gym = reduceGym(state.gym, { op: 'saveRoutine', routine: b }, at)
    const selected = chooseGymRoutine({ minutes: 55, placeId: GYM_PLACE.id }, b)
    const week = weekForChoice(state, selected, at)
    expect(week.days[0].plan.minutes).toBe(40)
    expect(week.days[0].plan.gym?.minutes).toBe(40)
    const shorter = chooseGymRoutine({ ...selected, minutes: 37 }, { ...b, defaultMinutes: 44 }, b.defaultMinutes)
    expect(weekForChoice(state, shorter, at).days[0].plan.gym?.minutes).toBe(37)
    expect(chooseGymRoutine(shorter, a, b.defaultMinutes).minutes).toBe(37)
    expect(chooseGymRoutine(selected, a, b.defaultMinutes).minutes).toBe(40)
    expect(chooseGymRoutine({ minutes: 51 }, a).minutes).toBe(51)
    for (const invalid of [14, 241, 40.5, '40', null]) expect(readRoutine({ ...b, defaultMinutes: invalid })).toEqual({ ...b, defaultMinutes: undefined })
    expect(build({ ...b, defaultMinutes: 130 }, { minutes: 130 }).cappedAt).toBe(60)
  })

  it('creates and edits a named routine on Gym, reloads it, starts the real player and removes it from the library', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    localStorage.setItem('planchelab.v1', JSON.stringify(profile()))
    const mount = () => render(<StoreProvider><GymHub /></StoreProvider>)
    mount()
    const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
    click('New routine')
    fireEvent.change(screen.getByLabelText('Routine name'), { target: { value: 'Pull A' } })
    fireEvent.change(screen.getByLabelText('Workout split'), { target: { value: 'pull' } })
    const duration = screen.getByLabelText('Default minutes (optional)')
    fireEvent.change(duration, { target: { value: '40.5' } })
    expect((screen.getByRole('button', { name: 'Save routine' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(duration, { target: { value: '40' } })
    fireEvent.change(screen.getByLabelText('Search anchor exercises'), { target: { value: 'hammer curl' } })
    fireEvent.click(within(screen.getByRole('list', { name: 'Available anchor exercises' })).getByRole('button', { name: 'Hammer curl' }))
    click('Save routine')
    expect(screen.getByRole('option', { name: 'Pull A · Pull · 40 min' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '40 min', pressed: true })).toBeTruthy()
    click('Other time')
    fireEvent.change(screen.getByLabelText('Minutes available today'), { target: { value: '37' } })
    click('Set time')
    click('Edit routine')
    fireEvent.change(screen.getByLabelText('Routine name'), { target: { value: 'Weekend back' } })
    click('Save routine')
    cleanup(); mount()
    expect((screen.getByLabelText('Saved routines') as HTMLSelectElement).selectedOptions[0].text).toBe('Weekend back · Pull · 40 min')
    expect(screen.getByRole('button', { name: '37 min', pressed: true })).toBeTruthy()
    expect(screen.getByText('Routine anchor')).toBeTruthy()
    click('Start session'); click(/nothing hurts.*start/i)
    const draft = loadDraft()!
    expect(draft).toMatchObject({ name: 'Weekend back', planMinutes: 37, routine: { focus: 'pull', defaultMinutes: 40, anchors: ['hammer-curl'] } })
    expect(draft.items.some((it) => it.exerciseId === 'hammer-curl')).toBe(true)
    cleanup(); saveDraft(null); mount()
    click('Edit routine'); click('Remove routine'); click('Confirm removal')
    expect(screen.queryByRole('option', { name: /Weekend back/ })).toBeNull()
  }, 60_000)
})

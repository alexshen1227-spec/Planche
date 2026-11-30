// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Library } from '../../views/Library'
import { GYM_EXERCISE_BY_ID, jointsToRest, type LocationEquipment } from '../../data/gym/exercises'
import { makeAthlete } from '../plan/wholeAthleteLoop'
import { StoreProvider } from '../store'
import { canDoHere } from './availability'
import { bodyweightCapacity, readyForBodyweight } from './bodyweight'
import { buildGymSession } from './builder'
import { isLongHeadExtension } from './focus'
import type { GymFocus } from './focus'
import type { GymLocation, GymSession } from './types'

const at = new Date(2027, 0, 11, 16).getTime()
const goals = { skills: 0, strength: 4, physique: 4, power: 0, endurance: 0 }
const athlete = () => makeAthlete({ skills: [], birthYear: 2011, active: 'gym', prefs: { goals } })
const place = (...equipment: LocationEquipment[]): GymLocation => ({ id: 'studio', name: 'Studio', unit: 'kg', equipment, updatedAt: at })
const pull = 'foot-assisted-smith-pull-up', press = 'single-arm-kb-floor-press', extension = 'incline-bodyweight-triceps-extension'
const plan = (focus: GymFocus, location: GymLocation, anchor?: string) => buildGymSession({ focus, location, now: at, minutes: 40, youth: true,
  sessions: [], goals, capacity: bodyweightCapacity(athlete(), at), ...(anchor ? { routine: { id: 'limited', name: 'At the studio', focus, anchors: [anchor], updatedAt: at } } : {}) })
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

it('fills a novice Smith-only Pull with separate vertical and horizontal compounds and keeps assisted reps distinct from strict reps', () => {
  const state = athlete()
  const built = plan('pull', place('smith-machine'))
  expect(built.items.slice(0, 2).map((it) => it.exerciseId)).toEqual([pull, 'inverted-row'])
  expect(built.items[0].sets).toBe(2)
  expect(built.items[0].plan.targetRpe).toBeLessThanOrEqual(7)
  expect(built.items.reduce((n, it) => n + it.sets, 0)).toBeLessThanOrEqual(built.setLimit!)
  expect(canDoHere(pull, place('squat-rack'))).toBe(false)
  expect(jointsToRest(pull)).toEqual(expect.arrayContaining(['knees', 'elbows', 'shoulders', 'wrists']))
  state.gym!.sessions = [4, 2].map((days): GymSession => {
    const time = at - days * 86400000
    return { id: `assist-${days}`, name: 'Pull', locationId: 'studio', startedAt: time - 10000, endedAt: time, exercises: [{ exerciseId: pull, repRange: [6, 8],
      sets: [{ reps: 8, rpe: 7, at: time - 1000 }, { reps: 8, rpe: 7, at: time }] }] }
  })
  const capacity = bodyweightCapacity(state, at)
  expect(capacity.base.pullups).toBeUndefined()
  expect(capacity.pullupTrial).toBe(1)
  expect(readyForBodyweight('weighted-pull-up', capacity)).toBe(false)
})

it('allows a single-bell horizontal press and a bodyweight long-head extension only with suitable kit', () => {
  expect(canDoHere(press, place('kettlebells'))).toBe(true)
  expect(canDoHere(press, place('dumbbells'))).toBe(false)
  expect(GYM_EXERCISE_BY_ID[press]).toMatchObject({ pattern: 'horizontal-press', unilateral: true, stepFrom: 'kettlebells' })
  expect(jointsToRest(press)).not.toContain('ankles')
  expect(plan('upper', place('kettlebells'), press).items.some((it) => it.exerciseId === press)).toBe(true)
  expect(isLongHeadExtension(GYM_EXERCISE_BY_ID[extension])).toBe(true)
  expect(canDoHere(extension, place('floor'))).toBe(false)
  expect(canDoHere(extension, place('box'))).toBe(true)
  expect(jointsToRest(extension)).toEqual(expect.arrayContaining(['wrists', 'elbows', 'shoulders', 'ankles']))
  expect(plan('push', place('bench')).items.some((it) => it.exerciseId === extension)).toBe(true)
})

it('makes setup, scaling and logging guidance searchable from the normal Learn screen', () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  localStorage.setItem('planchelab.v1', JSON.stringify(athlete()))
  render(<StoreProvider><Library /></StoreProvider>)
  for (const [id, cue, tracking] of [[pull, /safety stops/, /same height with similar help/], [press, /outside of your forearm/, /weight of one kettlebell/],
    [extension, /higher support/, /all three triceps heads/i]] as const) {
    const name = GYM_EXERCISE_BY_ID[id].name
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search exercises' }), { target: { value: name } })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`${name}, gym exercise`) }))
    const guide = within(screen.getByRole('dialog', { name: `${name} exercise guide` }))
    expect(guide.getByText(cue)).toBeTruthy()
    expect(guide.getByText(tracking)).toBeTruthy()
    fireEvent.click(guide.getByRole('button', { name: /close/i }))
  }
})

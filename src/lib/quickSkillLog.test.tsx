// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppState } from '../types'
import { Train } from '../views/Train'
import { QuickSkillLog } from '../components/QuickSkillLog'
import { StoreProvider, normalizeState } from './store'
import { makeAthlete } from './plan/wholeAthleteLoop'
import { progressTotals } from './progressTotals'
import { qualifyingProgress } from './progression'
import { setsCsv } from './exportImport'
import { openBackupWorkouts } from './backupWorkouts'
import { sessionDurationSec } from './stats'
import { skillSessionName, skillVisitsBetween } from './skillSession'
import { QUICK_SKILL_DRAFT_KEY, OUTSIDE_DRAFT_KEY, STORAGE_KEY } from './storageKeys'
import { DEFAULT_QUICK_NAME, logQuickSet, newQuickSkillDraft, quickSkillSession, readQuickSkillDraft, repeatQuickSession } from './quickSkillLog'

const now = new Date(2026, 10, 23, 23, 59).getTime()
const athlete = () => makeAthlete({ skills: ['planche'], steps: { planche: 'straddle' }, birthYear: 2010, kit: ['floor'] })
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY)!) as AppState
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const mount = () => render(<StoreProvider><QuickSkillLog /></StoreProvider>)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem(STORAGE_KEY, JSON.stringify(athlete()))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('creates one named session from the Calisthenics tab, timestamps each set and repeats only its structure', () => {
  render(<StoreProvider><Train startWorkout={() => {}} /></StoreProvider>)
  click('Quick log')
  change('Session name (optional)', '  Saturday rings  ')
  change('Place', 'gym')
  click('Parallettes')
  change('Effort (RPE)', '7')
  change('Assistance', 'none')
  click('Time hold')
  vi.setSystemTime(now + 3200)
  click(/Stop hold/)
  expect((screen.getByLabelText('Hold (seconds)') as HTMLInputElement).value).toBe('3.2')
  click('Log set')
  click('Add exercise')
  change('Find an exercise', 'pushups')
  change('Sets', '2')
  click(/^Push-Up Reps$/)
  change('Reps', '8')
  vi.setSystemTime(now + 90_000)
  click('Log set')
  change('Reps', '7')
  vi.setSystemTime(now + 180_000)
  click('Log set')
  expect(stored().sessions).toHaveLength(0)
  click('Finish session · 3 sets')
  const state = stored()
  expect(state.sessions).toHaveLength(1)
  const [session] = state.sessions
  expect(session).toMatchObject({ workoutName: 'Quick Log', quickName: 'Saturday rings', placeId: 'gym',
    startedAt: now, endedAt: now + 180_000, sets: [
      { exerciseId: 'straddle-planche', kind: 'hold', value: 3.2, at: now + 3200, surface: 'parallettes', rpe: 7, assist: 'none', timing: { method: 'stopwatch' } },
      { exerciseId: 'pushup', kind: 'reps', value: 8, at: now + 90_000 },
      { exerciseId: 'pushup', kind: 'reps', value: 7, at: now + 180_000 },
    ] })
  expect(skillSessionName(session)).toBe('Saturday rings')
  expect(setsCsv(state)).toContain('Saturday rings')
  expect(skillVisitsBetween(state.sessions, now, Date.now() + 1).map((v) => v.sets.length)).toEqual([1, 2])
  expect(qualifyingProgress(state, 'straddle').value).toBe(0)
  expect(progressTotals(state)).toMatchObject({ skillSessions: 1, skillSets: 3, skillHoldSec: 3 })
  expect(normalizeState(state).sessions[0]).toEqual(session)
  expect(localStorage.getItem(QUICK_SKILL_DRAFT_KEY)).toBeNull()
  cleanup()
  mount()
  click('Quick log')
  change('Reuse a session', session.id)
  const reused = readQuickSkillDraft(stored())!
  expect(reused.id).not.toBe(session.id)
  expect(reused.rows.map((s) => s.exerciseId)).toEqual(['straddle-planche', 'pushup', 'pushup'])
  expect(reused.rows.every((s) => !s.value && !s.at && !s.rpe)).toBe(true)
  expect(reused.name).toBe('Saturday rings')
  expect(screen.queryByRole('button', { name: /Finish session/ })).toBeNull()
  expect(stored().sessions).toHaveLength(1)
})

it('resumes in-progress edits after a reload, alternates sides and saves only performed sets', () => {
  localStorage.setItem(OUTSIDE_DRAFT_KEY, 'unrelated')
  mount()
  click('Quick log')
  change('Exercise', 'one-leg-planche')
  change('Hold (seconds)', '4.7')
  expect((screen.getByRole('button', { name: 'Log set' }) as HTMLButtonElement).disabled).toBe(true)
  click('Left')
  change('Assistance', 'band')
  change('Support setup (optional)', 'Blue at hips')
  vi.setSystemTime(now + 5000)
  click('Log set')
  expect(screen.getByRole('button', { name: 'Right' }).getAttribute('aria-pressed')).toBe('true')
  change('Hold (seconds)', '1.25')
  const draft = readQuickSkillDraft(stored())!
  expect(openBackupWorkouts(stored())).toMatchObject([{ kind: 'quickSkill', id: draft.id, sets: 1, resumable: true }])
  cleanup()
  vi.setSystemTime(now + 125_000)
  render(<StoreProvider><QuickSkillLog resumeId={draft.id} /></StoreProvider>)
  expect((screen.getByLabelText('Hold (seconds)') as HTMLInputElement).value).toBe('1.25')
  expect((screen.getByRole('button', { name: /Finish session/ }) as HTMLButtonElement).disabled).toBe(true)
  change('Hold (seconds)', '3.9')
  vi.setSystemTime(now + 135_000)
  click('Log set')
  click(/^Set 1 /)
  change('Hold (seconds)', '4.5')
  click('Done editing')
  click('Add exercise')
  change('Find an exercise', 'push up')
  click(/^Push-Up Reps$/)
  click('Finish session · 2 sets')
  const [session] = stored().sessions
  expect(session.quickName).toBe(DEFAULT_QUICK_NAME)
  expect(session.sets).toMatchObject([
    { side: 'left', assist: 'band', assistNote: 'Blue at hips', value: 4.5, at: now + 5000 },
    { side: 'right', assist: 'band', assistNote: 'Blue at hips', value: 3.9, at: now + 135_000 },
  ])
  expect(sessionDurationSec(session)).toBe(15)
  expect(localStorage.getItem(OUTSIDE_DRAFT_KEY)).toBe('unrelated')
  localStorage.setItem(QUICK_SKILL_DRAFT_KEY, JSON.stringify(draft))
  expect(readQuickSkillDraft(stored())).toBeNull()
  expect(openBackupWorkouts(stored())).toHaveLength(0)
})

it('offers a separate calisthenics log with skills off and never auto-logs an interrupted timer', () => {
  const state = athlete()
  state.gym!.prefs!.goals.skills = 0
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  render(<StoreProvider><Train startWorkout={() => {}} /></StoreProvider>)
  click('Log a calisthenics session')
  change('Hold (seconds)', '3.6')
  click('Time hold')
  cleanup()
  vi.setSystemTime(now + 86_400_000)
  mount()
  click('Resume calisthenics log')
  const dialog = within(screen.getByRole('dialog', { name: 'Calisthenics quick log' }))
  expect(dialog.getByText(/timer was interrupted/)).toBeTruthy()
  expect((dialog.getByLabelText('Hold (seconds)') as HTMLInputElement).value).toBe('')
  expect(dialog.queryByRole('button', { name: /Finish session/ })).toBeNull()
  click('Discard unfinished log')
  click('Discard session')
  expect(readQuickSkillDraft(stored())).toBeNull()
  expect(stored().sessions).toHaveLength(0)
})

it('carries band, surface and alternating sides through a queued group and excludes time in the background', () => {
  mount()
  click('Quick log')
  click('Add exercise')
  change('Find an exercise', 'one leg planche')
  change('Sets', '3')
  click(/One-Leg Ext\. Planche Hold/i)
  click('Left')
  click('Parallettes')
  change('Assistance', 'band')
  change('Support setup (optional)', 'Blue at hips')
  change('Hold (seconds)', '4.7')
  click('Log set')
  expect(readQuickSkillDraft(stored())?.rows).toMatchObject([
    { side: 'left', surface: 'parallettes', assist: 'band' },
    { side: 'right', surface: 'parallettes', assist: 'band', assistNote: 'Blue at hips' },
    { side: 'left', surface: 'parallettes', assist: 'band', assistNote: 'Blue at hips' },
  ])
  click('Time hold')
  const visibility = vi.spyOn(document, 'visibilityState', 'get')
  try {
    vi.setSystemTime(now + 1000)
    visibility.mockReturnValue('hidden')
    fireEvent(document, new Event('visibilitychange'))
    vi.setSystemTime(now + 7_201_000)
    visibility.mockReturnValue('visible')
    fireEvent(document, new Event('visibilitychange'))
  } finally { visibility.mockRestore() }
  expect(screen.getByText(/timer was interrupted/)).toBeTruthy()
  click('Time hold')
  vi.setSystemTime(now + 7_205_000)
  click(/Stop hold/)
  change('Hold (seconds)', '3.7')
  click('Log set')
  click('Finish session · 2 sets')
  const [s] = stored().sessions
  expect(s.sets[1]).toMatchObject({ assist: 'band', surface: 'parallettes', side: 'right', value: 3.7, timing: { method: 'edited' } })
  expect(stored().prs['one-leg-planche']).toBeUndefined()
  expect(sessionDurationSec(s)).toBe(5)
})

it('keeps repeated timestamps distinct and ignores corrupt or stale drafts', () => {
  const state = athlete()
  const d = newQuickSkillDraft(state, 'practice', now)
  d.rows[0].value = '3'
  const one = logQuickSet(d, now)
  one.rows[1].value = '2.3'
  const two = logQuickSet(one, now)
  const saved = quickSkillSession(state, two, now)!
  expect(saved.sets.map((s) => s.at)).toEqual([now, now + 1])
  expect(repeatQuickSession(two, saved)).toBe(two)
  expect(quickSkillSession({ ...state, epoch: 'replaced' }, two, now)).toBeNull()
  for (const broken of [{ selected: -1 }, { epoch: 'replaced' }, { rows: [null] }, { rows: [{ ...d.rows[0], exerciseId: 'toString' }] }]) {
    localStorage.setItem(QUICK_SKILL_DRAFT_KEY, JSON.stringify({ ...two, ...broken }))
    expect(readQuickSkillDraft(state)).toBeNull()
  }
})

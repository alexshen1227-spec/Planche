// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppState, Session, SetLog } from '../types'
import { Train } from '../views/Train'
import { SideRecords } from '../components/SideRecords'
import { EXERCISE_BY_ID } from '../data/exercises'
import { StoreProvider, normalizeState, reducer } from './store'
import { makeAthlete } from './plan/wholeAthleteLoop'
import { progressTotals } from './progressTotals'
import { qualifyingProgress } from './progression'
import { capacityOn } from './bridge'
import { adaptiveTarget } from './workingTarget'
import { lastAssistedPractice, reconcileAssistedRecords, sideRecord } from './records'
import { applySession } from './engine'
import { OUTSIDE_DRAFT_KEY, STORAGE_KEY } from './storageKeys'
import { readOutsideDraft } from './outsidePracticeDraft'

const now = new Date(2026, 10, 23, 12).getTime()
const yesterday = new Date(2026, 10, 22, 18, 30).getTime()
const athlete = () => makeAthlete({ skills: ['planche'], steps: { planche: 'straddle' }, birthYear: 2010, kit: ['floor'] })
const exerciseId = 'straddle-planche'
const hold = (value: number, assist: SetLog['assist'], at: number, surface: SetLog['surface'] = 'floor'): SetLog =>
  ({ at, value, target: value, kind: 'hold', exerciseId, section: 'main', surface, assist, timing: { method: 'edited' } })
const outside = (id: string, sets: SetLog[]): Session => ({ id, startedAt: sets[0].at, endedAt: sets[sets.length - 1].at,
  workoutName: 'Quick Log', workoutKind: 'auto', stepId: 'straddle', sets })
const stored = () => JSON.parse(localStorage.getItem(STORAGE_KEY)!) as AppState
function open() {
  fireEvent.click(screen.getByRole('button', { name: 'Log outside practice' }))
  return within(screen.getByRole('dialog', { name: 'Log outside practice' }))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('logs a mixed outside practice from Train, including a free hold, its aided back-off and a weaker-side attempt, at the real time and place', () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(athlete()))
  const mount = () => render(<StoreProvider><Train startWorkout={() => {}} /></StoreProvider>)
  const first = mount()
  const box = open()
  const change = (label: string, value: string) => fireEvent.change(box.getByLabelText(label), { target: { value } })
  const click = (name: string) => fireEvent.click(box.getByRole('button', { name }))
  const save = () => box.getByRole('button', { name: /^Save/ }) as HTMLButtonElement
  expect(save().disabled).toBe(true)
  change('Hold (seconds)', '3.2')
  click('Parallettes')
  change('Assistance', 'none')
  change('Effort (RPE)', '8')
  click('Add another set')
  expect(save().disabled).toBe(true)
  change('Hold (seconds)', '27.5')
  change('Assistance', 'band')
  change('Support setup (optional)', 'Blue band at hips')
  change('Effort (RPE)', '4')
  click('Add another set')
  change('Exercise', 'one-leg-planche')
  change('Hold (seconds)', '1.6')
  expect(save().disabled).toBe(true)
  click('Right')
  fireEvent.click(box.getByText('Practice time and place'))
  change('When you trained', '2026-11-24T12:00')
  expect(save().disabled).toBe(true)
  change('When you trained', '2026-11-22T18:30')
  change('Place', 'gym')
  click('Save 3 sets')
  const state = stored()
  const [s] = state.sessions
  expect(s).toMatchObject({ startedAt: yesterday, endedAt: yesterday + 2, savedAt: now, placeId: 'gym', workoutName: 'Quick Log' })
  expect(s.sets).toMatchObject([
    { exerciseId, value: 3.2, surface: 'parallettes', assist: 'none', rpe: 8, timing: { method: 'edited' } },
    { exerciseId, value: 27.5, assist: 'band', assistNote: 'Blue band at hips', surface: 'parallettes', rpe: 4 },
    { exerciseId: 'one-leg-planche', value: 1.6, side: 'right' },
  ])
  expect(s.sets[2].assistNote).toBeUndefined()
  expect(new Set(s.sets.map((set) => set.at)).size).toBe(3)
  expect(state.prs[exerciseId]).toMatchObject({ value: 3.2, bySurface: { parallettes: { value: 3.2 } } })
  expect(qualifyingProgress(state, 'straddle').value).toBe(0)
  expect(progressTotals(state)).toMatchObject({ skillSessions: 1, skillSets: 3, skillHoldSec: 32 })
  first.unmount()
  mount()
  expect(stored().sessions).toEqual(state.sessions)
  const blank = open()
  expect((blank.getByLabelText('Hold (seconds)') as HTMLInputElement).value).toBe('')
})

it('lets the athlete correct an earlier row and remove a row before saving one unassisted visit', () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(athlete()))
  render(<StoreProvider><Train startWorkout={() => {}} /></StoreProvider>)
  const box = open()
  const input = () => box.getByLabelText('Hold (seconds)')
  const set = (value: string) => fireEvent.change(input(), { target: { value } })
  const click = (name: string | RegExp) => fireEvent.click(box.getByRole('button', { name }))
  set('2.1'); click('Add another set'); set('4.3'); click(/^Set 1 /); set('2.4'); click(/^Set 2 /)
  click('Remove set 2')
  expect((input() as HTMLInputElement).value).toBe('2.4')
  click('Save set')
  expect(stored().sessions[0].sets).toMatchObject([{ value: 2.4 }])
  expect(stored().sessions).toHaveLength(1)
})

it('recovers an unfinished outside log on the next visit and credits the original day after midnight', () => {
  const late = new Date(2026, 10, 23, 23, 52).getTime()
  vi.setSystemTime(late)
  localStorage.setItem(STORAGE_KEY, JSON.stringify(athlete()))
  const mount = () => render(<StoreProvider><Train startWorkout={() => {}} /></StoreProvider>)
  mount()
  let editor = open()
  fireEvent.change(editor.getByLabelText('Hold (seconds)'), { target: { value: '3.2' } })
  fireEvent.click(editor.getByRole('button', { name: 'Add another set' }))
  fireEvent.change(editor.getByLabelText('Exercise'), { target: { value: 'one-leg-planche' } })
  fireEvent.click(editor.getByRole('button', { name: 'Left' }))
  fireEvent.change(editor.getByLabelText('Assistance'), { target: { value: 'band' } })
  fireEvent.change(editor.getByLabelText('Support setup (optional)'), { target: { value: 'Blue over the bar' } })
  const draft = readOutsideDraft(stored())!
  expect(draft).toMatchObject({ openedAt: late, selected: 1, rows: [{ value: '3.2' }, { value: '', side: 'left', assistNote: 'Blue over the bar' }] })
  expect(stored().sessions).toHaveLength(0)
  cleanup()

  vi.setSystemTime(late + 20 * 60_000)
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Resume outside practice' }))
  editor = within(screen.getByRole('dialog', { name: 'Log outside practice' }))
  expect((editor.getByLabelText('Support setup (optional)') as HTMLInputElement).value).toBe('Blue over the bar')
  fireEvent.change(editor.getByLabelText('Hold (seconds)'), { target: { value: '4.7' } })
  fireEvent.click(editor.getByRole('button', { name: 'Save 2 sets' }))
  const [session] = stored().sessions
  expect(session).toMatchObject({ id: draft.id, startedAt: late, endedAt: late + 1, savedAt: Date.now(),
    sets: [{ value: 3.2 }, { value: 4.7, side: 'left', assist: 'band' }] })
  expect(stored().sessions).toHaveLength(1)
  expect(localStorage.getItem(OUTSIDE_DRAFT_KEY)).toBeNull()
  expect(screen.getByRole('button', { name: 'Log outside practice' })).toBeTruthy()

  // A crash after the history write and before draft removal must never re-open or duplicate the visit.
  localStorage.setItem(OUTSIDE_DRAFT_KEY, JSON.stringify(draft))
  expect(readOutsideDraft(stored())).toBeNull()
})

it('keeps a draft when dismissing the editor, discards only on confirmation, and isolates replaced profiles', () => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(athlete()))
  render(<StoreProvider><Train startWorkout={() => {}} /></StoreProvider>)
  let editor = open()
  fireEvent.change(editor.getByLabelText('Hold (seconds)'), { target: { value: '2' } })
  fireEvent.click(editor.getByRole('button', { name: 'Close' }))
  fireEvent.click(screen.getByRole('button', { name: 'Resume outside practice' }))
  editor = within(screen.getByRole('dialog', { name: 'Log outside practice' }))
  fireEvent.click(editor.getByRole('button', { name: 'Discard unfinished log' }))
  fireEvent.click(editor.getByRole('button', { name: 'Keep editing' }))
  expect(readOutsideDraft(stored())?.rows[0].value).toBe('2')
  expect(readOutsideDraft({ ...stored(), epoch: 'replacement-profile' })).toBeNull()
  fireEvent.click(editor.getByRole('button', { name: 'Discard unfinished log' }))
  fireEvent.click(editor.getByRole('button', { name: 'Discard draft' }))
  expect(readOutsideDraft(stored())).toBeNull()
  expect(stored().sessions).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Log outside practice' })).toBeTruthy()
})

it('keeps long assisted holds out of free records, capacity and next-shape practice on save and reload', () => {
  const free = outside('free', [hold(3, 'none', yesterday)])
  const band = outside('band', [hold(30, 'band', now)])
  const first = applySession(athlete(), free).next
  const { next, events } = applySession(first, band)
  expect(events.prs).toEqual([])
  expect(next.prs[exerciseId].value).toBe(3)
  expect(capacityOn(next, 'straddle')).toBe(3)
  expect(adaptiveTarget(next, 'straddle', now)).toBe(adaptiveTarget(first, 'straddle', now))
  expect(qualifyingProgress(next, 'straddle').value).toBe(0)
  const old = { ...next, prs: { ...next.prs, [exerciseId]: { value: 30, at: now, bySurface: { floor: { value: 30, at: now } } } } }
  const loaded = normalizeState(JSON.parse(JSON.stringify(old)))
  expect(loaded.prs).toEqual(first.prs)
  expect(loaded.sessions[1].sets[0].value).toBe(30)
  expect(capacityOn(loaded, 'straddle')).toBe(3)
})

it('retains unrelated and source-less legacy marks while removing assisted-only marks in the affected setup', () => {
  const assisted = outside('aid', [hold(40, 'feet', yesterday, 'parallettes')])
  const floor = { value: 6, at: yesterday - 60_000 }
  const old = { [exerciseId]: { value: 40, at: yesterday, bySurface: { floor, parallettes: { value: 40, at: yesterday } } },
    'adv-tuck-planche': { value: 5, at: yesterday } }
  const fixed = reconcileAssistedRecords(old, [assisted])
  expect(fixed[exerciseId]).toEqual({ ...floor, bySurface: { floor } })
  expect(fixed['adv-tuck-planche']).toBe(old['adv-tuck-planche'])
  expect(reconcileAssistedRecords(fixed, [assisted])).toBe(fixed)
  expect(reconcileAssistedRecords({ [exerciseId]: { value: 40, at: yesterday } }, [assisted])[exerciseId]).toBeUndefined()
  const both = outside('mixed', [hold(40, 'none', yesterday - 1), hold(40, 'partner', yesterday)])
  expect(reconcileAssistedRecords({ [exerciseId]: { value: 40, at: yesterday } }, [both])[exerciseId]?.value).toBe(40)
})

it('records assisted work on each side and retains a supported practice exercise under its own movement ID', () => {
  const source = outside('mixed', [
    { ...hold(4, 'none', yesterday), exerciseId: 'one-leg-planche', side: 'right' },
    { ...hold(28, 'partner', now - 1), exerciseId: 'one-leg-planche', side: 'right' },
    { ...hold(20, undefined, now), exerciseId: 'band-straddle-planche' },
  ])
  const state = applySession(athlete(), source).next
  expect(sideRecord(state.sessions, 'one-leg-planche', 'right', 'floor')).toBe(4)
  expect(sideRecord(state.sessions, 'one-leg-planche', 'left')).toBeUndefined()
  expect(state.prs['band-straddle-planche']?.value).toBe(20)
  expect(state.prs[exerciseId]).toBeUndefined()
})

it('shows left and right records by surface and keeps a higher legacy record whose side is unknown', () => {
  const id = 'one-leg-planche'
  const sets: SetLog[] = [
    { ...hold(14, 'none', yesterday), exerciseId: id, side: 'left' },
    { ...hold(2, 'none', yesterday + 1), exerciseId: id, side: 'right' },
    { ...hold(40, 'band', yesterday + 2), exerciseId: id, side: 'right' },
    { ...hold(5, 'none', now, 'parallettes'), exerciseId: id, side: 'right' },
  ]
  render(<SideRecords exercise={EXERCISE_BY_ID[id]} sessions={[outside('one-leg', sets)]}
    record={{ value: 15, at: now, bySurface: { floor: { value: 15, at: now } } }} />)
  const scope = within(screen.getByRole('group', { name: 'Best on each side' }))
  expect(scope.getByText('Floor').parentElement?.textContent).toContain('Left · 14sRight · 2sSide unrecorded · 15s')
  expect(scope.getByText('Parallettes').parentElement?.textContent).toContain('Left · UnrecordedRight · 5s')
})

it('inserts a backdated hand entry chronologically, keeping the first date a tied record was achieved', () => {
  const today = outside('today', [hold(5, 'none', now)])
  const prior = outside('yesterday', [hold(5, 'none', yesterday)])
  const latest = reducer(athlete(), { type: 'SAVE_SESSION', session: today })
  const backfilled = reducer(latest, { type: 'SAVE_SESSION', session: prior })
  expect(backfilled.sessions.map((s) => s.id)).toEqual(['yesterday', 'today'])
  expect(backfilled.prs[exerciseId].at).toBe(yesterday)
})

it('recalls the last matching band practice separately from other places, anchors, sides and amounts of help', () => {
  const source = { ...hold(11, 'band', yesterday), side: 'left' as const, assistNote: 'Blue at hips' }
  const session = { ...outside('a', [source]), placeId: 'gym' }
  const different: SetLog[] = [
    { ...source, side: 'right' }, { ...source, assistNote: 'Blue at feet' }, { ...source, assist: 'partner' },
    { ...source, placeId: 'home' }, { ...source, surface: 'parallettes' }, { ...source, repaired: ['assist'] },
    { ...source, section: 'warmup' }, { ...source, assistNote: undefined },
  ].map((v, i) => ({ ...v as SetLog, value: 25 + i, at: yesterday + 1000 + i }))
  const history = [{ ...session, sets: [source, ...different] }]
  const setup = { ...source, assistNote: '  blue AT hips ', placeId: 'gym' }
  expect(lastAssistedPractice(history, setup, now)?.value).toBe(11)
  expect(lastAssistedPractice(history, setup, yesterday - 1)).toBeUndefined()
  expect(lastAssistedPractice(history, { ...setup, assistNote: '' }, now)).toBeUndefined()
})

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { BackupButton } from '../components/BackupButton'
import { Settings } from '../views/Settings'
import { Onboarding } from '../views/Onboarding'
import { BACKUP_RESUME_EVENT, openBackupWorkouts, sameOpenWorkouts } from './backupWorkouts'
import { SKILL_DRAFT_KEY, loadDraft as skillDraft } from './draft'
import { exportData, OpenWorkBeforeExport, restoreTrainingBackup } from './exportImport'
import { GYM_DRAFT_KEY, saveDraft, sessionFromDraft, type GymDraft } from './gym/draft'
import { defaultGym, reduceGym } from './gym/state'
import { initialState, StoreProvider } from './store'

const athlete = () => ({ ...initialState(), onboarded: true, gym: defaultGym(['floor'], 'kg', Date.now()) })
function putWorkouts(epoch: string | undefined) {
  const at = Date.now() - 10000
  const gym: GymDraft = { epoch, id: 'open-pull', name: 'Pull A', locationId: 'home', startedAt: at,
    rest: { until: at + 60000, total: 90 }, items: [{ exerciseId: 'lat-pulldown', plan: { range: [6, 10], targetRpe: 7 }, restSec: 90, unit: 'kg',
      sets: [{ done: true, reps: 6, load: 18, at }, { done: false, reps: 6, load: 18 }] }] }
  saveDraft(gym)
  localStorage.setItem(SKILL_DRAFT_KEY, JSON.stringify({ epoch, v: 2, sessionId: 'open-skill', startedAt: at, savedAt: at,
    workout: { name: 'Practice A', blocks: [] }, logs: [{ exerciseId: 'tuck-planche', kind: 'hold', section: 'main', value: 6, target: 8, at }], phase: 'rest' }))
  return gym
}

beforeEach(() => { vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) })
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('requires an export choice for both kinds, including changed weights, and exports a saved partial once', async () => {
  const state = athlete(), draft = putWorkouts(state.epoch)
  const reviewed = openBackupWorkouts(state)
  expect(reviewed.map(({ name, sets }) => [name, sets])).toEqual([['Pull A', 1], ['Practice A', 1]])
  expect(openBackupWorkouts({ ...state, epoch: 'another dataset' })).toEqual([])
  await expect(exportData(state)).rejects.toBeInstanceOf(OpenWorkBeforeExport)
  await expect(exportData(state, true)).rejects.toBeInstanceOf(OpenWorkBeforeExport)
  draft.items[0].sets[0].load = 19
  saveDraft(draft)
  expect(sameOpenWorkouts(reviewed, openBackupWorkouts(state))).toBe(false)
  await expect(exportData(state, true, reviewed)).rejects.toBeInstanceOf(OpenWorkBeforeExport)
  const commit = vi.fn(() => true)
  expect(await restoreTrainingBackup(state, [], commit, { reviewed, getState: () => state })).toBe(false)
  expect(commit).not.toHaveBeenCalled()
  expect(localStorage.getItem(GYM_DRAFT_KEY)).toContain('19')
  const downloaded = vi.fn((_blob: Blob) => 'blob:unit-test')
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: downloaded, revokeObjectURL: vi.fn() }))
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  expect(await exportData(state, true, openBackupWorkouts(state))).toBe(true)
  expect(downloaded).toHaveBeenCalledTimes(1)
  const partial = sessionFromDraft(draft, Date.now())
  const next = { ...state, gym: reduceGym(state.gym, { op: 'saveSession', session: partial }) }
  saveDraft(null); localStorage.removeItem(SKILL_DRAFT_KEY)
  expect(await exportData(next, true)).toBe(false)
  const file: Blob = downloaded.mock.lastCall![0]
  const data = JSON.parse(await file.text())
  expect(data.gym.sessions).toHaveLength(1)
  expect(data.gym.sessions[0].exercises[0].sets).toEqual([expect.objectContaining({ reps: 6, kg: 19 })])
  expect(data.gym.sessions[0].remaining.items[0].sets).toHaveLength(1)
})

it('offers the selected open workout directly from the backup button', async () => {
  const state = athlete(); putWorkouts(state.epoch)
  localStorage.setItem('planchelab.v1', JSON.stringify(state))
  render(<StoreProvider><BackupButton className="">Back up</BackupButton></StoreProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Back up' }))
  const sheet = await screen.findByRole('dialog', { name: 'Save open workouts before backing up' })
  expect(within(sheet).getAllByText(/1 logged set/)).toHaveLength(2)
  const resume = vi.fn((event: Event) => event.preventDefault())
  window.addEventListener(BACKUP_RESUME_EVENT, resume, { once: true })
  fireEvent.click(within(sheet).getByRole('button', { name: 'Open calisthenics workout' }))
  expect((resume.mock.calls[0][0] as CustomEvent).detail).toEqual({ id: 'open-skill', kind: 'skill' })
  expect(openBackupWorkouts(state)).toHaveLength(2)
})

it.each(['Settings', 'Onboarding'])('%s explicitly reviews both open workouts on a device with zero saved sessions', async (where) => {
  const state = athlete()
  if (where === 'Onboarding') state.onboarded = false
  localStorage.setItem('planchelab.v1', JSON.stringify(state))
  putWorkouts(state.epoch)
  const imported = { ...athlete(), name: 'Restored athlete' }
  const file = new File([JSON.stringify(imported)], 'backup.json', { type: 'application/json' })
  const view = render(<StoreProvider>{where === 'Settings' ? <Settings go={vi.fn()} /> : <Onboarding />}</StoreProvider>)
  const choose = () => fireEvent.change(view.container.querySelector<HTMLInputElement>('input[type=file][accept*="json"]')!, { target: { files: [file] } })
  choose()
  expect((await screen.findByLabelText('Replace these open workouts') as HTMLInputElement).checked).toBe(false)
  const confirm = screen.getByRole('button', { name: 'Replace my data' }) as HTMLButtonElement
  expect(screen.getAllByText(/1 logged set/)).toHaveLength(2)
  expect(confirm.disabled).toBe(true)
  const dialog = screen.getByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(openBackupWorkouts(state)).toHaveLength(2)
  choose()
  const again = await screen.findByLabelText('Replace these open workouts')
  expect((again as HTMLInputElement).checked).toBe(false)
  fireEvent.click(again)
  fireEvent.click(screen.getByRole('button', { name: 'Replace my data' }))
  await waitFor(() => expect(JSON.parse(localStorage.getItem('planchelab.v1')!).name).toBe('Restored athlete'))
  expect(openBackupWorkouts(state)).toEqual([])
})

it.each([[6.4, 7.1], [0, 1.8]])('offers a first hold credited at %s seconds until the athlete resolves it', (interrupted, interruptedRaw) => {
  const state = athlete(), now = Date.now()
  localStorage.setItem(SKILL_DRAFT_KEY, JSON.stringify({ epoch: state.epoch, v: 2, sessionId: 'first-set', savedAt: now, startedAt: now - 10000,
    workout: { name: 'Balance' }, logs: [], phase: 'ready', wasHolding: false, interrupted, interruptedRaw }))
  expect(openBackupWorkouts(state)).toEqual([expect.objectContaining({ sets: 0, pendingHold: true, resumable: true })])
  expect(skillDraft(now, state.epoch)?.interrupted).toBe(interrupted)
  const twoDaysLater = now + 48 * 3_600_000
  expect(openBackupWorkouts(state, twoDaysLater)).toEqual([expect.objectContaining({ sets: 0, pendingHold: true, resumable: true })])
  expect(skillDraft(twoDaysLater, state.epoch)?.interruptedRaw).toBe(interruptedRaw)
})

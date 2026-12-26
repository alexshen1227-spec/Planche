// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { initialState, StoreProvider } from '../lib/store'
import { Onboarding } from './Onboarding'

const storageKey = 'planchelab.v1'
const current = () => JSON.parse(localStorage.getItem(storageKey)!)

function backup(name: string, changes: Record<string, unknown>[] = []) {
  const at = Date.now() - 86_400_000
  const set = { exerciseId: 'tuck-planche', at: at + 30_000, value: 6, target: 8, kind: 'hold', section: 'main' }
  const session = { id: 'tuesday', startedAt: at, endedAt: at + 600_000, workoutName: 'Tuesday practice', workoutKind: 'auto', stepId: 'tuck',
    sets: [set, ...changes.map((patch, i) => ({ ...set, at: set.at + (i + 1) * 60_000, ...patch }))] }
  const data = { ...initialState(), name, onboarded: true, sessions: [session] }
  return new File([JSON.stringify(data)], 'fitness-lab-training.json', { type: 'application/json' })
}

function openWelcome() {
  const view = render(<StoreProvider><Onboarding /></StoreProvider>)
  const picker = view.container.querySelector<HTMLInputElement>('input[type=file][accept*="json"]')!
  return (file: File) => fireEvent.change(picker, { target: { files: [file] } })
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  localStorage.setItem(storageKey, JSON.stringify({ ...initialState(), name: 'New phone' }))
})
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals() })

it('reviews what a file will lose on a fresh device and clears that decision for the next file', async () => {
  const choose = openWelcome()
  choose(backup('First file', [{ value: '4' }]))
  const first = within(await screen.findByRole('dialog', { name: 'Review backup' }))
  expect(first.getByText('1 set dropped (value is not a number)')).toBeTruthy()
  expect((first.getByRole('button', { name: 'Restore backup' }) as HTMLButtonElement).disabled).toBe(true)
  expect(current().name).toBe('New phone')
  fireEvent.click(first.getByRole('checkbox'))
  fireEvent.click(first.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(current().sessions).toHaveLength(0)

  choose(backup('Second file', [{ section: 'retired-section' }]))
  const next = within(await screen.findByRole('dialog', { name: 'Review backup' }))
  expect(next.getByText(/1 set kept as history with a field repaired/)).toBeTruthy()
  expect((next.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  const restore = next.getByRole('button', { name: 'Restore backup' }) as HTMLButtonElement
  expect(restore.disabled).toBe(true)
  fireEvent.click(next.getByRole('checkbox'))
  fireEvent.click(restore)
  await waitFor(() => expect(current().name).toBe('Second file'))
  expect(current().sessions[0].sets.map((set: { repaired?: string[] }) => set.repaired)).toEqual([undefined, ['section']])
})

it('restores a clean training file immediately on a fresh device', async () => {
  const choose = openWelcome()
  choose(backup('Full log'))
  await waitFor(() => expect(current().name).toBe('Full log'))
  expect(current().sessions[0].sets[0].value).toBe(6)
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('separately confirms a repair and replacement of a workout on the welcome screen', async () => {
  const at = Date.now() - 60_000
  localStorage.setItem('planchelab.draft', JSON.stringify({ v: 2, sessionId: 'open', startedAt: at, savedAt: at,
    phase: 'rest', workout: { name: 'Open practice', blocks: [] }, logs: [{ exerciseId: 'tuck-planche', at, kind: 'hold', section: 'main', value: 4, target: 4 }] }))
  const choose = openWelcome()
  choose(backup('Other phone', [{ value: 'four' }]))
  const sheet = within(await screen.findByRole('dialog', { name: 'Replace training on this device?' }))
  const replace = sheet.getByRole('button', { name: 'Replace my data' }) as HTMLButtonElement
  fireEvent.click(sheet.getByRole('checkbox', { name: /reviewed these changes/i }))
  expect(replace.disabled).toBe(true)
  expect(localStorage.getItem('planchelab.draft')).toContain('Open practice')
  fireEvent.click(sheet.getByRole('checkbox', { name: 'Replace these open workouts' }))
  expect(replace.disabled).toBe(false)
  fireEvent.click(replace)
  await waitFor(() => expect(current().name).toBe('Other phone'))
  expect(localStorage.getItem('planchelab.draft')).toBeNull()
  expect(current().sessions[0].sets).toHaveLength(1)
})

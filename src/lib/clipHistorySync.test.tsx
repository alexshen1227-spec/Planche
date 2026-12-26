// @vitest-environment jsdom
import { Blob as NativeBlob } from 'node:buffer'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TrainingApp from '../TrainingApp'
import type { Session } from '../types'
import { getClipBlob, listClips, restoreClipBackup, type BackupClip } from './clips'
import { restoreTrainingBackup } from './exportImport'
import { chooseClipPin } from './highlights'
import * as mirror from './persist'
import { STORAGE_KEY } from './storageKeys'
import { initialState, StoreProvider, useStore } from './store'

const day = 86_400_000
const noOp = () => {}
const at = Date.now() - 100 * day
function clip(key: string, when: number, pin?: { pinned: boolean; pinSource: 'manual' | 'auto' }): BackupClip {
  const blob = new Blob([`original bytes of ${key}`], { type: 'video/webm' })
  return { meta: { key, exerciseId: 'tuck-planche', at: when, seconds: 5, bytes: blob.size, ...pin }, blob }
}
function archive() {
  const old = clip('first-recording', at, { pinned: true, pinSource: 'auto' })
  const later = clip('latest-recording', at + day)
  const unused = clip('ordinary-old-video', at)
  const manual = clip('manual-pin', at, { pinned: true, pinSource: 'manual' })
  const off = clip('manual-unpin', Date.now(), { pinned: false, pinSource: 'manual' })
  const session: Session = { id: 'recovered-recordings', workoutName: 'Archived training', workoutKind: 'auto', stepId: 'tuck',
    startedAt: old.meta.at, endedAt: later.meta.at + 60_000, sets: [old, later].map(({ meta }) => ({
      exerciseId: meta.exerciseId, clipKey: meta.key, at: meta.at, kind: 'hold', section: 'main', value: 5, target: 5,
    })) }
  return { old, later, unused, manual, off, session }
}

type Store = ReturnType<typeof useStore>
function mountTab(training: boolean) {
  let current: Store
  function Contents() {
    current = useStore()
    return training ? <TrainingApp bench={null} onWorkoutChange={noOp} /> : null
  }
  const tab = render(<StoreProvider><Contents /></StoreProvider>)
  return { ...tab, store: () => current }
}

// Runs after every maintenance pass already in the pin queue, without changing a recording.
const settlePins = () => act(async () => { await chooseClipPin('missing', false) })
const bytes = async (item: BackupClip) => (await getClipBlob(item.meta.key))?.text()
const primary = () => localStorage.getItem(STORAGE_KEY)!

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('indexedDB', new IDBFactory())
  // fake-indexeddb uses structuredClone, which understands a native Blob.
  vi.stubGlobal('Blob', NativeBlob)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: noOp, removeEventListener: noOp }))
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...initialState(), onboarded: true, epoch: 'clip-history', rev: 10 }))
})
afterEach(async () => {
  act(() => window.dispatchEvent(new Event('pagehide')))
  cleanup()
  await chooseClipPin('missing', false)
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each(['startup sweep', 'later library event'] as const)('keeps recovered auto pins and archive bytes when the %s runs before the log storage event', async (order) => {
  const { old, later, unused, manual, off, session } = archive()
  // Both providers share the clip DB and primary storage. Deliver the storage notification separately, as browsers do.
  const writer = mountTab(false)
  let release!: () => void
  let acquired!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const waiting = new Promise<void>((resolve) => { acquired = resolve })
  let next = order === 'startup sweep'
  const locks = { request: async (name: string, fn: () => Promise<unknown>) => {
    if (name === 'planchelab-clip-pins' && next) { next = false; acquired(); await held }
    return fn()
  } }
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks }))
  const stale = mountTab(true)
  if (order === 'startup sweep') await waiting
  else await settlePins()
  try {
    await act(async () => {
      const before = writer.store().getState()
      expect(await restoreTrainingBackup({ ...before, sessions: [session] }, [old, later, unused, manual, off], (state) => {
        flushSync(() => writer.store().dispatch({ type: 'IMPORT_REPLACE', state, expectedRev: before.rev ?? 0 }))
        return writer.store().getState().epoch !== before.epoch
      })).toBe(true)
    })
    expect(JSON.parse(primary()).sessions.map((s: Session) => s.id)).toContain(session.id)
    expect(stale.store().state.sessions).toHaveLength(0)
    release()
    await settlePins()
    expect.soft((await listClips()).find((c) => c.key === old.meta.key)).toMatchObject({ pinned: true, pinSource: 'auto' })
    for (const c of [old, later, unused, manual, off]) expect.soft(await bytes(c)).toBe(await c.blob.text())

    const currentPrimary = primary()
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, newValue: currentPrimary, storageArea: localStorage })))
    expect(stale.store().state.sessions.map((s) => s.id)).toContain(session.id)
    await settlePins()
    const pins = await listClips()
    for (const c of [old, later]) {
      expect(pins.find((row) => row.key === c.meta.key)).toMatchObject({ pinned: true, pinSource: 'auto' })
      expect(await bytes(c)).toBe(await c.blob.text())
    }
    expect(pins.find((row) => row.key === manual.meta.key)).toMatchObject({ pinned: true, pinSource: 'manual' })
    expect(pins.find((row) => row.key === off.meta.key)).toMatchObject({ pinned: false, pinSource: 'manual' })
    if (order === 'startup sweep') expect(await getClipBlob(unused.meta.key)).toBeNull()
  } finally { release() }
})

it('waits for a newer on-device mirror before expiring recordings against a readable but older primary', async () => {
  const { old, later, unused, session } = archive()
  await restoreClipBackup([old, later, unused], () => true)
  expect(await mirror.writeMirror(JSON.stringify({ ...JSON.parse(primary()), sessions: [session], rev: 11 }))).toBe(true)
  const read = mirror.readMirror
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  vi.spyOn(mirror, 'readMirror').mockImplementationOnce(async () => { await held; return read() })
  const tab = mountTab(true)
  try {
    await settlePins()
    expect(tab.store().state.sessions).toHaveLength(0)
    for (const c of [old, later, unused]) expect(await bytes(c)).toBe(await c.blob.text())
    release()
    await waitFor(() => expect(tab.store().state.sessions.map((s) => s.id)).toContain(session.id))
    await settlePins()
    for (const c of [old, later]) expect(await bytes(c)).toBe(await c.blob.text())
    expect(await getClipBlob(unused.meta.key)).toBeNull()
  } finally { release() }
})

it('protects known mirror-only milestones while primary writes fail and resumes cleanup after a successful retry', async () => {
  const { old, later, unused, manual, off, session } = archive()
  const other = clip('another-auto-pin', at, { pinned: true, pinSource: 'auto' })
  const records = [old, later, unused, manual, off, other]
  expect(await mirror.writeMirror(JSON.stringify({ ...JSON.parse(primary()), sessions: [session], rev: 11 }))).toBe(true)
  localStorage.removeItem(STORAGE_KEY)
  await restoreClipBackup(records, () => true)
  const set = Storage.prototype.setItem
  const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === STORAGE_KEY) throw new DOMException('Storage full', 'QuotaExceededError')
    set.call(this, key, value)
  })
  const tab = mountTab(true)
  await waitFor(() => expect(tab.store().state.sessions.map((s) => s.id)).toContain(session.id))
  expect(tab.store().persist.primary).toBe('failed')
  await settlePins()
  const pins = await listClips()
  for (const c of [old, later, other]) expect(pins.find((row) => row.key === c.meta.key)).toMatchObject({ pinned: true, pinSource: 'auto' })
  for (const c of records) expect(await bytes(c)).toBe(await c.blob.text())
  full.mockRestore()
  act(() => tab.store().retrySave())
  await settlePins()
  for (const c of [old, later, manual, off]) expect(await bytes(c)).toBe(await c.blob.text())
  for (const c of [unused, other]) expect(await getClipBlob(c.meta.key)).toBeNull()
})

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Session } from '../types'
import { CLIPS_PER_EXERCISE, getClipBlob, listClips, readClipBackup, restoreClipBackup, saveClip, type BackupClip } from './clips'
import { chooseClipPin, syncMilestonePins } from './highlights'
import { makeMediaArchive, readMediaArchive } from './mediaArchive'
import { initialState } from './store'

const start = new Date(2026, 10, 1, 12).getTime()
function recording(key: string, n: number): BackupClip {
  const blob = new Blob(['video of ' + key], { type: 'video/webm' })
  return { meta: { key, at: start + n * 86_400_000, exerciseId: 'tuck-planche', seconds: 5, bytes: blob.size }, blob }
}

function newDevice(legacy: Record<string, string> = {}) {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('localStorage', { getItem: (key: string) => legacy[key] ?? null })
}

beforeEach(() => newDevice())
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps the original band practice and first confirmed free hold through clip expiry and later records', async () => {
  const day = 86_400_000
  const today = Date.now()
  const clips = ['band', 'first-free', 'best', 'ordinary'].map((key, i) => {
    const { meta, blob } = recording(key, i)
    return { meta: { ...meta, at: today - (100 - i) * day }, blob }
  })
  await restoreClipBackup(clips, () => true)
  const sessions: Session[] = clips.slice(0, 3).map(({ meta }, i) => ({
    id: 's-' + meta.key, workoutName: 'Training', workoutKind: 'auto', stepId: 'tuck', startedAt: meta.at, endedAt: meta.at,
    sets: [{ exerciseId: meta.exerciseId, at: meta.at, target: 3, value: [18, 2, 9][i], section: 'main', kind: 'hold',
      ...(i === 0 ? { assist: 'band' as const } : {}), clipKey: meta.key,
      form: { rating: 'clean', confirmed: true, flightConfirmed: i > 0, auto: { confidence: 0.9, issues: [], cleanRatio: 1, cleanSeconds: [18, 2, 9][i] } } }],
  }))
  // An archived library can be over its retention age on the first open.
  // Even a failure after its first pin write must keep every original byte for retry.
  const before = await listClips()
  const put = IDBObjectStore.prototype.put
  let writes = 0
  const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    if (++writes === 2) throw new DOMException('Storage full', 'QuotaExceededError')
    return put.call(this, value, key)
  })
  await expect(syncMilestonePins({ sessions }, true)).rejects.toThrow()
  full.mockRestore()
  expect(await listClips()).toEqual(before)
  for (const c of clips) expect(await (await getClipBlob(c.meta.key))?.text()).toBe(await c.blob.text())
  await syncMilestonePins({ sessions }, true)
  expect((await listClips()).map((c) => [c.key, c.pinSource]).sort()).toEqual([
    ['band', 'auto'], ['best', 'auto'], ['first-free', 'auto'],
  ])
  expect(await chooseClipPin('first-free', false)).toBe(true)
  await syncMilestonePins({ sessions })
  expect((await listClips()).find((c) => c.key === 'first-free')).toMatchObject({ pinned: false, pinSource: 'manual' })
})

it('refreshes a sibling window after an added or deleted clip and receives automatic pin updates', async () => {
  const opened: BroadcastChannel[] = []
  const tab = Object.assign(new EventTarget(), { BroadcastChannel: class extends BroadcastChannel {
    constructor(name: string) { super(name); opened.push(this) }
  } })
  const peer = new BroadcastChannel('planchelab:clips-changed')
  vi.stubGlobal('window', tab)
  vi.resetModules()
  const clips = await import('./clips')
  const received = vi.fn()
  const nextRemote = () => new Promise<unknown>((resolve) => peer.addEventListener('message', (event) => {
    received(event.data)
    resolve(event.data)
  }, { once: true }))
  try {
    const changed = nextRemote()
    const key = await clips.saveClip('wall-handstand', new Blob(['fixture']), 4)
    expect(await changed).toBe('library')
    const remoteDelete = nextRemote()
    expect(await clips.deleteClip(key!)).toBe(true)
    expect(await remoteDelete).toBe('library')
    const local = new Promise<unknown>((resolve) => tab.addEventListener(clips.CLIP_LIBRARY_CHANGED,
      (e) => resolve((e as CustomEvent).detail), { once: true }))
    // Auto-pins refresh the gallery without starting another round of pinning.
    peer.postMessage('auto-pins')
    expect(await local).toBe('auto-pins')
    expect(received).toHaveBeenCalledTimes(2)
  } finally {
    peer.close()
    opened.forEach((channel) => channel.close())
    vi.resetModules()
  }
})

it('opens a v1 camera library without losing the original keys, pin, bytes or video format', async () => {
  const clips = [recording('first', 1), recording('practice', 2)]
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('planchelab-clips', 1)
    open.onupgradeneeded = () => {
      open.result.createObjectStore('clips', { keyPath: 'key' }).createIndex('exerciseId', 'exerciseId')
    }
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('clips', 'readwrite')
      for (const { meta, blob } of clips) tx.objectStore('clips').add({ ...meta, pinned: meta.key === 'first', blob })
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
  expect(await listClips()).toEqual([expect.objectContaining({ ...clips[1].meta, pinned: false }),
    expect.objectContaining({ ...clips[0].meta, pinned: true, pinSource: 'manual' })])
  for (const { meta, blob } of clips) {
    const migrated = await getClipBlob(meta.key)
    expect(migrated?.type).toBe(blob.type)
    expect(await migrated?.text()).toBe(await blob.text())
  }
  expect(await readClipBackup()).toHaveLength(2)
})

it('carries manual pins, manual unpins and replaceable auto pins through a real ZIP to a fresh device', async () => {
  newDevice({ 'planchelab.pinchoices': '["off","on"]', 'planchelab.autopins': '["previous"]' })
  const clips = ['off', 'baseline', 'on', 'previous'].map(recording)
  await restoreClipBackup(clips.map(({ meta, blob }) => ({ blob, meta: { ...meta, pinned: ['on', 'previous'].includes(meta.key) } })), () => true)
  const file = await makeMediaArchive(initialState(), await readClipBackup())
  newDevice()
  const backup = await readMediaArchive(file)
  await restoreClipBackup(backup.clips, () => true)
  const next = recording('latest', 4)
  await restoreClipBackup([next], () => true)
  const session: Session = { id: 'practice', workoutName: 'Path practice', workoutKind: 'auto', stepId: 'tuck',
    startedAt: start, endedAt: next.meta.at, sets: [...clips, next].map(({ meta }) => ({
      clipKey: meta.key, exerciseId: meta.exerciseId, at: meta.at, section: 'main', kind: 'hold', value: 5, target: 5,
    })) }
  await syncMilestonePins({ sessions: [session] })
  const pins = () => listClips().then((rows) => Object.fromEntries(rows.map((c) => [c.key, [c.pinned, c.pinSource]])))
  expect(await pins()).toEqual({ off: [false, 'manual'], on: [true, 'manual'], baseline: [true, 'auto'],
    previous: [false, 'auto'], latest: [true, 'auto'] })
  await chooseClipPin('on', false)
  await restoreClipBackup(backup.clips, () => true)
  await syncMilestonePins({ sessions: [session] })
  expect((await pins()).on).toEqual([false, 'manual'])
})

it('rolls back pin changes, including an imported manual unpin, when restoring the log fails', async () => {
  const { meta, blob } = recording('match', 0)
  await restoreClipBackup([{ meta: { ...meta, pinned: true, pinSource: 'auto' }, blob }], () => true)
  const incoming: BackupClip[] = [{ meta: { ...meta, pinned: false, pinSource: 'manual' }, blob }, recording('new', 1)]
  expect(await restoreClipBackup(incoming, () => false)).toBe(false)
  expect(await listClips()).toEqual([{ ...meta, pinned: true, pinSource: 'auto' }])
})

it('makes room for the next camera clip at the cap and keeps every prior recording if storage still refuses the write', async () => {
  const at = Date.now()
  const library = Array.from({ length: CLIPS_PER_EXERCISE }, (_, i) => {
    const c = recording('practice-' + i, 0)
    c.meta.at = at - (i + 1) * 60_000
    return c
  })
  const favourite = recording('pinned', 0)
  favourite.meta.pinned = true
  favourite.meta.at = at - 60 * 86_400_000
  await restoreClipBackup([...library, favourite], () => true)
  const before = await listClips()
  const oldest = library[library.length - 1].meta.key
  let reclaimed = false, diskFull = true
  const realDelete = IDBObjectStore.prototype.delete, realAdd = IDBObjectStore.prototype.add
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
    if (this.name === 'clips' && key === oldest) reclaimed = true
    return realDelete.call(this, key)
  })
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, value, key) {
    if (this.name === 'clips' && (diskFull || !reclaimed)) throw new DOMException('Full', 'QuotaExceededError')
    return realAdd.call(this, value, key)
  })
  expect(await saveClip('tuck-planche', new Blob([]), 0)).toBeNull()
  expect(await saveClip('tuck-planche', favourite.blob, 5)).toBeNull()
  expect(await listClips()).toEqual(before)
  expect(await (await getClipBlob(oldest))?.text()).toBe(await library[library.length - 1].blob.text())
  reclaimed = false
  diskFull = false
  const key = await saveClip('tuck-planche', favourite.blob, 5)
  expect(key).toBeTruthy()
  const remaining = await readClipBackup()
  expect(remaining).toHaveLength(CLIPS_PER_EXERCISE + 1)
  const keys = remaining.map((c) => c.meta.key)
  expect(keys).toContain(key)
  expect(keys).toContain('pinned')
  expect(keys).not.toContain(oldest)
})

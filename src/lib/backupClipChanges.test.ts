import { IDBFactory, IDBObjectStore } from 'fake-indexeddb'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clipBackupMatches, deleteClip, listClips, readClipBackup, restoreClipBackup, saveClip, setPinned, type BackupClip } from './clips'
import { BackupChanged, exportData } from './exportImport'
import * as archive from './mediaArchive'
import { initialState } from './store'

const video = (bytes: string) => new Blob([bytes], { type: 'video/mp4' })
const written = vi.fn((_blob: Blob) => 'blob:test-backup')
const click = vi.fn()

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory())
  vi.stubGlobal('document', { createElement: () => ({ style: {}, click, remove() {} }), body: { appendChild() {} } })
  vi.spyOn(URL, 'createObjectURL').mockImplementation((file) => {
    if (!(file instanceof Blob)) throw new Error('The backup must be a file.')
    return written(file)
  })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); written.mockClear(); click.mockClear() })

const duringPacking = (change: (clip: BackupClip) => Promise<unknown>) => {
  const pack = archive.makeMediaArchive
  vi.spyOn(archive, 'makeMediaArchive').mockImplementationOnce(async (state, clips) => {
    await change(clips[0])
    return pack(state, clips)
  })
}

it.each(['add', 'delete', 'unpin', 'claim pin', 'replace bytes'])('asks for a fresh full export after %s during packing', async (change) => {
  const id = (await saveClip('tuck-planche', video('abc'), 3))!
  await setPinned(id, true, 'auto')
  duringPacking(async ({ meta }) => {
    if (change === 'add') return saveClip('wall-handstand', video('new recording'), 4)
    if (change === 'delete') return deleteClip(id)
    if (change === 'unpin') return setPinned(id, false, 'manual')
    if (change === 'claim pin') return setPinned(id, true, 'manual')
    // An imported replacement can share every portable metadata field, including the original size and key.
    await deleteClip(id)
    return restoreClipBackup([{ meta, blob: video('xyz') }], () => true)
  })
  const state = initialState()
  await expect(exportData(state)).rejects.toBeInstanceOf(BackupChanged)
  expect(click).not.toHaveBeenCalled()
  expect(written).not.toHaveBeenCalled()
  await expect(exportData(state)).resolves.toBe(false)
  expect(click).toHaveBeenCalledTimes(1)
  const file = written.mock.calls[0][0]
  if (change === 'delete') {
    expect(file.type).toBe('application/json')
    return
  }
  const { clips } = await archive.readMediaArchive(file)
  expect(clips.map((c) => c.meta)).toEqual(expect.arrayContaining(await listClips()))
  expect(clips).toHaveLength(change === 'add' ? 2 : 1)
  if (change === 'replace bytes') expect(await clips[0].blob.text()).toBe('xyz')
})

it('uses one byte read per recording and keeps local recording identities out of the portable data', async () => {
  const id = (await saveClip('pike-pushup', video('synthetic rep'), 4, 5))!
  await setPinned(id, false, 'manual')
  const get = vi.spyOn(IDBObjectStore.prototype, 'get')
  const state = initialState()
  await exportData(state)
  expect(get.mock.contexts.filter((store) => store instanceof IDBObjectStore && store.name === 'clips')).toHaveLength(1)
  const { clips } = await archive.readMediaArchive(written.mock.calls[0][0])
  expect(clips[0].meta).toMatchObject({ key: id, reps: 5, pinned: false, pinSource: 'manual' })
  expect(clips[0].meta).not.toHaveProperty('localMediaId')
  expect((await listClips())[0]).not.toHaveProperty('localMediaId')
  expect(await clipBackupMatches(await readClipBackup())).toBe(true)
})

it('includes an empty library in the freshness check without consulting videos for a training-only export', async () => {
  const empty = await readClipBackup()
  await saveClip('tuck-planche', video('first movement'), 3)
  expect(await clipBackupMatches(empty)).toBe(false)
  const getAll = vi.spyOn(IDBObjectStore.prototype, 'getAll')
  await exportData(initialState(), true)
  expect(getAll).not.toHaveBeenCalled()
  expect(written.mock.calls[0][0].type).toBe('application/json')
})

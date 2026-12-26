/**
 * Local storage for form-check video clips.
 *
 * Clips are local unless the athlete exports them. They are the largest thing this
 * app writes, so metadata lives in its own object store: listing clips (which
 * happens after every filmed set, to evict old ones) must not deserialise
 * megabytes of video just to read a few numbers.
 */

const DB_NAME = 'planchelab-clips'
const BLOBS = 'clips'
const META = 'meta'
/**
 * Retention: the last month of footage, so you can compare against how you
 * looked a few weeks ago, with a per-exercise cap so a heavy week cannot fill
 * the device. Pinned clips are exempt from both — that is what pinning means.
 */
export const CLIP_RETENTION_DAYS = 30
export const CLIPS_PER_EXERCISE = 16
export const CLIP_LIBRARY_CHANGED = 'planchelab:clips-changed'
type ClipLibraryChange = 'library' | 'auto-pins'

function announceClipChange(change: ClipLibraryChange) {
  window.dispatchEvent(new CustomEvent(CLIP_LIBRARY_CHANGED, { detail: change }))
}

// IndexedDB commits do not send storage events to other open copies of the app.
// Send only the type of change; each window reads the committed library itself.
const clipChannel = (() => {
  if (typeof window === 'undefined' || typeof window.BroadcastChannel !== 'function') return
  try {
    const channel = new window.BroadcastChannel(CLIP_LIBRARY_CHANGED)
    channel.onmessage = ({ data }) => {
      if (data === 'library' || data === 'auto-pins') announceClipChange(data)
    }
    return channel
  } catch { return undefined }
})()
if (import.meta.hot) import.meta.hot.dispose(() => clipChannel?.close())

export function notifyClipLibrary(change: ClipLibraryChange = 'library'): void {
  if (typeof window === 'undefined') return
  announceClipChange(change)
  try { clipChannel?.postMessage(change) } catch { /* The window can close after the write has committed. */ }
}

export interface ClipMeta {
  key: string
  exerciseId: string
  at: number
  seconds: number
  /** Reps logged for the set, when the clip is of a rep set rather than a hold. */
  reps?: number
  bytes: number
  /** Pinned clips are never auto-evicted — the reference to compare against. */
  pinned?: boolean
  /** Manual choices include an explicit unpin. Automatic pins can move to a newer reference. */
  pinSource?: 'manual' | 'auto'
}

// A portable key can be reused after deletion. This identity changes when bytes are inserted on this device.
type StoredClipMeta = ClipMeta & { localMediaId?: string }
const newMediaId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`

// Older installations kept ownership in separate browser keys. Resolve those
// once per library read so an existing choice is portable on the next export.
function legacyPins() {
  const keys = (name: string) => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(name) ?? '[]')
      return new Set<string>(Array.isArray(value) ? value.filter((k): k is string => typeof k === 'string') : [])
    } catch { return new Set<string>() }
  }
  return { manual: keys('planchelab.pinchoices'), auto: keys('planchelab.autopins') }
}

function resolvePin(meta: ClipMeta, legacy: ReturnType<typeof legacyPins>): ClipMeta {
  if (meta.pinSource) return meta
  if (legacy.manual.has(meta.key)) return { ...meta, pinSource: 'manual' }
  if (legacy.auto.has(meta.key)) return { ...meta, pinSource: 'auto' }
  return meta.pinned ? { ...meta, pinSource: 'manual' } : meta
}

function portableMeta({ localMediaId: _local, ...meta }: StoredClipMeta, legacy: ReturnType<typeof legacyPins>) {
  return resolvePin(meta, legacy)
}

/** On a duplicate recording, the athlete's choice on this device comes first. */
function mergeClipPin(local: ClipMeta, imported: ClipMeta): ClipMeta {
  if (local.pinSource === 'manual') return local
  const source = imported.pinSource ?? (imported.pinned ? 'manual' : undefined)
  if (source === 'manual' || (imported.pinned && !local.pinned))
    return { ...local, pinned: Boolean(imported.pinned), pinSource: source }
  return local
}

function samePin(a: ClipMeta, b: ClipMeta) {
  return Boolean(a.pinned) === Boolean(b.pinned) && a.pinSource === b.pinSource
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 2)
    req.onupgradeneeded = (event) => {
      const db = req.result
      // The first version stored each video and its metadata together. Rename
      // that store, then copy each record within the same upgrade transaction.
      // If the copy runs out of space, IndexedDB rolls the whole upgrade back.
      const tx = req.transaction!
      const legacy = event.oldVersion === 1 && db.objectStoreNames.contains(BLOBS) ? tx.objectStore(BLOBS) : undefined
      if (legacy) legacy.name = 'legacy-clips'
      if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS)
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' })
      if (legacy) {
        const bytes = tx.objectStore(BLOBS), metadata = tx.objectStore(META)
        const cursor = legacy.openCursor()
        cursor.onsuccess = () => {
          const row = cursor.result
          if (!row) { db.deleteObjectStore(legacy.name); return }
          const { blob, ...meta } = row.value as ClipMeta & { blob: Blob }
          if (!(blob instanceof Blob)) { tx.abort(); return }
          bytes.add(blob, row.primaryKey)
          metadata.add({ ...meta, bytes: blob.size })
          row.continue()
        }
      }
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    req.onerror = () => reject(req.error ?? new Error('clip store unavailable'))
  })
}

/**
 * Runs a transaction and resolves only once it commits — a request can
 * succeed while the transaction later aborts (quota, most likely), and
 * treating that as success would leave dangling references to missing clips.
 * The connection is closed on every outcome so failures cannot leak it.
 */
async function withTx<T>(
  stores: string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode)
      let result: T
      let settled = false
      tx.oncomplete = () => {
        settled = true
        resolve(result)
      }
      tx.onabort = () => {
        if (!settled) reject(tx.error ?? new Error('clip transaction aborted'))
      }
      tx.onerror = () => {
        if (!settled) reject(tx.error ?? new Error('clip transaction failed'))
      }
      Promise.resolve(fn(tx)).then(
        (r) => {
          result = r
        },
        (e) => {
          try {
            tx.abort()
          } catch {
            /* already aborting */
          }
          reject(e)
        },
      )
    })
  } finally {
    db.close()
  }
}

function reqAsPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('request failed'))
  })
}

export async function listClips(exerciseId?: string): Promise<ClipMeta[]> {
  try {
    const all = await withTx([META], 'readonly', (tx) =>
      reqAsPromise(tx.objectStore(META).getAll() as IDBRequest<StoredClipMeta[]>),
    )
    const legacy = legacyPins()
    return all.filter((c) => !exerciseId || c.exerciseId === exerciseId).map((c) => portableMeta(c, legacy)).sort((a, b) => b.at - a.at)
  } catch {
    return []
  }
}

/** Read the stored bytes directly; avoids a second fetch through a blob URL. */
export async function getClipBlob(key: string): Promise<Blob | null> {
  try {
    return (
      (await withTx([BLOBS], 'readonly', (tx) =>
        reqAsPromise(tx.objectStore(BLOBS).get(key) as IDBRequest<Blob | undefined>),
      )) ?? null
    )
  } catch {
    return null
  }
}

export interface BackupClip { meta: ClipMeta; blob: Blob }
type LocalBackupClip = BackupClip & { localMediaId?: string }

/** Read a consistent library, including pins and clips without a surviving set. */
export function readClipBackup(): Promise<LocalBackupClip[]> {
  const legacy = legacyPins()
  return withTx([META, BLOBS], 'readonly', async (tx) => {
    const blobStore = tx.objectStore(BLOBS)
    const [metas, size] = await Promise.all([
      reqAsPromise<StoredClipMeta[]>(tx.objectStore(META).getAll()), reqAsPromise(blobStore.count()),
    ])
    if (size !== metas.length) throw new Error('The saved video library could not be read in full.')
    return Promise.all(metas.map(async (meta) => {
      const blob: Blob | undefined = await reqAsPromise(blobStore.get(meta.key))
      if (!blob || !blob.size || blob.size !== meta.bytes) throw new Error('A saved video could not be read.')
      return { meta: portableMeta(meta, legacy), blob, localMediaId: meta.localMediaId }
    }))
  })
}

function sameRecording(a: ClipMeta | undefined, b: ClipMeta) {
  return a && a.exerciseId === b.exerciseId && a.at === b.at && a.seconds === b.seconds && a.reps === b.reps && a.bytes === b.bytes
}

/** IDB returns both lists in primary-key order. The final check reads metadata only, even for large videos. */
export async function clipBackupMatches(snapshot: readonly LocalBackupClip[]): Promise<boolean> {
  const records = await withTx([META], 'readonly', (tx) => reqAsPromise<StoredClipMeta[]>(tx.objectStore(META).getAll()))
  const legacy = legacyPins()
  return records.length === snapshot.length && records.every((record, i) => {
    const saved = snapshot[i]
    return record.key === saved.meta.key && record.localMediaId === saved.localMediaId &&
      sameRecording(record, saved.meta) && samePin(resolvePin(record, legacy), saved.meta)
  })
}

async function sameBytes(a: Blob, b: Blob) {
  if (a.size !== b.size) return false
  const chunk = 256 * 1024
  for (let offset = 0; offset < a.size; offset += chunk) {
    const [left, right] = await Promise.all([a, b].map(async (blob) =>
      new Uint8Array(await blob.slice(offset, offset + chunk).arrayBuffer())))
    if (left.some((byte, i) => byte !== right[i])) return false
  }
  return true
}

/** Merge recordings without replacing a different video that happens to share its key. */
export async function restoreClipBackup(
  clips: BackupClip[], commit: (keys: ReadonlyMap<string, string>) => boolean,
): Promise<boolean> {
  const keys = new Map<string, string>()
  if (!clips.length) return commit(keys)
  const restore = async () => {
    const legacy = legacyPins()
    const reserved = new Set(clips.map(({ meta }) => meta.key))
    const additions: (BackupClip & { localMediaId: string })[] = []
    const matches: StoredClipMeta[] = []
    for (const { meta, blob } of clips) {
      let key = meta.key
      let suffix = 1
      for (;;) {
        const [local, stored] = await withTx([META, BLOBS], 'readonly', (tx) => Promise.all([
          reqAsPromise<StoredClipMeta | undefined>(tx.objectStore(META).get(key)),
          reqAsPromise<Blob | undefined>(tx.objectStore(BLOBS).get(key)),
        ]))
        if (!local && !stored) {
          additions.push({ meta: { ...meta, key }, blob, localMediaId: newMediaId() })
          break
        }
        if (sameRecording(local, meta) && stored && await sameBytes(stored, blob)) {
          matches.push({ ...meta, key, localMediaId: local?.localMediaId })
          break
        }
        do { key = `${meta.key}:backup:${++suffix}` } while (reserved.has(key))
      }
      reserved.add(key)
      if (key !== meta.key) keys.set(meta.key, key)
    }
    const changedPins: { before: StoredClipMeta; after: ClipMeta }[] = []
    await withTx([META, BLOBS], 'readwrite', async (tx) => {
      const metas = tx.objectStore(META)
      for (const { meta, blob, localMediaId } of additions) {
        metas.add({ ...meta, localMediaId })
        tx.objectStore(BLOBS).add(blob, meta.key)
      }
      for (const meta of matches) {
        const local: StoredClipMeta | undefined = await reqAsPromise(metas.get(meta.key))
        if (!local || local.localMediaId !== meta.localMediaId || !sameRecording(local, meta)) throw new Error('A video changed during restore. Pick the file again.')
        const next = mergeClipPin(resolvePin(local, legacy), meta)
        if (!samePin(local, next)) {
          changedPins.push({ before: local, after: next })
          metas.put(next)
        }
      }
    })
    let committed = false
    try {
      committed = commit(keys)
      if (committed) notifyClipLibrary()
      return committed
    } finally {
      if (!committed) await withTx([META, BLOBS], 'readwrite', async (tx) => {
        const metas = tx.objectStore(META)
        for (const { meta, localMediaId } of additions) {
          const local: StoredClipMeta | undefined = await reqAsPromise(metas.get(meta.key))
          if (!local || local.localMediaId !== localMediaId || !sameRecording(local, meta) || !samePin(local, meta)) continue
          metas.delete(meta.key)
          tx.objectStore(BLOBS).delete(meta.key)
        }
        for (const { before, after } of changedPins) {
          const local: StoredClipMeta | undefined = await reqAsPromise(metas.get(before.key))
          if (local && local.localMediaId === before.localMediaId && sameRecording(local, after) && samePin(local, after)) metas.put(before)
        }
      })
    }
  }
  return typeof navigator !== 'undefined' && navigator.locks
    ? navigator.locks.request('fitness-lab-restore-clips', restore)
    : restore()
}

export async function deleteClip(key: string): Promise<boolean> {
  try {
    await withTx([BLOBS, META], 'readwrite', (tx) => {
      tx.objectStore(BLOBS).delete(key)
      tx.objectStore(META).delete(key)
    })
    notifyClipLibrary()
    return true
  } catch {
    return false
  }
}

export async function setPinned(key: string, pinned: boolean, pinSource: 'auto' | 'manual'): Promise<boolean> {
  try {
    const legacy = legacyPins()
    return await withTx([META], 'readwrite', async (tx) => {
      const store = tx.objectStore(META)
      const rec = await reqAsPromise(store.get(key) as IDBRequest<ClipMeta | undefined>)
      if (!rec || (pinSource === 'auto' && resolvePin(rec, legacy).pinSource === 'manual')) return false
      store.put({ ...rec, pinned, pinSource })
      return true
    })
  } catch {
    return false
  }
}

/** Reconcile one library snapshot. Resolve true only if the requested expiry sweep committed. */
export async function maintainClipPins(
  decide: (library: ClipMeta[]) => { pin: string[]; unpin: string[] },
  sweepExpired: boolean,
  canRelease: () => boolean,
): Promise<boolean> {
  const { changed, removed, swept } = await withTx(sweepExpired ? [META, BLOBS] : [META], 'readwrite', async (tx) => {
    const store = tx.objectStore(META)
    const rows = await reqAsPromise(store.getAll() as IDBRequest<StoredClipMeta[]>)
    const legacy = legacyPins()
    const plan = decide(rows.map((row) => portableMeta(row, legacy)))
    const byKey = new Map(rows.map((row) => [row.key, row]))
    // The log may change while this transaction waits. A lagging tab can add
    // protection. Only current history can release a pin or expire its bytes.
    const current = canRelease()
    const swept = sweepExpired && current
    let changed = 0
    for (const [pinned, keys] of [[true, plan.pin], [false, current ? plan.unpin : []]] as const) {
      for (const key of keys) {
        const row = byKey.get(key)
        if (!row || resolvePin(row, legacy).pinSource === 'manual') continue
        const next = { ...row, pinned, pinSource: 'auto' as const }
        store.put(next)
        byKey.set(key, next)
        changed++
      }
    }
    return { changed, removed: swept ? evictOldClips(tx, [...byKey.values()], Date.now()) : 0, swept }
  })
  if (removed) notifyClipLibrary()
  else if (changed) notifyClipLibrary('auto-pins')
  return swept
}

/** Make room inside the same transaction that will commit the replacement recording. */
function evictOldClips(tx: IDBTransaction, all: ClipMeta[], now: number, exerciseId?: string, incoming = false): number {
  const metas = tx.objectStore(META)
  const blobs = tx.objectStore(BLOBS)
  const kept = new Map<string, number>()
  if (incoming && exerciseId) kept.set(exerciseId, 1)
  const cutoff = now - CLIP_RETENTION_DAYS * 86_400_000
  let removed = 0
  for (const clip of all.sort((a, b) => b.at - a.at)) {
    if (clip.pinned || (exerciseId && clip.exerciseId !== exerciseId)) continue
    const count = kept.get(clip.exerciseId) ?? 0
    if (clip.at >= cutoff && count < CLIPS_PER_EXERCISE) {
      kept.set(clip.exerciseId, count + 1)
    } else {
      metas.delete(clip.key)
      blobs.delete(clip.key)
      removed++
    }
  }
  return removed
}

/** A failed write rolls back its evictions so the athlete keeps the previous recordings. */
export async function saveClip(exerciseId: string, blob: Blob, seconds: number, reps?: number): Promise<string | null> {
  if (!exerciseId || !blob.size || !Number.isFinite(seconds) || seconds < 0 ||
      (reps !== undefined && (!Number.isSafeInteger(reps) || reps < 0))) return null
  const at = Date.now()
  const localMediaId = newMediaId()
  const key = `${exerciseId}:${at}:${localMediaId}`
  try {
    await withTx([BLOBS, META], 'readwrite', async (tx) => {
      const rows = await reqAsPromise<ClipMeta[]>(tx.objectStore(META).getAll())
      evictOldClips(tx, rows, at, exerciseId, true)
      tx.objectStore(BLOBS).add(blob, key)
      tx.objectStore(META).add({
        key,
        localMediaId,
        exerciseId,
        at,
        seconds,
        ...(reps !== undefined ? { reps } : {}),
        bytes: blob.size,
      } satisfies StoredClipMeta)
    })
  } catch {
    return null // quota or storage failure: no dangling reference is handed back
  }
  notifyClipLibrary()
  return key
}

export async function clipsTotalBytes(): Promise<number> {
  return (await listClips()).reduce((t, c) => t + c.bytes, 0)
}

export async function clearAllClips(): Promise<boolean> {
  try {
    await withTx([BLOBS, META], 'readwrite', (tx) => {
      tx.objectStore(BLOBS).clear()
      tx.objectStore(META).clear()
    })
    notifyClipLibrary()
    return true
  } catch {
    return false
  }
}

import { stableJson } from '../stableJson'
import type { GymSet, GymSetCorrection } from './types'

const fields = ['kg', 'reps', 'rpe', 'warmup'] as const
type Field = typeof fields[number]
type Times = NonNullable<GymSet['fieldTimes']>

export function readSetFieldTimes(raw: unknown): Times | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const entries = fields.flatMap((key) => {
    const at = (raw as Record<string, unknown>)[key]
    return typeof at === 'number' && Number.isFinite(at) && at > 0 ? [[key, at]] : []
  })
  return entries.length ? Object.fromEntries(entries) : undefined
}

// Older versions could edit only load and reps, and stamped the two together.
function fieldTime(set: GymSet, field: Field): number {
  if (set.fieldTimes) return set.fieldTimes[field] ?? 0
  return field === 'kg' || field === 'reps' ? set.editedAt ?? 0 : 0
}

function copyField<K extends Field>(to: GymSet, from: GymSet, field: K) {
  if (from[field] === undefined) delete to[field]
  else to[field] = from[field]
}

export function correctGymSet(set: GymSet, edit: GymSetCorrection, now: number): GymSet {
  const next = { ...set }
  if (edit.kg === null) delete next.kg
  else if (edit.kg !== undefined) next.kg = edit.kg
  if (edit.reps !== undefined) next.reps = edit.reps
  if (edit.rpe === null) delete next.rpe
  else if (edit.rpe !== undefined) next.rpe = edit.rpe
  if (edit.warmup === false) delete next.warmup
  else if (edit.warmup === true) next.warmup = true

  const changed = fields.filter((key) => next[key] !== set[key])
  if (!changed.length) return set
  const stamp = Math.max(now, (set.editedAt ?? 0) + 1)
  const fieldTimes: Times = {}
  for (const key of fields) {
    const at = changed.includes(key) ? stamp : fieldTime(set, key)
    if (at) fieldTimes[key] = at
  }
  return { ...next, fieldTimes, editedAt: stamp }
}

export function mergeSetCorrections(set: GymSet, peer: GymSet): GymSet {
  if (!peer.editedAt) return set
  const times: Times = {}
  let next = set
  for (const field of fields) {
    const ours = fieldTime(set, field), theirs = fieldTime(peer, field)
    if (ours || theirs) times[field] = Math.max(ours, theirs)
    if (theirs > ours || (theirs && theirs === ours && stableJson(peer[field]) > stableJson(set[field]))) {
      if (next === set) next = { ...set }
      copyField(next, peer, field)
    }
  }
  return next === set ? set : { ...next, fieldTimes: times, editedAt: Math.max(set.editedAt ?? 0, peer.editedAt) }
}

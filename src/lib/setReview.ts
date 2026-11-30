import type { FormCheck, SetLog } from '../types'
import { stableJson } from './stableJson'

export type SetReviewSource = 'athlete' | 'camera'

const answer = ({ auto: _reading, ...review }: FormCheck) => review
const keyOf = (set: SetLog) => set.form?.clipKey ?? set.clipKey
const cameraTime = (set: SetLog, legacy: number) => set.form?.auto ? set.cameraEditedAt ?? set.formEditedAt ?? legacy : 0
const wins = (a: number, b: number, value: unknown, current: unknown) =>
  a > b || (a === b && stableJson(value) > stableJson(current))

/** A form check has two authors. A new camera result never timestamps an old athlete answer as a fresh tap. */
export function updateSetReview(set: SetLog, incoming: FormCheck, at: number, source?: SetReviewSource): SetLog {
  const previous = set.form
  const differentClip = Boolean(keyOf(set) && incoming.clipKey && keyOf(set) !== incoming.clipKey)
  if (source === 'camera' && differentClip) return set
  const prior = differentClip ? undefined : previous
  const review = prior?.confirmed && (source === 'camera' || !incoming.confirmed) ? prior : incoming
  const auto = source === 'athlete' ? prior?.auto ?? incoming.auto : incoming.auto ?? prior?.auto
  const clipKey = review.clipKey ?? prior?.clipKey
  const form = { ...answer(review), ...(clipKey ? { clipKey } : {}), ...(auto ? { auto } : {}) }
  const changedReview = !previous || stableJson(answer(previous)) !== stableJson(answer(form))
  const changedCamera = differentClip || stableJson(previous?.auto) !== stableJson(auto)
  if (!changedReview && !changedCamera) return set
  return { ...set, form,
    formEditedAt: changedReview ? Math.max(at, (set.formEditedAt ?? 0) + 1) : set.formEditedAt ?? 0,
    ...(auto ? { cameraEditedAt: changedCamera ? Math.max(at, cameraTime(set, 0) + 1) : cameraTime(set, 0) } : {}),
  }
}

/** Combine concurrent observations of the same recording. Evidence for different clips must stay together. */
export function mergeSetReview(base: SetLog, peer: SetLog, baseLegacy: number, peerLegacy: number): SetLog {
  if (!peer.form) return base
  const a = base.form, b = peer.form
  const aTime = base.formEditedAt ?? (a ? baseLegacy : 0), bTime = peer.formEditedAt ?? peerLegacy
  const aCamera = cameraTime(base, baseLegacy), bCamera = cameraTime(peer, peerLegacy)
  const differentClip = Boolean(keyOf(base) && keyOf(peer) && keyOf(base) !== keyOf(peer))
  if (differentClip) {
    return !a || wins(Math.max(bTime, bCamera), Math.max(aTime, aCamera), b, a)
      ? { ...base, form: b, formEditedAt: bTime, cameraEditedAt: bCamera } : base
  }
  const preferPeer = !a || (Boolean(a.confirmed) !== Boolean(b.confirmed)
    ? b.confirmed === true : wins(bTime, aTime, answer(b), answer(a)))
  const chosen = preferPeer ? b : a!
  const preferReading = Boolean(b.auto && (!a?.auto || wins(bCamera, aCamera, b.auto, a.auto)))
  if (!preferPeer && !preferReading) return base
  const auto = preferReading ? b.auto : a?.auto
  const clipKey = chosen.clipKey ?? a?.clipKey ?? b.clipKey
  return { ...base, form: { ...answer(chosen), ...(clipKey ? { clipKey } : {}), ...(auto ? { auto } : {}) },
    formEditedAt: preferPeer ? bTime : aTime, ...(auto ? { cameraEditedAt: preferReading ? bCamera : aCamera } : {}) }
}

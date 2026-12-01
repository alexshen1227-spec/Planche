import type { PR, PRMark, Session, SetLog, TrainingSurface } from '../types'

export function recordForSurface(pr: PR | undefined, surface: TrainingSurface | undefined): PRMark | undefined {
  return surface ? pr?.bySurface?.[surface] : pr
}

export function hasSurfaceRecords(pr: PR | undefined): boolean {
  return Boolean(pr?.bySurface && Object.keys(pr.bySurface).length)
}

/** Explicit help changes the task. Older sets without a setup keep their existing classification. */
export function isAssisted(set: Pick<SetLog, 'assist'>): boolean {
  return set.assist !== undefined && set.assist !== 'none'
}

export function isRecordSet(set: SetLog): boolean {
  return set.value > 0 && set.section !== 'warmup' && set.section !== 'cooldown' && !isAssisted(set)
}

function bestRecordedMark(sessions: readonly Session[], exerciseId: string, surface?: TrainingSurface, side?: SetLog['side']): PRMark | undefined {
  let best: PRMark | undefined
  for (const s of sessions) {
    if (s.workoutKind === 'micro') continue
    for (const set of s.sets) {
      if (set.exerciseId !== exerciseId || (side && set.side !== side) || (surface && set.surface !== surface) || !isRecordSet(set)) continue
      if (!best || set.value > best.value || (set.value === best.value && s.endedAt < best.at)) best = { value: set.value, at: s.endedAt }
    }
  }
  return best
}

/** Unlabelled older records do not establish a best for either side. */
export function sideRecord(sessions: readonly Session[], exerciseId: string, side: 'left' | 'right', surface?: TrainingSurface): number | undefined {
  return bestRecordedMark(sessions, exerciseId, surface, side)?.value
}

/** A prior assisted practice reference needs the actual exercise, support setup, place, side and surface. */
export function lastAssistedPractice(sessions: readonly Session[], setup: Pick<SetLog, 'exerciseId' | 'side' | 'surface' | 'assist' | 'assistNote' | 'placeId'>, before: number): SetLog | undefined {
  const note = setup.assistNote?.trim().toLowerCase()
  if (!isAssisted(setup) || !note) return undefined
  let last: SetLog | undefined
  for (const session of sessions) {
    if (session.workoutKind === 'micro' || session.startedAt > before) continue
    for (const set of session.sets) {
      if (set.exerciseId === setup.exerciseId && set.assist === setup.assist && set.assistNote?.trim().toLowerCase() === note &&
          (set.placeId ?? session.placeId) === setup.placeId && set.surface === setup.surface && set.side === setup.side &&
          set.kind === 'hold' && set.section !== 'warmup' && set.section !== 'cooldown' && !set.repaired?.length &&
          set.value > 0 && set.at <= before && (!last || set.at > last.at)) last = set
    }
  }
  return last
}

/** Older versions saved aided holds as records. Replace only marks traceable to those actual sets. */
export function reconcileAssistedRecords(prs: Record<string, PR>, sessions: readonly Session[]): Record<string, PR> {
  const affected = new Map<string, Set<TrainingSurface | 'overall'>>()
  for (const session of sessions) for (const set of session.sets) {
    const pr = prs[set.exerciseId]
    if (!pr || !isAssisted(set)) continue
    const matches = (mark?: PRMark) => mark?.value === set.value && mark.at === session.endedAt
    const overall = matches(pr)
    const surface = set.surface && matches(pr.bySurface?.[set.surface]) ? set.surface : undefined
    if (!overall && !surface) continue
    const scopes = affected.get(set.exerciseId) ?? new Set<TrainingSurface | 'overall'>()
    if (overall) scopes.add('overall')
    if (surface) scopes.add(surface)
    affected.set(set.exerciseId, scopes)
  }
  if (!affected.size) return prs
  const corrected = { ...prs }
  for (const [id, scopes] of affected) {
    const bySurface = { ...prs[id].bySurface }
    for (const surface of scopes) {
      if (surface === 'overall') continue
      const mark = bestRecordedMark(sessions, id, surface)
      if (mark) bySurface[surface] = mark
      else delete bySurface[surface]
    }
    let best = scopes.has('overall') ? bestRecordedMark(sessions, id) : prs[id]
    for (const mark of Object.values(bySurface)) if (!best || mark.value > best.value) best = mark
    if (best) corrected[id] = { value: best.value, at: best.at, ...(Object.keys(bySurface).length ? { bySurface } : {}) }
    else delete corrected[id]
  }
  return corrected
}

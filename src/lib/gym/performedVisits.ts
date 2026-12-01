import type { GymSession, GymSet } from './types'
import { dayKey } from '../time'

export interface PerformedSetVisit {
  at: number
  sets: GymSet[]
}

/** Older logs with a missing or pre-workout clock belong to their saved workout. */
export function performedAt(session: { startedAt: number }, set: { at?: number }): number {
  return Math.max(session.startedAt, set.at ?? session.startedAt)
}

/** An open workout can contain sets logged on more than one local date. */
export function performedSetVisits(session: GymSession, exerciseId?: string): PerformedSetVisit[] {
  const matching = exerciseId === undefined ? session.exercises : session.exercises.filter((log) => log.exerciseId === exerciseId)
  if (!matching.length) return []
  const midnight = new Date(session.startedAt)
  const openingDay = midnight.setHours(0, 0, 0, 0)
  const nextDay = midnight.setDate(midnight.getDate() + 1)
  const visits = new Map<number, PerformedSetVisit>()
  for (const log of matching) {
    for (const set of log.sets) {
      const at = performedAt(session, set)
      const opening = at >= openingDay && at < nextDay
      const date = opening ? openingDay : new Date(at).setHours(0, 0, 0, 0)
      const visit = visits.get(date)
      if (visit) {
        if (!opening) visit.at = Math.min(visit.at, at)
        visit.sets.push(set)
      } else {
        visits.set(date, { at: opening ? session.startedAt : at, sets: [set] })
      }
    }
  }
  return [...visits.values()].sort((a, b) => a.at - b.at)
}

/** Visits and productive sets actually recorded inside a half-open time interval. */
export function gymVisitsBetween(sessions: GymSession[], from: number, to: number) {
  const result: { session: GymSession; at: number; workingSets: number }[] = []
  const includes = (at: number) => at >= from && at < to
  for (const session of sessions) {
    if (session.startedAt >= to || session.endedAt < from) continue
    const visits = session.exercises?.length ? performedSetVisits(session) : []
    if (!visits.length && includes(session.startedAt)) result.push({ session, at: session.startedAt, workingSets: 0 })
    for (const visit of visits) {
      const sets = visit.sets.filter((set) => includes(performedAt(session, set)))
      if (!sets.length && !includes(visit.at)) continue
      const at = includes(visit.at) ? visit.at : Math.min(...sets.map((set) => performedAt(session, set)))
      const workingSets = sets.filter((set) => !set.warmup && set.reps > 0).length
      result.push({ session, at, workingSets })
    }
  }
  return result
}

/** Replay each lift in the order it was trained, even when a workout was saved across several days. */
export function chronologicalLiftVisits(sessions: GymSession[]) {
  const visits: (PerformedSetVisit & { session: GymSession; exerciseId: string })[] = []
  for (const session of sessions) {
    for (const exerciseId of new Set(session.exercises.map((log) => log.exerciseId))) {
      for (const visit of performedSetVisits(session, exerciseId)) visits.push({ ...visit, session, exerciseId })
    }
  }
  return visits.sort((a, b) => a.at - b.at || a.session.endedAt - b.session.endedAt)
}

export function visitEndedAt(session: GymSession, visit: PerformedSetVisit): number {
  return dayKey(visit.at) === dayKey(session.endedAt) ? session.endedAt : Math.max(visit.at, ...visit.sets.map((set) => performedAt(session, set)))
}

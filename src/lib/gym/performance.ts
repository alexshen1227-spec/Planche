import { GYM_EXERCISE_BY_ID, type GymExercise } from '../../data/gym/exercises'
import { countUnit, estimateOneRepMax, isUnloadedSet } from './progression'
import type { GymSession, GymSet } from './types'
import { comparableLoadKg, recordsZeroLoad, usesBandResistance } from './units'
import { performedSetVisits } from './performedVisits'

export interface LiftSeries {
  key: string
  id: string
  placeId?: string
  kind: 'estimate' | 'assistance' | 'reps' | 'seconds' | 'contacts' | 'distance'
  loadKg?: number
  minReps?: number
  points: { at: number; value: number }[]
}

interface LiftGroup {
  ex: GymExercise
  unit: ReturnType<typeof countUnit>
  placeId?: string
  rows: { at: number; sets: GymSet[] }[]
}

/** Each workout contributes one point per date trained. Machines and loads stay comparable. */
export function liftSeries(sessions: GymSession[], exerciseId?: string): LiftSeries[] {
  const groups = new Map<string, LiftGroup>()
  for (const s of sessions) {
    const ids = exerciseId ? [exerciseId] : new Set(s.exercises.map((log) => log.exerciseId))
    for (const id of ids) {
      const ex = GYM_EXERCISE_BY_ID[id]
      if (!ex) continue
      const placeId = ex.load === 'machine' || ex.load === 'cable' || usesBandResistance(ex) ? s.locationId : undefined
      for (const visit of performedSetVisits(s, id)) {
        const byUnit = new Map<ReturnType<typeof countUnit>, GymSet[]>()
        for (const set of visit.sets) {
          if (set.warmup || !(set.reps > 0) || isUnloadedSet(ex, set) || (recordsZeroLoad(ex) && set.kg === undefined)) continue
          const unit = countUnit(ex, set)
          const sets = byUnit.get(unit) ?? []
          sets.push(set)
          byUnit.set(unit, sets)
        }
        for (const [unit, sets] of byUnit) {
          const key = JSON.stringify(ex.pattern === 'carry' ? [id, placeId, unit] : [id, placeId])
          const group: LiftGroup = groups.get(key) ?? { ex, unit, placeId, rows: [] }
          group.rows.push({ at: visit.at, sets })
          groups.set(key, group)
        }
      }
    }
  }
  const out: LiftSeries[] = []
  for (const [key, { ex, unit, placeId, rows }] of groups) {
    rows.sort((a, b) => a.at - b.at)
    const base = { id: ex.id, placeId }
    if (ex.assisted) {
      // Compare help at a rep count this athlete has actually reached in every session.
      const minReps = Math.min(5, ...rows.map(({ sets }) => Math.max(...sets.map((x) => x.reps))))
      const points = rows.map(({ at, sets }) => ({ at, value: Math.min(...sets.filter((x) => x.reps >= minReps).map((x) => x.kg ?? 0)) }))
      out.push({ ...base, key, kind: 'assistance', minReps, points })
      continue
    }
    const estimates = rows.flatMap(({ at, sets }) => {
      const value = Math.max(0, ...sets.map((set) => estimateOneRepMax(set, ex.id) ?? 0))
      return value > 0 ? [{ at, value }] : []
    })
    if (estimates.length) out.push({ ...base, key, kind: 'estimate', points: estimates })
    if (estimates.length >= 2) continue

    const kind = unit === 'trips' ? 'distance' : unit
    const loads = new Map<number, LiftSeries>()
    for (const { at, sets } of rows) {
      const byLoad = new Map<number, number>()
      for (const set of sets) {
        // Match stored kg across kg/lb entry to within a gram, preserving fractional plates.
        const kg = Math.round((comparableLoadKg(ex, set) ?? 0) * 1000) / 1000
        const prev = byLoad.get(kg) ?? 0
        const value = kind === 'distance' ? prev + set.reps * ex.distanceM! : kind === 'contacts' ? prev + set.reps : Math.max(prev, set.reps)
        byLoad.set(kg, value)
      }
      for (const [loadKg, value] of byLoad) {
        const series: LiftSeries = loads.get(loadKg) ?? { ...base, key: `${key}/${loadKg}`, kind, loadKg, points: [] }
        series.points.push({ at, value })
        loads.set(loadKg, series)
      }
    }
    out.push(...loads.values())
  }
  return out.sort((a, b) => b.points.length - a.points.length || b.points[b.points.length - 1].at - a.points[a.points.length - 1].at)
}

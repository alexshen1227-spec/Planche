import { useMemo, useState } from 'react'
import { GYM_EXERCISE_BY_ID, type GymExercise } from '../../data/gym/exercises'
import type { Unit } from '../../data/gym/catalog'
import { activeLocation } from '../../lib/gym/draft'
import { countWord, FIRST_ESTIMATE_NOTE, gymRecords, isFirstEstimate, isUnloadedSet } from '../../lib/gym/progression'
import { formatLoad, recordsZeroLoad, unitFor } from '../../lib/gym/units'
import type { GymSet } from '../../lib/gym/types'
import { useStore } from '../../lib/store'
import { liftSeries } from '../../lib/gym/performance'
import { PerformanceChart, seriesMetric, seriesValue } from './PerformanceChart'
import { EmptyState } from '../ds'

function describeSet(ex: GymExercise, set: GymSet, unit: Unit): string {
  const count = countWord(ex, set.reps, set)
  const effort = set.rpe !== undefined ? ` @${set.rpe}` : ''
  if (recordsZeroLoad(ex)) {
    const setting = formatLoad(set.kg, set.unit ?? unit, ex)
    return `${count} (${setting}${ex.assisted && set.kg ? ' assistance' : ''})${effort}`
  }
  if (isUnloadedSet(ex, set)) return `${count} (load unrecorded)${effort}`
  return `${set.kg ? `${formatLoad(set.kg, set.unit ?? unit)} × ` : ''}${count}${effort}`
}

/** The working sets of one lift, compared at the same machine when its setting depends on the gym. */
export function ExerciseHistory({ exerciseId, embedded = false, onOpenSession }: {
  exerciseId: string; embedded?: boolean; onOpenSession?: (id: string) => void
}) {
  const { state } = useStore()
  const gym = state.gym
  const ex = GYM_EXERCISE_BY_ID[exerciseId]
  const active = activeLocation(gym)
  const [pickedPlace, setPickedPlace] = useState<string>()
  const [pickedMetric, setPickedMetric] = useState<string>()
  const [showAll, setShowAll] = useState(false)
  const allRows = useMemo(
    () =>
      [...(gym?.sessions ?? [])]
        .filter((s) => s.exercises.some((e) => e.exerciseId === exerciseId))
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((s) => ({
          s,
          sets: s.exercises.filter((e) => e.exerciseId === exerciseId).flatMap((e) => e.sets.filter((x) => !x.warmup && x.reps > 0)),
        })).filter(({ sets }) => sets.length),
    [gym?.sessions, exerciseId],
  )
  const placeIds = [...new Set(allRows.map(({ s }) => s.locationId))]
  const machine = ex?.load === 'machine' || ex?.load === 'cable'
  const selected = [pickedPlace, active?.id, placeIds[0]].find((id) => id !== undefined && placeIds.includes(id))
  const rows = useMemo(() => machine ? allRows.filter(({ s }) => s.locationId === selected) : allRows, [allRows, machine, selected])
  const location = machine ? gym?.locations.find((l) => l.id === selected) : active
  const unit = ex ? unitFor(ex, location) : 'kg'
  const series = useMemo(() => liftSeries(rows.map(({ s }) => s), exerciseId), [rows, exerciseId])
  const primary = series.find((entry) => entry.key === pickedMetric) ?? series[0]
  const values = primary?.points.map((p) => p.value) ?? []
  const best = primary?.kind === 'assistance' ? Math.min(...values) : Math.max(...values)
  const record = useMemo(() => gym ? gymRecords(gym.sessions, machine ? selected : undefined)[exerciseId] : undefined, [gym, exerciseId, machine, selected])
  if (!ex) return null
  if (!rows.length) {
    return (
      <EmptyState icon="dumbbell" title={`No ${ex.name.toLowerCase()} yet`}>
        Log it once and its history starts here.
      </EmptyState>
    )
  }
  const place = (id: string) => gym?.locations.find((l) => l.id === id)?.name ?? 'A deleted place'
  return (
    <div className="space-y-4">
      {!embedded && <div>
        <h2 className="font-display text-title2 font-semibold">{ex.name}</h2>
        <p className="text-footnote text-ink3">{ex.cue}</p>
      </div>}
      {machine && selected ? (
        <label className="flex items-center gap-2 text-footnote text-ink2">
          Machine at
          {placeIds.length === 1 ? place(selected) : (
            <select aria-label="Gym for machine history" value={selected} onChange={(e) => setPickedPlace(e.target.value)}
              className="min-h-11 rounded-control border border-line bg-raised px-3 text-ink">
              {placeIds.map((id) => <option key={id} value={id}>{place(id)}</option>)}
            </select>
          )}
        </label>
      ) : null}
      {series.length > 1 && primary && <label className="block text-caption font-medium text-ink2">Measurement
        <select value={primary.key} onChange={(event) => setPickedMetric(event.target.value)}
          className="mt-1 block min-h-11 w-full rounded-control border border-line bg-raised px-3 text-footnote text-ink">
          {series.map((entry) => <option key={entry.key} value={entry.key}>{seriesMetric(entry, unit)}</option>)}
        </select>
      </label>}
      <dl className="grid grid-cols-3 gap-2">
        <div className="rounded-inner bg-raised p-3">
          <dt className="text-caption text-ink3">Sessions</dt>
          <dd className="text-title2 font-semibold tnum">{rows.length}</dd>
        </div>
        <div className="rounded-inner bg-raised p-3">
          <dt className="text-caption text-ink3">{primary?.kind === 'estimate' ? 'Heaviest' : primary ? seriesMetric(primary, unit) : 'Best set'}</dt>
          <dd className="text-title3 font-semibold tnum">{primary?.kind === 'estimate' && record?.heaviest ? formatLoad(record.heaviest.kg, unit) : primary ? seriesValue(primary, best, unit) : '—'}</dd>
        </div>
        <div className="rounded-inner bg-raised p-3">
          <dt className="text-caption text-ink3">{primary?.kind === 'estimate' ? 'Est. max' : 'Latest comparable set'}</dt>
          <dd className="text-title3 font-semibold tnum">{primary?.kind === 'estimate' && record?.bestE1rm ? formatLoad(record.bestE1rm.kg, unit) : primary ? seriesValue(primary, values[values.length - 1], unit) : '—'}</dd>
          {primary?.kind === 'estimate' && record?.bestE1rm && isFirstEstimate(record) ? <p className="text-caption text-ink3">{FIRST_ESTIMATE_NOTE}</p> : null}
        </div>
      </dl>
      <PerformanceChart shown={primary} unit={unit} gymName={machine && selected ? place(selected) : undefined} />
      <ol className="divide-y divide-line">
        {(embedded && !showAll ? rows.slice(0, 5) : rows).map(({ s, sets }) => (
          <li key={s.id} className="py-2.5">
            <div className="flex items-baseline justify-between gap-2">
              {onOpenSession ? <button type="button" className="min-h-11 text-left text-footnote font-semibold text-accent-text underline underline-offset-2"
                onClick={() => onOpenSession(s.id)} aria-label={`Review ${ex.name} on ${new Date(s.startedAt).toLocaleDateString()}`}>
                {new Date(s.startedAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}
              </button> : <span className="text-footnote font-semibold">
                {new Date(s.startedAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}
              </span>}
              <span className="text-caption text-ink3">{place(s.locationId)}</span>
            </div>
            <p className="mt-0.5 text-footnote tnum text-ink2">
              {sets.map((set) => describeSet(ex, set, unit)).join(' · ')}
            </p>
          </li>
        ))}
      </ol>
      {embedded && rows.length > 5 && <button type="button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}
        className="min-h-11 text-footnote font-semibold text-accent-text">{showAll ? 'Show recent sessions' : `Show ${rows.length - 5} earlier ${rows.length === 6 ? 'session' : 'sessions'}`}</button>}
    </div>
  )
}

import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import type { Unit } from '../../data/gym/catalog'
import type { LiftSeries } from '../../lib/gym/performance'
import { displayLoad, formatLoad, unloadedLabel } from '../../lib/gym/units'
import { fmtDate } from '../../lib/time'
import { HoldLineChart } from '../charts'

export function seriesMetric(series: LiftSeries, unit: Unit) {
  const exercise = GYM_EXERCISE_BY_ID[series.id]
  const load = series.loadKg ? ` at ${formatLoad(series.loadKg, unit)}`
    : series.loadKg === 0 && exercise?.stepFrom === 'sled' ? ' with an empty sled' : ''
  switch (series.kind) {
    case 'estimate': return 'Estimated max'
    case 'assistance': return `Least assistance for ${series.minReps}+ reps`
    case 'seconds': return `Longest ${GYM_EXERCISE_BY_ID[series.id]?.pattern === 'carry' ? 'carry' : 'hold'}${load}`
    case 'contacts': return `Session contacts${load}`
    case 'distance': return `Distance completed${load}`
    default: return `Most reps${load || (unloadedLabel(exercise) === 'Band' ? ' with a band' : ' at bodyweight')}`
  }
}

export function seriesValue(series: LiftSeries, value: number, unit: Unit): string {
  if (series.kind === 'assistance') return value === 0 ? 'No assistance' : formatLoad(value, unit)
  if (series.kind === 'estimate') return formatLoad(value, unit)
  return `${value} ${series.kind === 'seconds' ? 's' : series.kind === 'distance' ? 'm' : series.kind}`
}

export function PerformanceChart({ shown, unit, gymName }: { shown?: LiftSeries; unit: Unit; gymName?: string }) {
  if (!shown || shown.points.length < 2) {
    return <p className="text-caption text-ink3">Log this exercise in two sessions with comparable sets to see its trend.</p>
  }
  const name = GYM_EXERCISE_BY_ID[shown.id].name + (gymName ? ` · ${gymName}` : '')
  const label = seriesMetric(shown, unit)
  const weight = shown.kind === 'assistance' || shown.kind === 'estimate'
  const band = unloadedLabel(GYM_EXERCISE_BY_ID[shown.id]) === 'Band'
  return (
    <section className="space-y-2">
      <h3 className="font-display text-body font-semibold">{label}</h3>
      <HoldLineChart points={shown.points} height={160} label={`${label} for ${name}`}
        format={(v) => seriesValue(shown, v, unit)} axisFormat={(v) => String(weight ? displayLoad(v, unit) : v)} />
      <dl aria-label="Last two comparable sessions" className="grid grid-cols-2 gap-2 text-footnote">
        {shown.points.slice(-2).map((point, i) => (
          <div key={i} className="min-w-0">
            <dt className="text-caption text-ink3">{i === 0 ? 'Previous' : 'Latest'} · {fmtDate(point.at)}</dt>
            <dd className="font-semibold tnum text-ink">{seriesValue(shown, point.value, unit)}</dd>
          </div>
        ))}
      </dl>
      <p className="text-caption text-ink3">
        {shown.kind === 'estimate' ? 'Estimated from each session’s best eligible working set, adjusted for effort.'
          : shown.kind === 'assistance' ? `Each point shows the least help you used for at least ${shown.minReps} reps on this machine.`
          : band ? 'Compare sessions using the same band and starting stretch.'
          : shown.kind === 'contacts' || shown.kind === 'distance' ? 'Each point totals the working sets completed in one session.'
          : 'Each point is your best working set in one session at the same load.'}
      </p>
    </section>
  )
}

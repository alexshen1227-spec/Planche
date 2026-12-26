import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react'
import { holdAxis, niceTicks } from '../lib/chartAxis'
import { addDays, dayKey, fmtDuration, fmtHold, fmtShortDay, weekStart } from '../lib/time'
import { useToday } from '../lib/useToday'
import type { WeekVolume } from '../lib/stats'
import type { Session } from '../types'
import type { GymSession } from '../lib/gym/types'
import { skillVisitsBetween } from '../lib/skillSession'
import { workingSkillSets, skillHoldSecOf } from '../lib/progressTotals'
import { gymVisitsBetween } from '../lib/gym/performedVisits'
import { Icon } from './Icon'

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver((entries) => setW(entries[0].contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { ref, width: w }
}

/**
 * A smooth path through the points that never overshoots them (monotone cubic,
 * Fritsch-Carlson): a smoothed line must not invent a peak the athlete never
 * held, which a plain spline would between a jump and a plateau.
 */
export function smoothPath(pts: { x: number; y: number }[]): string {
  const n = pts.length
  if (n === 0) return ''
  const f = (v: number) => v.toFixed(1)
  if (n === 1) return `M${f(pts[0].x)},${f(pts[0].y)}`
  const dx: number[] = []
  const m: number[] = []
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1].x - pts[i].x)
    m.push(dx[i] > 0 ? (pts[i + 1].y - pts[i].y) / dx[i] : 0)
  }
  const t: number[] = [m[0]]
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2)
  t.push(m[n - 2])
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0
      t[i + 1] = 0
      continue
    }
    const a = t[i] / m[i]
    const b = t[i + 1] / m[i]
    const h = Math.hypot(a, b)
    if (h > 3) {
      t[i] = (3 * a * m[i]) / h
      t[i + 1] = (3 * b * m[i]) / h
    }
  }
  let d = `M${f(pts[0].x)},${f(pts[0].y)}`
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3
    d += ` C${f(pts[i].x + h)},${f(pts[i].y + t[i] * h)} ${f(pts[i + 1].x - h)},${f(pts[i + 1].y - t[i + 1] * h)} ${f(pts[i + 1].x)},${f(pts[i + 1].y)}`
  }
  return d
}

interface TipState {
  x: number
  y: number
  lines: string[]
}

function Tooltip({ tip }: { tip: TipState | null }) {
  if (!tip) return null
  return (
    <div
      className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-control border border-line bg-raised px-2.5 py-1.5 text-caption leading-relaxed text-ink shadow-pop"
      style={{ left: tip.x, top: tip.y - 8 }}
    >
      {tip.lines.map((l, i) => (
        <div key={i} className={i === 0 ? 'font-medium' : 'text-ink2'}>
          {l}
        </div>
      ))}
    </div>
  )
}

/** Single-series line: best hold per session over time, with an unlock-goal line. */
export function HoldLineChart({
  points,
  goal,
  height = 200,
  emptyHint,
  label = 'Best hold per session',
  format,
  axisFormat,
}: {
  points: { at: number; value: number }[]
  goal?: number
  height?: number
  /**
   * Replaces the "log more sessions" prompt when the series is empty for a
   * reason other than not having trained. Telling an athlete with twenty
   * logged sessions to log some sessions reads as the app being broken.
   */
  emptyHint?: string
  /** What one point is, for the accessible summary — it must name the same quantity as the heading. */
  label?: string
  /** How a value reads (default: a hold time). The gym's estimated maxes pass a load. */
  format?: (value: number) => string
  /** A compact axis label (no unit), when `format` is too long for the axis. */
  axisFormat?: (value: number) => string
}) {
  const fmtV = format ?? fmtHold
  const { ref, width } = useWidth<HTMLDivElement>()
  const [tip, setTip] = useState<TipState | null>(null)
  const areaGradId = useId()

  if (points.length < 2) {
    return (
      <div ref={ref} className="grid h-[200px] place-items-center px-6 text-center text-[13px] leading-relaxed text-ink3">
        <div>
          <Icon name="chart" size={24} className="mx-auto mb-2 text-ink3" />
          {emptyHint ?? (
            <>
              Log two or more sessions with this hold
              <br />
              and the trend appears here.
            </>
          )}
        </div>
      </div>
    )
  }

  const pad = { l: 34, r: 46, t: 14, b: 24 }
  const w = Math.max(width, 280)
  const iw = w - pad.l - pad.r
  const ih = height - pad.t - pad.b
  const t0 = points[0].at
  const t1 = points[points.length - 1].at
  const span = Math.max(1, t1 - t0)
  const maxV = Math.max(1, ...points.map((p) => p.value), goal ?? 0) * 1.12
  const x = (t: number) => pad.l + ((t - t0) / span) * iw
  const y = (v: number) => pad.t + ih - (v / maxV) * ih
  const ticks = niceTicks(maxV)
  const path = smoothPath(points.map((p) => ({ x: x(p.at), y: y(p.value) })))
  const area = `${path} L${x(t1).toFixed(1)},${(pad.t + ih).toFixed(1)} L${x(t0).toFixed(1)},${(pad.t + ih).toFixed(1)} Z`
  const last = points[points.length - 1]

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const mx = e.clientX - rect.left
    let best = points[0]
    let bd = Infinity
    for (const p of points) {
      const d = Math.abs(x(p.at) - mx)
      if (d < bd) {
        bd = d
        best = p
      }
    }
    setTip({ x: x(best.at), y: y(best.value), lines: [fmtV(best.value), fmtShortDay(best.at)] })
  }

  // Read out for anyone who cannot see the line. Tooltips here are mouse-only,
  // so on a phone — this app's main device — the summary is the only way to
  // get the numbers out of the chart at all.
  const summary = `${label}. ${points.length} points from ${fmtShortDay(t0)} to ${fmtShortDay(
    t1,
  )}, ${fmtV(points[0].value)} to ${fmtV(last.value)}${
    goal ? `, against a ${fmtV(goal)} goal` : ''
  }.`

  return (
    // overflow-x-auto matches TrainingHeatmap below: the SVG has a 280px
    // floor, and at a 320px viewport the card only offers ~248px, so without
    // this the whole page scrolled sideways.
    <div ref={ref} className="relative overflow-x-auto">
      <svg
        width={w}
        height={height}
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={(e) => {
          // Keep the reading visible after a tap; only a departing mouse
          // clears it, since a finger has nowhere to "leave" to.
          if (e.pointerType === 'mouse') setTip(null)
        }}
        // Horizontal drags scrub the chart, vertical ones still scroll the page.
        style={{ touchAction: 'pan-y' }}
        className="block"
        role="img"
        aria-label={summary}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={w - pad.r} y1={y(t)} y2={y(t)} stroke="var(--t-grid)" strokeWidth={1} />
            <text x={pad.l - 8} y={y(t) + 4} textAnchor="end" fontSize={12} fill="var(--t-ink3)" className="tnum">
              {axisFormat ? axisFormat(t) : format ? fmtV(t) : `${t}s`}
            </text>
          </g>
        ))}
        {goal ? (
          <g>
            <line x1={pad.l} x2={w - pad.r} y1={y(goal)} y2={y(goal)} stroke="var(--t-accent-soft)" strokeWidth={2} />
            <text x={w - pad.r + 6} y={y(goal) + 4} fontSize={12} fill="var(--t-ink3)">
              goal {goal}s
            </text>
          </g>
        ) : null}
        <defs>
          <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--t-chart1)" stopOpacity={0.26} />
            <stop offset="100%" stopColor="var(--t-chart1)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${areaGradId})`} />
        <path d={path} fill="none" stroke="var(--t-chart1)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
        {points.map((p) => (
          <circle
            key={p.at}
            cx={x(p.at)}
            cy={y(p.value)}
            r={4}
            fill="var(--t-chart1)"
            stroke="var(--t-surface)"
            strokeWidth={2}
          />
        ))}
        {tip ? <line x1={tip.x} x2={tip.x} y1={pad.t} y2={pad.t + ih} stroke="var(--t-line-strong)" strokeWidth={1} /> : null}
        <text x={x(last.at)} y={y(last.value) - 10} textAnchor="middle" fontSize={12} fontWeight={600} fill="var(--t-ink)" className="tnum">
          {fmtV(last.value)}
        </text>
        <line x1={pad.l} x2={w - pad.r} y1={pad.t + ih} y2={pad.t + ih} stroke="var(--t-line-strong)" strokeWidth={1} />
        {span > 14 * 86_400_000 ? (
          <text x={pad.l + iw / 2} y={height - 6} textAnchor="middle" fontSize={12} fill="var(--t-ink3)">
            {fmtShortDay(t0 + span / 2)}
          </text>
        ) : null}
        <text x={pad.l} y={height - 6} fontSize={12} fill="var(--t-ink3)">
          {fmtShortDay(t0)}
        </text>
        <text x={w - pad.r} y={height - 6} textAnchor="end" fontSize={12} fill="var(--t-ink3)">
          {fmtShortDay(t1)}
        </text>
      </svg>
      <Tooltip tip={tip} />
    </div>
  )
}

/**
 * One cell per training day. Skill and gym sessions share the same local
 * calendar date; their completed working sets determine its shade.
 */
export function TrainingHeatmap({ sessions, gymSessions, weeks = 16 }: { sessions: Session[]; gymSessions?: GymSession[]; weeks?: number }) {
  const [tip, setTip] = useState<TipState | null>(null)
  const [selected, setSelected] = useState('')
  // Keyed on the date too: a screen left open past midnight kept the old week
  // as its last column and never marked the new day.
  const today = useToday()
  const { byDay, start } = useMemo(() => {
    const now = Date.now()
    const start = addDays(weekStart(now), -7 * (weeks - 1))
    const map = new Map<string, { skill: number; gym: number; sets: number; sec: number }>()
    const dayOf = (at: number) => {
      const key = dayKey(at)
      const day = map.get(key) ?? { skill: 0, gym: 0, sets: 0, sec: 0 }
      map.set(key, day)
      return day
    }
    for (const visit of skillVisitsBetween(sessions, start, now + 1)) {
      if (!visit.countsDay) continue
      const day = dayOf(visit.at)
      day.skill++
      day.sets += workingSkillSets(visit)
      day.sec += skillHoldSecOf(visit.sets)
    }
    for (const { at, workingSets } of gymVisitsBetween(gymSessions ?? [], start, now + 1)) {
      if (!workingSets) continue
      const day = dayOf(at)
      day.gym++
      day.sets += workingSets
    }
    return { byDay: map, start }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, gymSessions, weeks, today])

  const cell = 13
  const gap = 3
  const labelW = 26
  const labelH = 16
  const w = labelW + weeks * (cell + gap)
  const h = labelH + 7 * (cell + gap)

  const describeDay = (k: string) => {
    const day = byDay.get(k)
    if (!day) return ['No training logged']
    const sessions = [day.skill && `${day.skill} skill session${day.skill === 1 ? '' : 's'}`,
      day.gym && `${day.gym} gym session${day.gym === 1 ? '' : 's'}`].filter(Boolean).join(' and ')
    return [sessions,
      `${day.sets} working ${day.sets === 1 ? 'set' : 'sets'}${day.sec ? ` · ${fmtDuration(Math.round(day.sec))} held` : ''}`]
  }
  const FILL = ['var(--t-grid)', 0.25, 0.45, 0.7, 1] as const

  const monthLabels: { x: number; label: string }[] = []
  let lastMonth = -1
  for (let wk = 0; wk < weeks; wk++) {
    const d = new Date(addDays(start, wk * 7))
    if (d.getMonth() !== lastMonth) {
      lastMonth = d.getMonth()
      monthLabels.push({ x: labelW + wk * (cell + gap), label: d.toLocaleString(undefined, { month: 'short' }) })
    }
  }

  return (
    <div className="relative overflow-x-auto">
      <svg
        width={w}
        height={h}
        role="img"
        aria-label={`Consistency: ${byDay.size} training ${byDay.size === 1 ? 'day' : 'days'} in the last ${weeks} weeks, darker squares mean more working sets`}
        className="block"
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setTip(null)
        }}
        style={{ touchAction: 'pan-y' }}
      >
        {monthLabels.map((m) => (
          <text key={m.x} x={m.x} y={10} fontSize={10.5} fill="var(--t-ink3)">
            {m.label}
          </text>
        ))}
        {(['M', 'W', 'F'] as const).map((d, i) => (
          <text key={d} x={0} y={labelH + (i * 2 + 1) * (cell + gap) - 3} fontSize={10.5} fill="var(--t-ink3)">
            {d}
          </text>
        ))}
        {Array.from({ length: weeks * 7 }, (_, i) => {
          const wk = Math.floor(i / 7)
          const day = i % 7
          const ts = addDays(start, wk * 7 + day)
          const k = dayKey(ts)
          if (ts > Date.now() && k !== today) return null
          const info = byDay.get(k)
          const lv = !info ? 0 : info.sets < 5 ? 1 : info.sets < 10 ? 2 : info.sets < 16 ? 3 : 4
          const x = labelW + wk * (cell + gap)
          const y = labelH + day * (cell + gap)
          const hover = () =>
            setTip({
              x: x + cell / 2,
              y,
              lines: [fmtShortDay(ts), ...describeDay(k)],
            })
          return (
            <rect
              key={k}
              x={x}
              y={y}
              width={cell}
              height={cell}
              rx={3.5}
              fill={lv === 0 ? FILL[0] : 'var(--t-chart1)'}
              fillOpacity={lv === 0 ? 1 : (FILL[lv] as number)}
              stroke={k === today ? 'var(--t-accent)' : 'none'}
              strokeWidth={k === today ? 1.5 : 0}
              onPointerEnter={hover}
              onPointerMove={hover}
              onPointerDown={() => { setSelected(k); setTip(null) }}
            />
          )
        })}
      </svg>
      <div className="mt-2 flex items-center justify-end gap-1.5 text-[11.5px] text-ink3">
        less
        {[0, 0.25, 0.45, 0.7, 1].map((o, i) => (
          <span
            key={i}
            className="h-[11px] w-[11px] rounded-[3px]"
            style={{
              background: i === 0 ? 'var(--t-grid)' : 'var(--t-chart1)',
              opacity: i === 0 ? 1 : o,
            }}
          />
        ))}
        more
      </div>
      <label className="mt-2 flex flex-wrap items-center gap-2 text-caption text-ink2">
        Inspect a date
        <input type="date" min={dayKey(start)} max={today} value={selected}
          onChange={(e) => { setSelected(e.target.value); setTip(null) }}
          className="min-h-11 rounded-control border border-line bg-raised px-2 text-ink" />
      </label>
      {selected >= dayKey(start) && selected <= today && <p className="mt-1 text-footnote text-ink2" aria-live="polite">{describeDay(selected).join(' · ')}</p>}
      <Tooltip tip={tip} />
    </div>
  )
}

/** Stacked weekly hold-volume columns: the skill lines' own holds vs everything else. */
export function VolumeBarChart({ weeks, height = 200 }: { weeks: WeekVolume[]; height?: number }) {
  const { ref, width } = useWidth<HTMLDivElement>()
  const [tip, setTip] = useState<TipState | null>(null)

  const totals = weeks.map((w) => w.skillSec + w.otherSec)
  const any = totals.some((t) => t > 0)
  if (!any) {
    return (
      <div ref={ref} className="grid h-[200px] place-items-center text-center text-[13px] text-ink3">
        <div>
          <Icon name="chart" size={24} className="mx-auto mb-2 text-ink3" />
          Weekly hold volume shows up here
          <br />
          after your first sessions.
        </div>
      </div>
    )
  }

  const pad = { l: 40, r: 8, t: 26, b: 24 }
  const w = Math.max(width, 280)
  const iw = w - pad.l - pad.r
  const ih = height - pad.t - pad.b
  const maxSec = Math.max(...totals)
  const axis = holdAxis(maxSec)
  const ticks = axis.ticks
  const maxV = Math.max(ticks[ticks.length - 1] * axis.secPerTick, maxSec) || 60
  const slot = iw / weeks.length
  const bw = Math.min(24, slot * 0.55)
  const y = (sec: number) => pad.t + ih - (sec / maxV) * ih

  const totalSkill = weeks.reduce((t, wk) => t + wk.skillSec, 0)
  const totalOther = weeks.reduce((t, wk) => t + wk.otherSec, 0)
  const summary = `Weekly hold volume over ${weeks.length} weeks: ${Math.round(
    totalSkill / 60,
  )} minutes of skill holds and ${Math.round(totalOther / 60)} minutes of accessory holds in total.`

  return (
    <div ref={ref} className="relative">
      {/* In normal flow rather than absolutely positioned over the plot: the
          two labelled swatches need ~190px, which at a narrow width sat on
          top of the top gridline and the tallest bars. */}
      <div className="mb-1 flex flex-wrap items-center justify-end gap-x-4 gap-y-1 text-[12px] text-ink2">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-[3px]" style={{ background: 'var(--t-chart1)' }} />
          Skill holds
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-[3px]" style={{ background: 'var(--t-chart2)' }} />
          Accessory
        </span>
      </div>
      <div className="overflow-x-auto">
      <svg
        width={w}
        height={height}
        onPointerLeave={(e) => {
          if (e.pointerType === 'mouse') setTip(null)
        }}
        style={{ touchAction: 'pan-y' }}
        className="block"
        role="img"
        aria-label={summary}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={w - pad.r} y1={y(t * axis.secPerTick)} y2={y(t * axis.secPerTick)} stroke="var(--t-grid)" strokeWidth={1} />
            <text x={pad.l - 8} y={y(t * axis.secPerTick) + 4} textAnchor="end" fontSize={12} fill="var(--t-ink3)" className="tnum">
              {axis.label(t)}
            </text>
          </g>
        ))}
        {weeks.map((wk, i) => {
          const cx = pad.l + slot * i + slot / 2
          const px = cx - bw / 2
          const baseY = pad.t + ih
          const ph = ((wk.skillSec / maxV) * ih) || 0
          const oh = ((wk.otherSec / maxV) * ih) || 0
          const gap = oh > 0 && ph > 0 ? 2 : 0
          const hover = () =>
            setTip({
              x: cx,
              y: y(wk.skillSec + wk.otherSec),
              lines: [
                `Week of ${fmtShortDay(wk.start)}`,
                `Skill holds ${fmtDuration(wk.skillSec)} · Accessory ${fmtDuration(wk.otherSec)}`,
              ],
            })
          return (
            <g key={wk.start} onPointerEnter={hover} onPointerMove={hover} onPointerDown={hover}>
              <rect x={pad.l + slot * i} y={pad.t} width={slot} height={ih} fill="transparent" />
              {ph > 0 ? (
                <path
                  d={
                    oh > 0
                      ? `M${px},${baseY} L${px},${baseY - ph} L${px + bw},${baseY - ph} L${px + bw},${baseY} Z`
                      : `M${px},${baseY} L${px},${baseY - ph + 4} Q${px},${baseY - ph} ${px + 4},${baseY - ph} L${px + bw - 4},${baseY - ph} Q${px + bw},${baseY - ph} ${px + bw},${baseY - ph + 4} L${px + bw},${baseY} Z`
                  }
                  fill="var(--t-chart1)"
                />
              ) : null}
              {oh > 0 ? (
                <path
                  d={`M${px},${baseY - ph - gap} L${px},${baseY - ph - gap - oh + 4} Q${px},${baseY - ph - gap - oh} ${px + 4},${baseY - ph - gap - oh} L${px + bw - 4},${baseY - ph - gap - oh} Q${px + bw},${baseY - ph - gap - oh} ${px + bw},${baseY - ph - gap - oh + 4} L${px + bw},${baseY - ph - gap} Z`}
                  fill="var(--t-chart2)"
                />
              ) : null}
              {i % 3 === 0 ? (
                <text x={cx} y={height - 6} textAnchor="middle" fontSize={12} fill="var(--t-ink3)">
                  {fmtShortDay(wk.start)}
                </text>
              ) : null}
            </g>
          )
        })}
      </svg>
      </div>
      <Tooltip tip={tip} />
    </div>
  )
}

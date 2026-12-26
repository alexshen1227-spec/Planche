/**
 * How far past this device's clock a record may be stamped before it counts
 * as "in the future". A few minutes covers clocks that disagree; a session
 * dated tomorrow is not recent training and cannot outrank today's answers.
 */
export const CLOCK_SKEW_MS = 10 * 60_000

/** Difference between local calendar dates, including across a daylight-saving change. */
export function calendarDaysBetween(from: number, to: number): number {
  const a = new Date(from), b = new Date(to)
  return (Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86_400_000
}

export function fmtHold(sec: number): string {
  const v = Math.round(sec * 10) / 10
  return `${Number.isInteger(v) ? v : v.toFixed(1)}s`
}

export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h === 0) return `${m}m`
  return `${h}h ${m}m`
}

export function dayKey(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Read local calendar input without accepting an invalid date or a missing hour at a clock change. */
export function parseLocalDateTime(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return undefined
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || dayKey(date.getTime()) !== value.slice(0, 10) ||
      date.getHours() !== Number(value.slice(11, 13)) || date.getMinutes() !== Number(value.slice(14))) return undefined
  return date.getTime()
}

/** Monday 00:00 local time for the week containing ts. */
export function weekStart(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  const dow = (d.getDay() + 6) % 7 // Monday = 0
  d.setDate(d.getDate() - dow)
  return d.getTime()
}

export function addDays(ts: number, days: number): number {
  const d = new Date(ts)
  d.setDate(d.getDate() + days)
  return d.getTime()
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function fmtDate(ts: number): string {
  const now = new Date()
  const d = new Date(ts)
  if (dayKey(ts) === dayKey(now.getTime())) return 'Today'
  if (dayKey(ts) === dayKey(addDays(now.getTime(), -1))) return 'Yesterday'
  const sameYear = d.getFullYear() === now.getFullYear()
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${sameYear ? '' : ` ${d.getFullYear()}`}`
}

export function fmtTime(ts: number): string {
  const d = new Date(ts)
  const h = d.getHours()
  const ampm = h >= 12 ? 'pm' : 'am'
  const hh = h % 12 === 0 ? 12 : h % 12
  return `${hh}:${String(d.getMinutes()).padStart(2, '0')}${ampm}`
}

export function fmtShortDay(ts: number): string {
  const d = new Date(ts)
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`
}

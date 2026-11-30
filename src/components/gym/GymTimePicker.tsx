import { useState } from 'react'
import { isGymTimeBudget, MAX_DAY_MINUTES, MIN_GYM_MINUTES } from '../../lib/sessionRoom'
import { Button, ToggleChip } from '../ds'

const PRESETS = [15, 20, 30, 45, 60, 75, 90]

export function GymTimePicker({ minutes, onChange }: { minutes: number; onChange: (minutes: number) => void }) {
  const [other, setOther] = useState<string | null>(null)
  const exact = Number(other)
  const apply = (value: number) => { onChange(value); setOther(null) }
  return <fieldset className="mt-3">
    <legend className="text-caption font-medium text-ink3">Time</legend>
    <div className="mt-1 flex flex-wrap gap-2">
      {[...new Set([...PRESETS, minutes])].sort((a, b) => a - b).map((m) => (
        <ToggleChip key={m} active={minutes === m} onClick={() => apply(m)}>{m} min</ToggleChip>
      ))}
      <ToggleChip active={other !== null} onClick={() => setOther(other === null ? String(minutes) : null)}>Other time</ToggleChip>
    </div>
    {other !== null && <form className="mt-2" onSubmit={(e) => { e.preventDefault(); if (isGymTimeBudget(exact)) apply(exact) }}>
      <label htmlFor="gym-today-minutes" className="text-footnote font-semibold">Minutes available today</label>
      <div className="mt-1 flex items-center gap-2">
        <input id="gym-today-minutes" type="number" inputMode="numeric" min={MIN_GYM_MINUTES} max={MAX_DAY_MINUTES} step={1} required
          value={other} onChange={(e) => setOther(e.target.value)} aria-describedby="gym-time-range"
          className="min-h-11 w-28 rounded-control border border-line bg-surface px-3 text-body" />
        <Button type="submit" variant="secondary" disabled={!isGymTimeBudget(exact)}>Set time</Button>
      </div>
      <p id="gym-time-range" className="mt-1 text-caption text-ink2">{MIN_GYM_MINUTES} to {MAX_DAY_MINUTES} whole minutes, including any opener.</p>
    </form>}
  </fieldset>
}

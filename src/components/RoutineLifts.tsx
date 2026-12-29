import { useMemo, useState } from 'react'
import type { RoutineLift } from '../types'
import { GYM_EXERCISES, GYM_EXERCISE_BY_ID } from '../data/gym/exercises'
import { MUSCLE_BY_ID, PATTERN_LABEL } from '../data/gym/catalog'
import { searchExercises } from '../lib/gym/availability'
import { loadIssue, minLiftTarget, missingEquipment } from '../lib/gym/personalPlan'
import { countUnit, countWord, plyoGate } from '../lib/gym/progression'
import type { GymLocation } from '../lib/gym/types'
import { canEnterLoad, entryLoad, toKg, unitFor } from '../lib/gym/units'
import { useStore } from '../lib/store'
import { Icon } from './Icon'
import { Button, ToggleChip } from './ds'

export const field = 'mt-1 block min-h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-body font-normal text-ink'
export const label = 'block min-w-0 text-footnote font-semibold text-ink2'
export const iconButton = 'grid h-11 w-11 shrink-0 place-items-center rounded-control text-ink2 hover:bg-raised disabled:opacity-30'

export function NumberField({ title, value, limit, min = 1, onChange }: {
  title: string; value: number; limit: number; min?: number; onChange: (n: number) => void
}) {
  const valid = Number.isInteger(value) && value >= min && value <= limit
  return <label className={label}>{title}
    <input type="number" inputMode="numeric" aria-label={title} min={min} max={limit} step={1} aria-invalid={!valid}
      className={field + ' text-center tnum aria-invalid:border-danger-text'} value={value < 0 || (min > 0 && value === 0) ? '' : value}
      onFocus={(e) => e.target.select()} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : min ? 0 : -1)} />
    {!valid && <span className="text-caption text-danger-text">{min}–{limit}, whole numbers</span>}
  </label>
}

export function LiftPicker({ location, youth, onChoose, onCancel }: {
  location?: GymLocation; youth: boolean; onChoose: (id: string) => void; onCancel: () => void
}) {
  const { state } = useStore()
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState('All')
  const [limit, setLimit] = useState(30)
  const choices = useMemo(() => {
    const now = Date.now()
    return searchExercises(GYM_EXERCISES, query)
      .filter((e) => group === 'All' || e.primary.some((m) => MUSCLE_BY_ID[m].group === group.toLowerCase()))
      .map((e) => ({ e, missing: missingEquipment(e, location), gate: plyoGate(e, state.gym?.sessions ?? [], youth, now) }))
      .sort((a, b) => Number(!a.gate.allowed) - Number(!b.gate.allowed) || Number(!!a.missing) - Number(!!b.missing))
  }, [location, state.gym, query, group, youth])
  return <>
    <h2 className="pr-10 font-display text-[22px] font-bold">Add a gym exercise</h2>
    <input type="search" autoFocus className={field} placeholder="Search rows, lats, dumbbells…" aria-label="Search gym exercises" value={query}
      onChange={(e) => { setQuery(e.target.value); setLimit(30) }} />
    <div className="flex flex-wrap gap-1.5">
      {['All', 'Back', 'Chest', 'Legs', 'Arms', 'Shoulders', 'Core'].map((name) => <ToggleChip key={name} active={name === group}
        onClick={() => { setGroup(name); setLimit(30) }}>{name}</ToggleChip>)}
    </div>
    <div key={group + query} className="max-h-[44vh] overflow-y-auto rounded-control border border-line">
      {choices.slice(0, limit).map(({ e, missing, gate }) => (
        <button key={e.id} aria-label={e.name} disabled={!gate.allowed} onClick={() => onChoose(e.id)}
          className="flex min-h-14 w-full items-center justify-between gap-2 border-b border-line px-3 py-2 text-left last:border-0 hover:bg-raised disabled:opacity-60">
          <span>
            <span className="block text-body font-semibold">{e.name}</span>
            <span className="block text-caption text-ink2">{!gate.allowed ? gate.reason : missing ? 'Needs ' + missing : PATTERN_LABEL[e.pattern] + ' · ' + e.primary.map((m) => MUSCLE_BY_ID[m].label).join(', ')}</span>
          </span>
          {gate.allowed && <Icon name="plus" size={16} className="shrink-0 text-accent-text" />}
        </button>
      ))}
      {limit < choices.length && <Button full variant="ghost" onClick={() => setLimit(limit + 40)}>Show more exercises</Button>}
      {!choices.length && <p className="p-4 text-body text-ink2">No matches. Try another muscle or movement.</p>}
    </div>
    <Button full variant="secondary" onClick={onCancel}>Back to routine</Button>
  </>
}

export function LiftCard({ item, index, youth, location, onSwap, onRemove, onChange }: {
  item: RoutineLift; index: number; youth: boolean; location?: GymLocation
  onSwap: () => void; onRemove: () => void; onChange: (patch: Partial<RoutineLift>) => void
}) {
  const ex = GYM_EXERCISE_BY_ID[item.exerciseId]
  const missing = missingEquipment(ex, location)
  const unit = unitFor(ex, location)
  const count = countUnit(ex)
  const minimum = minLiftTarget(ex, youth, item.kg)
  const issue = loadIssue(item, location)
  const loadLabel = ex.assisted ? 'Assistance' : ex.load === 'bodyweight' ? 'Added weight' : ex.load === 'dumbbell' ? 'Per dumbbell' : 'Weight'
  return <>
    <div className="flex items-start gap-2">
      <button className="min-h-11 min-w-0 flex-1 text-left" aria-label={'Change gym exercise ' + (index + 1)} onClick={onSwap}>
        <span className="block font-semibold">{index + 1}. {ex.name} <Icon name="chevronD" size={13} className="inline" /></span>
        <span className="text-caption text-ink2">{PATTERN_LABEL[ex.pattern]}{ex.unilateral && ' · Each side'}</span>
      </button>
      <button aria-label={'Remove gym exercise ' + (index + 1)} className={iconButton} onClick={onRemove}><Icon name="trash" size={16} /></button>
    </div>
    {missing && <p className="text-footnote text-danger-text">Needs {missing}. Change the exercise or training place before starting.</p>}
    <div className="grid grid-cols-3 gap-2">
      <NumberField title="Sets" value={item.sets} limit={20} onChange={(sets) => onChange({ sets })} />
      <NumberField title={count === 'seconds' ? 'Time (s)' : count === 'trips' ? 'Trips' : count === 'contacts' ? 'Contacts' : 'Reps'}
        min={minimum} value={item.target} limit={count === 'seconds' ? 600 : 100} onChange={(target) => onChange({ target })} />
      <NumberField title="Rest (s)" value={item.restSec} min={0} limit={1200} onChange={(restSec) => onChange({ restSec })} />
    </div>
    {item.target < minimum && minimum > 1 && <p className="text-caption text-ink2">Careful mode keeps loaded targets at {minimum} reps or more.</p>}
    {canEnterLoad(ex, location) || item.kg !== undefined ? <label className={label}>{loadLabel} ({unit}) · optional
      <input type="number" inputMode="decimal" min="0" step="any" placeholder="Choose during workout" className={field}
        value={item.kg === undefined ? '' : entryLoad(item.kg, unit)}
        onFocus={(e) => e.target.select()} onChange={(e) => onChange({ kg: e.target.value === '' ? undefined : toKg(Number(e.target.value), unit) })} />
    </label> : null}
    {issue && <p className="text-footnote text-danger-text">{issue}</p>}
  </>
}

export function LiftList({ lifts, location }: { lifts: RoutineLift[]; location?: GymLocation }) {
  return <ol className="divide-y divide-line">
    {lifts.map((it, i) => {
      const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
      const unit = unitFor(ex, location)
      return <li key={i} className="py-2.5">
        <span className="block text-body font-semibold">{ex.name}</span>
        <span className="text-footnote text-ink2">{it.sets}×{countWord(ex, it.target)}{ex.unilateral ? ' each side' : ''}
          {it.kg !== undefined && ' · ' + entryLoad(it.kg, unit) + ' ' + unit + (ex.assisted ? ' assistance' : '')} · {it.restSec}s rest</span>
      </li>
    })}
  </ol>
}

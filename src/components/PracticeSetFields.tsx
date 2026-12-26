import type { ReactNode } from 'react'
import type { AssistType } from '../types'
import { CATEGORY_LABEL, EXERCISES, EXERCISE_BY_ID } from '../data/exercises'
import { surfaceLabel, TRAINING_SURFACES } from '../data/equipment'
import { assistAppliesTo, isSurfaceAware } from '../lib/skills'
import { lastAssistedPractice, recordForSurface, sideRecord } from '../lib/records'
import { useStore } from '../lib/store'
import { fmtHold } from '../lib/time'
import type { PracticeSet } from '../lib/outsidePracticeDraft'
import { ASSIST_LABEL } from './SetupRow'
import { ToggleChip } from './ds'

export function describeRow(row: PracticeSet): string {
  const exercise = EXERCISE_BY_ID[row.exerciseId]
  return [exercise.name, row.side, row.value && (exercise.type === 'hold' ? fmtHold(Number(row.value)) : row.value + ' reps'),
    row.assist && row.assist !== 'none' && ASSIST_LABEL[row.assist]].filter(Boolean).join(' · ')
}

export const field = 'mt-1 block min-h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-body font-normal text-ink'
export const label = 'block text-footnote font-semibold text-ink2'

export function PracticeSetFields({ row, update, at, place, children }: {
  row: PracticeSet; update: (changes: Partial<PracticeSet>) => void; at?: number; place: string; children?: ReactNode
}) {
  const { state } = useStore()
  const ex = EXERCISE_BY_ID[row.exerciseId]
  const surfaceAware = isSurfaceAware(ex)
  const assistAware = assistAppliesTo(ex)
  const assisted = Boolean(row.assist && row.assist !== 'none')
  const record = state.prs[ex.id]
  const previous = assisted ? undefined : ex.perSide
    ? row.side && sideRecord(state.sessions, ex.id, row.side, surfaceAware ? row.surface : undefined)
    : recordForSurface(record, surfaceAware ? row.surface : undefined)?.value
  const lastAssisted = assisted && at !== undefined ? lastAssistedPractice(state.sessions, {
    exerciseId: ex.id, surface: surfaceAware ? row.surface : undefined, side: row.side,
    assist: row.assist, assistNote: row.assistNote, placeId: place || undefined,
  }, at) : undefined
  return <>
    <label className={label}>Exercise
      <select className={field} value={ex.id} onChange={(event) => update({ exerciseId: event.target.value, value: '', side: undefined,
        assist: undefined, assistNote: undefined, rpe: undefined })}>
        {Object.entries(CATEGORY_LABEL).map(([cat, name]) => <optgroup key={cat} label={name}>
          {EXERCISES.filter((e) => e.category === cat).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
        </optgroup>)}
      </select>
    </label>
    {surfaceAware && <fieldset><legend className={label}>Surface</legend><div className="mt-1 flex flex-wrap gap-2">
      {TRAINING_SURFACES.map((s) => <ToggleChip key={s.id} active={s.id === row.surface} onClick={() => update({ surface: s.id })}>{s.label}</ToggleChip>)}
    </div></fieldset>}
    {ex.perSide && <fieldset><legend className={label}>Which side?</legend><div className="mt-1 flex gap-2">
      {(['left', 'right'] as const).map((s) => <ToggleChip key={s} active={s === row.side} onClick={() => update({ side: s })}>{s === 'left' ? 'Left' : 'Right'}</ToggleChip>)}
    </div></fieldset>}
    <div className="grid grid-cols-2 gap-3">
      <label className={label}>{ex.type === 'hold' ? 'Hold (seconds)' : 'Reps'}
        <input className={field} inputMode={ex.type === 'hold' ? 'decimal' : 'numeric'} type="number"
          step={ex.type === 'hold' ? 0.1 : 1} min={ex.type === 'hold' ? 0 : 1} max={ex.type === 'hold' ? 3600 : 1000}
          value={row.value} onChange={(event) => update({ value: event.target.value })} />
      </label>
      <label className={label}>Effort (RPE)
        <select className={field} value={row.rpe ?? ''} onChange={(event) => update({ rpe: event.target.value ? Number(event.target.value) : undefined })}>
          <option value="">Unrecorded</option>
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <option key={n} value={n}>
            {n === 1 ? '1 · Very easy' : n === 10 ? '10 · Very hard' : n}
          </option>)}
        </select>
      </label>
    </div>
    {children}
    {previous !== undefined && <p className="text-caption text-ink3">{[row.side, surfaceAware && surfaceLabel(row.surface), 'record'].filter(Boolean).join(' ')} · {ex.type === 'hold' ? fmtHold(previous) : previous + ' reps'}</p>}
    {assistAware && <label className={label}>Assistance
      <select className={field} value={row.assist ?? ''} onChange={(event) => update({ assist: event.target.value as AssistType || undefined, assistNote: undefined })}>
        <option value="">Unrecorded</option>{Object.entries(ASSIST_LABEL).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
    </label>}
    {assisted && <label className={label}>Support setup (optional)
      <input className={field} value={row.assistNote ?? ''} maxLength={60} placeholder="e.g. blue band from the top bar"
        onChange={(event) => update({ assistNote: event.target.value })} />
    </label>}
    {lastAssisted && <p className="text-footnote text-ink2">Last hold with this setup · {fmtHold(lastAssisted.value)}</p>}
  </>
}

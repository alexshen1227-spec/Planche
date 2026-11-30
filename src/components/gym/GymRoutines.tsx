import { useMemo, useState } from 'react'
import { GYM_EXERCISES, GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { canDoHere, searchExercises } from '../../lib/gym/availability'
import { fitsGymFocus, FOCUS_LABEL, type GymFocus } from '../../lib/gym/focus'
import { newGymRoutineId } from '../../lib/gym/state'
import type { GymLocation, GymRoutine } from '../../lib/gym/types'
import { isGymTimeBudget, MAX_DAY_MINUTES, MIN_GYM_MINUTES } from '../../lib/sessionRoom'
import { Button, Sheet, ToggleChip } from '../ds'

type RoutineEdit = Omit<GymRoutine, 'updatedAt'>

export function GymRoutines({ routines, selectedId, focus, location, onSelect, onSave, onRemove }: {
  routines: GymRoutine[]; selectedId?: string; focus: GymFocus; location: GymLocation
  onSelect: (routine: RoutineEdit | undefined) => void; onSave: (routine: RoutineEdit) => void; onRemove: (id: string) => void
}) {
  const [edit, setEdit] = useState<RoutineEdit | null>(null)
  const [remove, setRemove] = useState(false)
  const [duration, setDuration] = useState('')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(12)
  const selected = routines.find((r) => r.id === selectedId)
  const defaultMinutes = duration === '' ? undefined : Number(duration)
  const validDuration = defaultMinutes === undefined || isGymTimeBudget(defaultMinutes)
  const isSaved = Boolean(edit && routines.some((r) => r.id === edit.id))
  const options = useMemo(() => {
    if (!edit) return []
    const candidates = GYM_EXERCISES.filter((e) => fitsGymFocus(edit.focus, e) && !edit.anchors.includes(e.id))
    return searchExercises(candidates, query).sort((a, b) => Number(canDoHere(b.id, location)) - Number(canDoHere(a.id, location)))
  }, [edit, query, location])
  const open = (r: RoutineEdit) => {
    setEdit({ ...r, anchors: [...r.anchors] }); setDuration(r.defaultMinutes === undefined ? '' : String(r.defaultMinutes))
    setQuery(''); setLimit(12); setRemove(false)
  }
  const close = () => { setEdit(null); setRemove(false) }
  return <div className="mt-4">
    <div className="flex items-center justify-between gap-2">
      <label htmlFor="gym-routine-select" className="text-footnote font-semibold">Saved routines</label>
      <Button variant="ghost" onClick={() => open({ id: newGymRoutineId(), name: '', focus, anchors: [] })}>New routine</Button>
    </div>
    {routines.length > 0 && <div className="flex items-center gap-2">
      <select id="gym-routine-select" className="min-h-11 min-w-0 flex-1 rounded-control border border-line bg-surface px-3 text-body" value={selected?.id ?? ''}
        onChange={(e) => onSelect(routines.find((r) => r.id === e.target.value))}>
        <option value="">Coach’s usual workout</option>
        {routines.map((r) => <option key={r.id} value={r.id}>{r.name} · {FOCUS_LABEL[r.focus]}{r.defaultMinutes ? ` · ${r.defaultMinutes} min` : ''}</option>)}
      </select>
      {selected && <Button variant="secondary" onClick={() => open(selected)}>Edit routine</Button>}
    </div>}
    <Sheet open={Boolean(edit)} onClose={close} title={isSaved ? 'Edit gym routine' : 'New gym routine'}>
      {edit && <div className="space-y-4">
        <label className="block text-footnote font-semibold">Routine name
          <input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={80} placeholder="Pull A"
            className="mt-1 block min-h-11 w-full rounded-control border border-line bg-surface px-3 text-body" />
        </label>
        <div>
          <label htmlFor="gym-routine-split" className="block text-footnote font-semibold">Workout split</label>
          <select id="gym-routine-split" className="mt-1 block min-h-11 w-full rounded-control border border-line bg-surface px-3 text-body" value={edit.focus}
            onChange={(e) => {
              const next = e.target.value as GymFocus
              setEdit({ ...edit, focus: next, anchors: edit.anchors.filter((id) => fitsGymFocus(next, GYM_EXERCISE_BY_ID[id])) })
              setQuery(''); setLimit(12)
            }}>
            {(Object.keys(FOCUS_LABEL) as GymFocus[]).map((f) => <option key={f} value={f}>{FOCUS_LABEL[f]}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-footnote font-semibold" htmlFor="routine-default-minutes">Default minutes (optional)</label>
          <input id="routine-default-minutes" type="number" inputMode="numeric" step={1} min={MIN_GYM_MINUTES} max={MAX_DAY_MINUTES}
            aria-describedby="routine-duration-hint" aria-invalid={!validDuration} value={duration} onChange={(e) => setDuration(e.target.value)}
            className="mt-1 min-h-11 w-28 rounded-control border border-line bg-surface px-3 text-body" />
          <p id="routine-duration-hint" className={`mt-1 text-caption ${validDuration ? 'text-ink2' : 'text-danger-text'}`}>
            {validDuration ? 'Includes any skill opener. Leave blank to keep today’s time.' : `Enter ${MIN_GYM_MINUTES} to ${MAX_DAY_MINUTES} whole minutes.`}
          </p>
        </div>
        <div><p className="text-footnote font-semibold">Anchor exercises</p>
          <p className="text-caption text-ink2">Choose the lifts you want to repeat. The coach fills the other slots and fits today’s equipment, time and recovery.</p>
          {edit.anchors.length > 0 && <ul className="mt-2 flex flex-wrap gap-2" aria-label="Selected anchor exercises">
            {edit.anchors.map((id) => <li key={id}><ToggleChip active onClick={() => setEdit({ ...edit, anchors: edit.anchors.filter((a) => a !== id) })}>
              <span className="sr-only">Remove anchor </span>{GYM_EXERCISE_BY_ID[id].name} <span aria-hidden="true">×</span></ToggleChip></li>)}
          </ul>}
        </div>
        <input aria-label="Search anchor exercises" placeholder="Search exercises or muscles" value={query} onChange={(e) => { setQuery(e.target.value); setLimit(12) }}
          className="min-h-11 w-full rounded-control border border-line bg-surface px-3 text-body" />
        <ul className="max-h-60 overflow-y-auto divide-y divide-line" aria-label="Available anchor exercises">
          {options.slice(0, limit).map((ex) => <li key={ex.id}><button type="button" className="flex min-h-11 w-full items-center justify-between gap-2 text-left text-footnote" onClick={() => setEdit({ ...edit, anchors: [...edit.anchors, ex.id] })}>
            <span>{ex.name}{!canDoHere(ex.id, location) && <span className="block text-caption text-ink3">Needs other equipment</span>}</span><span aria-hidden="true">+</span>
          </button></li>)}
          {!options.length && <li className="py-2 text-footnote text-ink2">No matching exercises in this split.</li>}
          {options.length > limit && <li><Button variant="ghost" onClick={() => setLimit(limit + 24)}>More exercises</Button></li>}
        </ul>
        <Button full disabled={!edit.name.trim() || !validDuration} onClick={() => { onSave({ ...edit, name: edit.name.trim(), defaultMinutes }); close() }}>Save routine</Button>
        {isSaved && (remove ? <div className="rounded-control bg-raised p-3"><p className="text-footnote">Remove {routines.find((r) => r.id === edit.id)?.name} from your saved routines? Your workout history stays available.</p>
          <div className="mt-2 flex gap-2"><Button variant="secondary" onClick={() => setRemove(false)}>Keep routine</Button><Button variant="ghost" onClick={() => { onRemove(edit.id); close() }}>Confirm removal</Button></div>
        </div> : <Button variant="ghost" onClick={() => setRemove(true)}>Remove routine</Button>)}
      </div>}
    </Sheet>
  </div>
}

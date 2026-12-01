import { useState } from 'react'
import type { AssistType, Session, SetLog, TrainingSurface } from '../types'
import { CATEGORY_LABEL, EXERCISES, EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { defaultSurface, surfaceLabel, TRAINING_SURFACES } from '../data/equipment'
import { activeSkills, assistAppliesTo, isSurfaceAware, sessionSkillSteps, stepOfSkill } from '../lib/skills'
import { applySession } from '../lib/engine'
import { lastAssistedPractice, recordForSurface, sideRecord } from '../lib/records'
import { useStore } from '../lib/store'
import { dayKey, fmtHold, parseLocalDateTime } from '../lib/time'
import { confetti } from '../lib/confetti'
import { sfx } from '../lib/audio'
import { pushToast } from '../lib/toast'
import { ASSIST_LABEL } from './SetupRow'
import { Button, ToggleChip } from './ds'
import { Modal } from './ui'

interface PracticeSet {
  exerciseId: string
  value: string
  surface: TrainingSurface
  side?: SetLog['side']
  assist?: AssistType
  assistNote?: string
  rpe?: number
}

function validSet(row: PracticeSet): boolean {
  const ex = EXERCISE_BY_ID[row.exerciseId]
  const n = Number(row.value)
  if (!ex || !row.value.trim() || !Number.isFinite(n) || (ex.perSide && !row.side)) return false
  return ex.type === 'hold' ? n >= 0 && n <= 3600 && Math.abs(n * 10 - Math.round(n * 10)) < 1e-7
    : Number.isInteger(n) && n >= 1 && n <= 1000
}

function describeRow(row: PracticeSet): string {
  const exercise = EXERCISE_BY_ID[row.exerciseId]
  return [exercise.name, row.side, row.value && (exercise.type === 'hold' ? fmtHold(Number(row.value)) : row.value + ' reps'),
    row.assist && row.assist !== 'none' && ASSIST_LABEL[row.assist]].filter(Boolean).join(' · ')
}

const field = 'mt-1 block min-h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-body font-normal text-ink'
const label = 'block text-footnote font-semibold text-ink2'
const localMinute = (at: number) => dayKey(at) + 'T' + new Date(at).toTimeString().slice(0, 5)

/** One outside practice can mix holds, sides and support. Only the athlete's entered sets are saved. */
export function OutsideSkillLog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { state, dispatch } = useStore()
  const firstRow = (): PracticeSet => ({
    exerciseId: STEP_BY_ID[stepOfSkill(state, activeSkills(state)[0])].keyExerciseId,
    surface: defaultSurface(state.profile.equipment, state.profile.preferredSurface),
    value: '',
  })
  const [rows, setRows] = useState<PracticeSet[]>(() => [firstRow()])
  const [selected, select] = useState(0)
  const [when, setWhen] = useState('')
  const [place, setPlace] = useState('')
  const [sessionId, setSessionId] = useState(() => crypto.randomUUID())
  const row = rows[selected]
  const ex = EXERCISE_BY_ID[row.exerciseId]
  const surfaceAware = isSurfaceAware(ex)
  const assistAware = assistAppliesTo(ex)
  const assisted = Boolean(row.assist && row.assist !== 'none')
  const record = state.prs[ex.id]
  const previous = assisted ? undefined : ex.perSide
    ? row.side && sideRecord(state.sessions, ex.id, row.side, surfaceAware ? row.surface : undefined)
    : recordForSurface(record, surfaceAware ? row.surface : undefined)?.value
  const update = (changes: Partial<PracticeSet>) => setRows((current) =>
    current.map((item, i) => i === selected ? { ...item, ...changes } : item))
  const reportedAt = when ? parseLocalDateTime(when) : undefined
  const timeOK = !when || (reportedAt !== undefined && reportedAt >= 0 && reportedAt <= Date.now())
  const complete = rows.every(validSet)
  const lastAssisted = assisted && timeOK ? lastAssistedPractice(state.sessions, {
    exerciseId: ex.id, surface: surfaceAware ? row.surface : undefined, side: row.side,
    assist: row.assist, assistNote: row.assistNote, placeId: place || undefined,
  }, reportedAt ?? Date.now()) : undefined

  function addSet() {
    if (!validSet(row)) return
    setRows([...rows, { ...row, value: '', rpe: undefined,
      side: ex.perSide ? row.side === 'left' ? 'right' : 'left' : undefined }])
    select(rows.length)
  }
  function removeSet() {
    setRows(rows.filter((_, i) => i !== selected))
    select(Math.max(0, selected - 1))
  }
  function save() {
    if (!complete || !timeOK) return
    const now = Date.now()
    const at = reportedAt ?? now
    if (at > now) return
    // Edits address sets by timestamp. Keep their order inside the reported minute without inventing a workout duration.
    const firstAt = Math.min(at, now - rows.length + 1)
    if (when && dayKey(firstAt) !== dayKey(at)) {
      pushToast('The clock just crossed midnight. Save again in a moment.', 'info')
      return
    }
    const sets: SetLog[] = rows.map((item, index) => {
      const exercise = EXERCISE_BY_ID[item.exerciseId]
      const note = item.assistNote?.trim()
      return {
        exerciseId: item.exerciseId, kind: exercise.type, value: Number(item.value), target: Number(item.value),
        section: exercise.category === 'mobility' ? 'cooldown' : exercise.category === 'core' ? 'core' : 'main',
        at: firstAt + index,
        ...(isSurfaceAware(exercise) ? { surface: item.surface } : {}),
        ...(exercise.perSide ? { side: item.side } : {}),
        ...(assistAppliesTo(exercise) && item.assist ? { assist: item.assist,
          ...(item.assist !== 'none' && note ? { assistNote: note } : {}) } : {}),
        ...(exercise.type === 'hold' ? { timing: { method: 'edited' } } : {}),
        ...(item.rpe !== undefined ? { rpe: item.rpe } : {}),
      }
    })
    const skills = sessionSkillSteps(state)
    const session: Session = { id: sessionId, startedAt: firstAt, endedAt: sets[sets.length - 1].at, savedAt: now,
      workoutName: 'Quick Log', workoutKind: 'auto', stepId: state.stepId, sets,
      ...(Object.keys(skills).length ? { skills } : {}), ...(place ? { placeId: place } : {}) }
    const { events } = applySession(state, session)
    dispatch({ type: 'SAVE_SESSION', session, expectedEpoch: state.epoch })
    const record = events.prs.find((pr) => pr.previous !== undefined)
    if (record && rows.length === 1) {
      sfx.pr()
      confetti(1)
      const value = ex.type === 'hold' ? fmtHold(record.value) : record.value + ' reps'
      pushToast('New record · ' + ex.name + ' ' + value + (record.surface ? ' on ' + surfaceLabel(record.surface).toLowerCase() : ''), 'pr')
    } else pushToast(rows.length === 1 ? 'Set logged.' : rows.length + ' sets saved in one practice.', 'success')
    setRows([firstRow()])
    select(0)
    setWhen('')
    setPlace('')
    setSessionId(crypto.randomUUID())
    onClose()
  }
  return <Modal open={open} onClose={onClose} label="Log outside practice">
    <div className="space-y-4 p-5 sm:p-6">
      <div><h2 className="pr-9 font-display text-[22px] font-bold">Log outside practice</h2>
        <p className="mt-1 text-footnote text-ink2">Enter the sets you did. The coach includes them in your training load.</p></div>
      {rows.length > 1 && <ol aria-label="Sets in this practice" className="space-y-1">
        {rows.map((item, i) => <li key={i}><button type="button" aria-pressed={selected === i}
          className={'min-h-11 w-full rounded-control border px-3 py-2 text-left text-footnote ' +
            (selected === i ? 'border-accent text-ink' : 'border-line text-ink2')} onClick={() => select(i)}>
          <strong>Set {i + 1}</strong> · {describeRow(item)}
        </button></li>)}
      </ol>}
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
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" disabled={!validSet(row)} onClick={addSet}>Add another set</Button>
        {rows.length > 1 && <Button variant="ghost" onClick={removeSet}>Remove set {selected + 1}</Button>}
      </div>
      <details className="rounded-control border border-line px-3">
        <summary className="cursor-pointer py-3 text-footnote font-semibold text-ink2">Practice time and place</summary>
        <div className="space-y-3 pb-3">
          <label className={label}>When you trained
            <input type="datetime-local" max={localMinute(Date.now())} className={field} value={when} onChange={(event) => setWhen(event.target.value)} />
          </label>
          <p className="text-caption text-ink3">{timeOK ? 'Leave blank to use the time you save.' : 'Choose a valid local time in the past.'}</p>
          {!!state.gym?.locations.length && <label className={label}>Place
            <select className={field} value={place} onChange={(event) => setPlace(event.target.value)}>
              <option value="">Unrecorded</option>{state.gym.locations.map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}
            </select>
          </label>}
        </div>
      </details>
      <p className="text-caption leading-relaxed text-ink3">Hand-entered holds appear in History. A filmed, confirmed hold can earn verified progress on your skill path.</p>
      <Button full size="lg" disabled={!complete || !timeOK} onClick={save}>{rows.length === 1 ? 'Save set' : 'Save ' + rows.length + ' sets'}</Button>
    </div>
  </Modal>
}

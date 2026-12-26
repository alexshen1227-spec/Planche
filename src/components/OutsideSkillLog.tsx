import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AppState, AssistType, Session, SetLog } from '../types'
import { CATEGORY_LABEL, EXERCISES, EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { defaultSurface, surfaceLabel, TRAINING_SURFACES } from '../data/equipment'
import { activeSkills, assistAppliesTo, isSurfaceAware, sessionSkillSteps, stepOfSkill } from '../lib/skills'
import { applySession } from '../lib/engine'
import { lastAssistedPractice, recordForSurface, sideRecord } from '../lib/records'
import { newId, useStore } from '../lib/store'
import { dayKey, fmtDate, fmtHold, fmtTime, parseLocalDateTime } from '../lib/time'
import { readOutsideDraft, type OutsideDraft, type PracticeSet } from '../lib/outsidePracticeDraft'
import { OUTSIDE_DRAFT_KEY, OUTSIDE_WRITER_KEY } from '../lib/storageKeys'
import { confetti } from '../lib/confetti'
import { sfx } from '../lib/audio'
import { pushToast } from '../lib/toast'
import { ASSIST_LABEL } from './SetupRow'
import { Button, ToggleChip } from './ds'
import { Modal } from './ui'
import { Icon } from './Icon'
import { WorkoutWriter } from './WorkoutWriter'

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

function newDraft(state: AppState): OutsideDraft {
  return { id: newId(), epoch: state.epoch, openedAt: Date.now(), when: '', place: '', selected: 0, rows: [{
    exerciseId: STEP_BY_ID[stepOfSkill(state, activeSkills(state)[0])].keyExerciseId,
    surface: defaultSurface(state.profile.equipment, state.profile.preferredSurface), value: '',
  }] }
}

export function OutsideSkillLog() {
  const { state, getState } = useStore()
  const [hasDraft, setHasDraft] = useState(() => Boolean(readOutsideDraft(state)))
  const [opened, setOpened] = useState<{ resumeId?: string } | null>(null)
  useEffect(() => {
    const refresh = () => setHasDraft(Boolean(readOutsideDraft(getState())))
    const changed = (e: StorageEvent) => { if (!e.key || e.key === OUTSIDE_DRAFT_KEY) refresh() }
    refresh()
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [getState, state.epoch, state.sessions, state.deletedSessionIds])
  const close = () => { setOpened(null); setHasDraft(Boolean(readOutsideDraft(getState()))) }
  return <>
    <button onClick={() => setOpened({ resumeId: readOutsideDraft(getState())?.id })}
      className="inline-flex items-center gap-1.5 rounded-control border border-line bg-surface px-4 py-2.5 text-body font-medium text-ink2 transition hover:border-line-strong hover:text-ink">
      <Icon name={hasDraft ? 'play' : 'plus'} size={15} /> {hasDraft ? 'Resume outside practice' : 'Log outside practice'}
    </button>
    {opened && <WorkoutWriter ownerKey={OUTSIDE_WRITER_KEY} restoring onClose={close} load={() => {
      const current = getState()
      const draft = readOutsideDraft(current)
      if (opened.resumeId && draft?.id !== opened.resumeId) return null
      return { draft: draft ?? newDraft(current), resumed: Boolean(draft) }
    }}>
      {({ draft, resumed }, canEdit) => <PracticeEditor source={draft} resumed={resumed} canEdit={canEdit} onClose={close} />}
    </WorkoutWriter>}
  </>
}

/** One visit can mix holds, sides and support. Only a submitted visit affects records and coaching. */
function PracticeEditor({ source, resumed, canEdit, onClose }: { source: OutsideDraft; resumed: boolean; canEdit: () => boolean; onClose: () => void }) {
  const { state, dispatch } = useStore()
  const [rows, setRows] = useState(source.rows)
  const [selected, select] = useState(source.selected)
  const [when, setWhen] = useState(source.when)
  const [place, setPlace] = useState(source.place)
  const [storageError, setStorageError] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const finished = useRef(false)
  useLayoutEffect(() => {
    if (finished.current || !canEdit() || (rows === source.rows && selected === source.selected && when === source.when && place === source.place)) return
    try {
      localStorage.setItem(OUTSIDE_DRAFT_KEY, JSON.stringify({ ...source, rows, selected, when, place }))
      setStorageError(false)
    } catch { setStorageError(true) }
  }, [canEdit, rows, selected, when, place, source])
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
  }, reportedAt ?? source.openedAt) : undefined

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
    if (finished.current || !canEdit() || !complete || !timeOK) return
    const now = Date.now()
    const at = reportedAt ?? Math.min(source.openedAt, now)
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
    const session: Session = { id: source.id, startedAt: firstAt, endedAt: sets[sets.length - 1].at, savedAt: now,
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
    finished.current = true
    try { localStorage.removeItem(OUTSIDE_DRAFT_KEY) } catch { /* A draft whose ID is in History is already complete. */ }
    onClose()
  }
  function discard() {
    if (!canEdit() || finished.current) return
    try { localStorage.removeItem(OUTSIDE_DRAFT_KEY) } catch { setStorageError(true); return }
    finished.current = true
    onClose()
  }
  return <Modal open onClose={onClose} label="Log outside practice">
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
          <p className="text-caption text-ink3">{timeOK ? 'Leave blank for ' + fmtDate(source.openedAt) + ' at ' + fmtTime(source.openedAt) + ', when you opened this log.' : 'Choose a valid local time in the past.'}</p>
          {!!state.gym?.locations.length && <label className={label}>Place
            <select className={field} value={place} onChange={(event) => setPlace(event.target.value)}>
              <option value="">Unrecorded</option>{state.gym.locations.map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}
            </select>
          </label>}
        </div>
      </details>
      <p className="text-caption leading-relaxed text-ink3">Hand-entered holds appear in History. A filmed, confirmed hold can earn verified progress on your skill path.</p>
      <Button full size="lg" disabled={!complete || !timeOK} onClick={save}>{rows.length === 1 ? 'Save set' : 'Save ' + rows.length + ' sets'}</Button>
      {storageError && <p role="status" className="text-footnote text-danger-text">Device storage is unavailable for this draft. Keep this tab open to keep editing.</p>}
      {(resumed || rows !== source.rows || when || place) &&
        (confirmDiscard ? <div className="flex flex-wrap items-center gap-2">
          <span className="text-footnote text-ink2">Discard the unlogged practice?</span>
          <Button variant="secondary" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
          <Button variant="ghost" onClick={discard}>Discard draft</Button>
        </div> : <Button variant="ghost" onClick={() => setConfirmDiscard(true)}>Discard unfinished log</Button>)}
    </div>
  </Modal>
}

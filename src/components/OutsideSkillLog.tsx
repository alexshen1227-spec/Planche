import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AppState, Session } from '../types'
import { EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { defaultSurface, surfaceLabel } from '../data/equipment'
import { activeSkills, sessionSkillSteps, stepOfSkill } from '../lib/skills'
import { applySession } from '../lib/engine'
import { newId, useStore } from '../lib/store'
import { dayKey, fmtDate, fmtHold, fmtTime, parseLocalDateTime } from '../lib/time'
import { practiceSetLog, readOutsideDraft, validSet, type OutsideDraft, type PracticeSet } from '../lib/outsidePracticeDraft'
import { OUTSIDE_DRAFT_KEY, OUTSIDE_WRITER_KEY } from '../lib/storageKeys'
import { confetti } from '../lib/confetti'
import { sfx } from '../lib/audio'
import { pushToast } from '../lib/toast'
import { describeRow, field, label, PracticeSetFields } from './PracticeSetFields'
import { Button } from './ds'
import { Modal } from './ui'
import { Icon } from './Icon'
import { WorkoutWriter } from './WorkoutWriter'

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
  const update = (changes: Partial<PracticeSet>) => setRows((current) =>
    current.map((item, i) => i === selected ? { ...item, ...changes } : item))
  const reportedAt = when ? parseLocalDateTime(when) : undefined
  const timeOK = !when || (reportedAt !== undefined && reportedAt >= 0 && reportedAt <= Date.now())
  const complete = rows.every(validSet)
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
    const sets = rows.map((item, index) => practiceSetLog(item, firstAt + index))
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
      <PracticeSetFields row={row} update={update} at={timeOK ? reportedAt ?? source.openedAt : undefined} place={place} />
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

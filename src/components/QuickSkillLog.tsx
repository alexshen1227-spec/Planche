import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { EXERCISES, EXERCISE_BY_ID } from '../data/exercises'
import { newId, useStore } from '../lib/store'
import { fmtClock, fmtDate } from '../lib/time'
import { exerciseWords, matchesExercise } from '../lib/exerciseSearch'
import { QUICK_SKILL_DRAFT_KEY, QUICK_SKILL_WRITER_KEY } from '../lib/storageKeys'
import { validSet, type PracticeSet } from '../lib/outsidePracticeDraft'
import { DEFAULT_QUICK_NAME, logQuickSet, newQuickSkillDraft, nextPracticeSet, quickSkillSession,
  readQuickSkillDraft, repeatQuickSession, updateQuickSet, type QuickSkillDraft } from '../lib/quickSkillLog'
import { pushToast } from '../lib/toast'
import { Button } from './ds'
import { Icon } from './Icon'
import { Modal } from './ui'
import { WorkoutWriter } from './WorkoutWriter'
import { describeRow, field, label, PracticeSetFields } from './PracticeSetFields'

export function QuickSkillLog({ resumeId, onClose, gymOnly = false }: {
  resumeId?: string; onClose?: () => void; gymOnly?: boolean
}) {
  const { state, getState } = useStore()
  const [draft, setDraft] = useState(() => readQuickSkillDraft(state))
  const [opened, setOpened] = useState<{ id?: string } | null>(() => resumeId ? { id: resumeId } : null)
  useEffect(() => {
    const refresh = () => setDraft(readQuickSkillDraft(getState()))
    const changed = (e: StorageEvent) => { if (!e.key || e.key === QUICK_SKILL_DRAFT_KEY) refresh() }
    refresh()
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [getState, state.epoch, state.sessions, state.deletedSessionIds])
  const close = () => { setOpened(null); setDraft(readQuickSkillDraft(getState())); onClose?.() }
  return <>
    {!resumeId && <Button variant="secondary" onClick={() => setOpened({ id: readQuickSkillDraft(getState())?.id })}>
      <Icon name={draft ? 'play' : 'plus'} size={16} />
      {draft ? 'Resume calisthenics log' : gymOnly ? 'Log a calisthenics session' : 'Quick log'}
    </Button>}
    {opened && <WorkoutWriter ownerKey={QUICK_SKILL_WRITER_KEY} restoring onClose={close} load={() => {
      const current = getState()
      const saved = readQuickSkillDraft(current)
      if (opened.id && saved?.id !== opened.id) return null
      const now = Date.now()
      if (!saved) return { draft: newQuickSkillDraft(current, newId(), now), resumed: false }
      // A closed tab cannot measure a hold. Keep earlier sets and ask for this result.
      return { draft: { ...saved, timerAt: undefined, updatedAt: now,
        pausedMs: saved.pausedMs + Math.max(0, now - saved.updatedAt) }, resumed: true, interrupted: saved.timerAt !== undefined }
    }}>
      {(data, canEdit) => <QuickEditor {...data} canEdit={canEdit} onClose={close} />}
    </WorkoutWriter>}
  </>
}

function Elapsed({ since, hold = false }: { since: number; hold?: boolean }) {
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    tick(Date.now())
    const timer = window.setInterval(() => tick(Date.now()), hold ? 100 : 1000)
    return () => window.clearInterval(timer)
  }, [since, hold])
  const seconds = Math.max(0, now - since) / 1000
  return <span className="tnum">{hold ? seconds.toFixed(1) + 's' : fmtClock(Math.floor(seconds))}</span>
}

function QueueExercise({ onAdd, onCancel }: {
  onAdd: (exerciseId: string, sets: number) => void; onCancel: () => void
}) {
  const [query, setQuery] = useState('')
  const [count, setCount] = useState(1)
  const terms = exerciseWords(query)
  const choices = EXERCISES.filter((e) => matchesExercise(exerciseWords(e.name + ' ' + e.id), terms))
  return <div className="space-y-3">
    <div className="flex items-center justify-between gap-2">
      <h3 className="font-display text-title2 font-bold">Add exercise</h3>
      <Button variant="ghost" onClick={onCancel}>Cancel</Button>
    </div>
    <div className="flex items-end gap-2">
      <label className={label + ' min-w-0 flex-1'}>Find an exercise
        <input autoFocus type="search" className={field} placeholder="Try planche or pull-up" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      <label className={label}>Sets
        <select className={field} value={count} onChange={(e) => setCount(Number(e.target.value))}>
          {Array.from({ length: 10 }, (_, i) => <option key={i}>{i + 1}</option>)}
        </select>
      </label>
    </div>
    <div className="max-h-60 overflow-y-auto rounded-control border border-line">
      {choices.map((e) => <button key={e.id} className="flex min-h-12 w-full items-center justify-between gap-3 border-b border-line px-3 py-2 text-left text-body last:border-0 hover:bg-raised"
        aria-label={e.name + (e.type === 'hold' ? ' Hold' : ' Reps')} onClick={() => onAdd(e.id, count)}>
        <span>{e.name}</span><span className="shrink-0 text-caption text-ink3">{e.type === 'hold' ? 'Hold' : 'Reps'}</span>
      </button>)}
      {!choices.length && <p className="p-3 text-footnote text-ink2">No match. Try a shorter name.</p>}
    </div>
  </div>
}

function QuickEditor({ draft: source, resumed, interrupted, canEdit, onClose }: {
  draft: QuickSkillDraft; resumed: boolean; interrupted?: boolean; canEdit: () => boolean; onClose: () => void
}) {
  const { state, dispatch, getState } = useStore()
  const [draft, setDraft] = useState(source)
  const [adding, setAdding] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [interruption, setInterruption] = useState(interrupted)
  const finished = useRef(false)
  const hiddenAt = useRef<number | undefined>(undefined)
  const editor = useRef<HTMLDivElement>(null)
  const { rows, selected, name, place, timerAt } = draft
  const row = rows[selected]
  const done = rows.findIndex((item) => item.at === undefined)
  const editing = selected < done
  const timing = timerAt !== undefined
  const blank = !resumed && draft === source
  const prior = state.sessions.filter((s) => s.quickName && s.sets.length).slice().reverse()
  const canRepeat = !done && rows.length === 1 && !row.value && !row.queued && !timing && prior.length > 0
  const incomplete = rows.findIndex((item) => item.at === undefined ? !!item.value : !validSet(item))
  const canFinish = !timing && done > 0 && incomplete < 0
  const showEditor = () => editor.current?.scrollIntoView?.({ block: 'nearest' })
  function change(patch: Partial<QuickSkillDraft>) {
    if (finished.current || !canEdit()) return
    setConfirmDiscard(false)
    setDraft({ ...draft, ...patch, updatedAt: Date.now() })
  }
  function update(changes: Partial<PracticeSet>) {
    setInterruption(false)
    change({ rows: updateQuickSet(draft, changes) })
  }
  useLayoutEffect(() => {
    if (blank || finished.current || !canEdit()) return
    try {
      localStorage.setItem(QUICK_SKILL_DRAFT_KEY, JSON.stringify(draft))
      setStorageError(false)
    } catch { setStorageError(true) }
  }, [draft, blank, canEdit])
  useEffect(() => {
    const visibility = () => {
      if (finished.current || !canEdit()) return
      const now = Date.now()
      if (document.visibilityState === 'hidden') {
        if (hiddenAt.current !== undefined) return
        hiddenAt.current = now
        if (timing) setInterruption(true)
        setDraft((d) => ({ ...d, timerAt: undefined, updatedAt: now }))
      } else if (hiddenAt.current !== undefined) {
        const gap = Math.max(0, now - hiddenAt.current)
        hiddenAt.current = undefined
        setDraft((d) => ({ ...d, pausedMs: d.pausedMs + gap, updatedAt: now }))
      }
    }
    document.addEventListener('visibilitychange', visibility)
    return () => document.removeEventListener('visibilitychange', visibility)
  }, [canEdit, timing])
  function add(exerciseId: string, sets: number) {
    const extra = Array.from({ length: sets }, (_, i) => ({ exerciseId, surface: row.surface, value: '', queued: true, followSetup: i > 0 }))
    const replace = rows.length === done + 1 && !rows[done].value && !rows[done].queued
    const kept = replace ? rows.slice(0, done) : rows
    change({ rows: [...kept, ...extra], selected: replace ? done : selected })
    setAdding(false)
  }
  function remove() {
    const remaining = rows.filter((_, i) => i !== selected)
    change({ rows: remaining, selected: remaining.findIndex((item) => item.at === undefined) })
  }
  function stop() {
    if (timerAt === undefined) return
    const seconds = (Date.now() - timerAt) / 1000
    const valid = seconds >= 0 && seconds <= 3600
    setInterruption(!valid)
    change({ timerAt: undefined, rows: rows.map((item, i) => i === selected && valid ? { ...item, value: seconds.toFixed(1), timed: true } : item) })
  }
  function close() {
    finished.current = true
    try { localStorage.removeItem(QUICK_SKILL_DRAFT_KEY) } catch { /* A saved session id also closes its draft. */ }
    onClose()
  }
  function finish() {
    if (finished.current || !canFinish || !canEdit()) return
    const session = quickSkillSession(getState(), draft, Date.now())
    if (!session) return
    dispatch({ type: 'SAVE_SESSION', session, expectedEpoch: source.epoch })
    pushToast(done === 1 ? 'Session saved with 1 set.' : 'Session saved with ' + done + ' sets.', 'success')
    close()
  }
  const locations = state.gym?.locations ?? []
  return <Modal open onClose={onClose} label="Calisthenics quick log">
    <div className="space-y-4 p-5 sm:p-6">
      <div className="pr-10">
        <p className="text-caption font-semibold uppercase tracking-wider text-accent-text">Calisthenics</p>
        <h2 className="font-display text-[22px] font-bold">Quick log</h2>
        <p className="mt-1 text-footnote text-ink2">Log as you go or line up your sets first. Only logged sets count.</p>
      </div>
      {canRepeat && <label className={label}>Reuse a session
        <select className={field} value="" onChange={(e) => {
          const previous = prior.find((s) => s.id === e.target.value)
          if (previous) change(repeatQuickSession(draft, previous))
        }}>
          <option value="">Start fresh</option>
          {prior.map((s) => <option key={s.id} value={s.id}>{s.quickName} · {s.sets.length} sets · {fmtDate(s.startedAt)}</option>)}
        </select>
      </label>}
      <label className={label}>Session name (optional)
        <input className={field} value={name} maxLength={60} placeholder={DEFAULT_QUICK_NAME} onChange={(e) => change({ name: e.target.value })} />
      </label>
      {!!locations.length && <label className={label}>Place
        <select className={field} value={place} onChange={(e) => change({ place: e.target.value })}>
          <option value="">Unrecorded</option>{locations.map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}
        </select>
      </label>}
      {storageError && <p role="alert" className="text-footnote text-danger-text">Device storage is unavailable. Keep this tab open to keep editing.</p>}
      <div ref={editor} className="space-y-3 rounded-card border border-line bg-surface p-3">
        {adding ? <QueueExercise onAdd={add} onCancel={() => setAdding(false)} /> : <>
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <h3 className="font-display text-title3 font-bold">{editing ? 'Edit set ' + (selected + 1) : 'Set ' + (done + 1)}</h3>
            {!editing && done > 0 && !timing && <span className="text-footnote text-ink2">Since last set · <Elapsed since={rows[done - 1].at!} /></span>}
          </div>
          <fieldset disabled={timing} className="min-w-0 space-y-3">
            <PracticeSetFields row={row} update={update} place={place} at={row.at ?? Date.now()} />
          </fieldset>
          {interruption && <p role="status" className="text-footnote text-ink2">The timer was interrupted. Enter the hold yourself or time it again.</p>}
          {!editing && EXERCISE_BY_ID[row.exerciseId].type === 'hold' && (timing ?
            <Button full size="lg" onClick={stop}><Icon name="stop" size={16} />Stop hold <Elapsed since={timerAt} hold /></Button> :
            <Button full variant="secondary" onClick={() => {
              setInterruption(false)
              change({ timerAt: Date.now(), rows: updateQuickSet(draft, { value: '' }) })
            }}>
              <Icon name="clock" size={16} />Time hold
            </Button>)}
          {!timing && <>
            <Button full disabled={!validSet(row)} onClick={() => {
              if (editing) change({ selected: done })
              else change(logQuickSet(draft, Date.now()))
            }}>{editing ? 'Done editing' : 'Log set'}</Button>
            <div className="flex flex-wrap items-center justify-between gap-1">
              {!editing && <Button variant="secondary" onClick={() => setAdding(true)}><Icon name="plus" size={14} />Add exercise</Button>}
              {editing || rows.length > done + 1 ?
                <Button variant="ghost" onClick={remove}>{editing ? 'Remove set' : 'Skip set'}</Button> :
                <Button variant="ghost" onClick={() => change({ rows: [...rows, { ...nextPracticeSet(row), queued: true, followSetup: true }] })}>+ Same set</Button>}
            </div>
          </>}
        </>}
      </div>
      {rows.length > 1 && <div>
        <p role="status" className={label}>{done} logged{rows.length > done + 1 ? ' · ' + (rows.length - done) + ' remaining' : ''}</p>
        <ol aria-label="Session sets" className="mt-2 max-h-52 space-y-1 overflow-auto">
          {rows.map((item, i) => <li key={i}><button type="button" aria-pressed={selected === i} disabled={timing || adding}
            aria-label={(i < done ? 'Set ' + (i + 1) : 'Up next ' + (i - done + 1)) + ' · ' + describeRow(item)}
            className={'flex min-h-11 w-full items-center gap-2 rounded-control border px-3 py-2 text-left text-footnote ' +
              (selected === i ? 'border-accent text-ink' : 'border-line text-ink2')} onClick={() => { change({ selected: i }); showEditor() }}>
            <span className={i < done ? 'text-accent-text' : 'text-ink3'}><Icon name={i < done ? 'check' : 'clock'} size={14} /></span>
            <span><strong>{i < done ? 'Set ' + (i + 1) : 'Up next'}</strong> · {describeRow(item)}</span>
          </button></li>)}
        </ol>
      </div>}
      {done > 0 && !timing && !adding && <>
        {incomplete >= 0 && <button className="min-h-11 text-left text-footnote font-medium text-accent-text"
          onClick={() => { change({ selected: incomplete }); showEditor() }}>Finish entering set {incomplete + 1} before saving.</button>}
        <Button full size="lg" disabled={!canFinish} onClick={finish}>Finish session · {done} {done === 1 ? 'set' : 'sets'}</Button>
      </>}
      <p className="text-caption leading-relaxed text-ink3">Your sets count toward training load. Use a guided session for a skill check.</p>
      {!blank && !timing && (confirmDiscard ? <div className="flex flex-wrap items-center gap-2">
        <span className="text-footnote text-ink2">Discard this whole session?</span>
        <Button variant="secondary" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
        <Button variant="danger" onClick={() => { if (canEdit()) close() }}>Discard session</Button>
      </div> : <Button variant="ghost" onClick={() => setConfirmDiscard(true)}>Discard unfinished log</Button>)}
    </div>
  </Modal>
}

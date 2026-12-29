import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AppState, EquipmentId, SkillExercisePlan, SkillRoutine, WorkoutRequest } from '../types'
import { EXERCISES, EXERCISE_BY_ID } from '../data/exercises'
import { equipmentLabel } from '../data/equipment'
import { STEP_BY_ID, stepForKeyExercise } from '../data/progressions'
import { ownsKit, skillOfExercise } from '../data/skills'
import { needsYouthWarmup } from '../data/youthWarmup'
import { describeBlock, finalizeWorkout, hasEquipmentFor, isPainSafe } from '../data/workouts'
import { useStore, newId } from '../lib/store'
import { exerciseWords, matchesExercise } from '../lib/exerciseSearch'
import { activeSkills, stepOfSkill } from '../lib/skills'
import { isFilmable } from '../lib/poseForm'
import { canRecordForm } from '../lib/recorder'
import { isReviewOnly } from '../lib/progression'
import { rungInPlay } from '../lib/repLadder'
import { atPlanPlace, skillWorkoutKit } from '../lib/plan/trainingPlace'
import { conservative, loadDraft as loadGymDraft } from '../lib/gym/draft'
import { loadDraft as loadSkillDraft } from '../lib/draft'
import { defaultGym, newLocation } from '../lib/gym/state'
import type { GymLocation } from '../lib/gym/types'
import { canDoHere } from '../lib/gym/availability'
import { liftMinutes, loadIssue, minLiftTarget, newLift, personalPreset } from '../lib/gym/personalPlan'
import { plyoGate } from '../lib/gym/progression'
import { GYM_EXERCISE_BY_ID } from '../data/gym/exercises'
import type { GymPreset } from '../lib/plan/screens'
import { ROUTINE_EDITOR_KEY, ROUTINE_EDITOR_WRITER, SKILL_BUILDER_KEY, SKILL_BUILDER_WRITER } from '../lib/storageKeys'
import { DEFAULT_ROUTINE_NAME, MAX_ROUTINE_ITEMS, pullReplayFrame, readSkillRoutine, validRoutineId } from '../lib/skillRoutine'
import { pushToast } from '../lib/toast'
import { LiftCard, LiftList, LiftPicker, NumberField, field, label, iconButton } from './RoutineLifts'
import { LocationEditor } from './gym/LocationEditor'
import { Button, Sheet, ToggleChip } from './ds'
import { Icon } from './Icon'
import { Modal } from './ui'
import { WorkoutWriter } from './WorkoutWriter'

interface Props {
  startWorkout: (request: WorkoutRequest) => void
  placeId?: string
  library?: {
    initial?: RoutineDraft
    preview?: boolean
    onEdit?: () => void
    startGym: (preset: GymPreset) => void
  }
  onClose: () => void
}

export interface RoutineDraft {
  routine: SkillRoutine
  id?: string
}

const empty = (state: AppState): RoutineDraft => ({ routine: { name: '', items: [], warmup: state.settings.warmup } })

export function restoreRoutineDraft(state: AppState, key = ROUTINE_EDITOR_KEY): RoutineDraft {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? 'null')
    const routine = raw && raw.epoch === state.epoch && readSkillRoutine(raw.routine, true)
    if (routine && (key === ROUTINE_EDITOR_KEY || !routine.lifts)) return { routine, id: raw.id && validRoutineId(raw.id) && state.skillRoutines?.[raw.id] ? raw.id : undefined }
  } catch { /* A broken draft never touches a saved routine. */ }
  return empty(state)
}

const toggle = 'flex min-h-11 cursor-pointer items-center gap-2 text-body text-ink2'
const checkbox = 'h-5 w-5 shrink-0 accent-[var(--t-accent)]'

function missing(id: string, kit: EquipmentId[]) {
  return (EXERCISE_BY_ID[id].requires ?? []).filter((k) => !ownsKit(kit, k)).map(equipmentLabel).join(', ')
}

function coverage(state: AppState, exerciseId: string) {
  const ex = EXERCISE_BY_ID[exerciseId]
  if (ex.type === 'hold' && isFilmable(exerciseId)) return isReviewOnly(exerciseId) ? 'Replay review' : 'Form judge'
  if (ex.type === 'reps' && rungInPlay(state, exerciseId, { section: 'main' })) return 'Rep review'
  if (ex.type === 'reps' && pullReplayFrame(exerciseId)) return 'Replay review'
  return ex.type === 'hold' ? 'Timer' : 'Rep log'
}

function ExercisePicker({ kit, onChoose, onCancel }: {
  kit: EquipmentId[]; onChoose: (id: string) => void; onCancel: () => void
}) {
  const { state } = useStore()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('All')
  const choices = useMemo(() => {
    const leadIds = activeSkills(state).map((s) => STEP_BY_ID[stepOfSkill(state, s)].keyExerciseId)
    const terms = exerciseWords(query)
    return EXERCISES.filter((e) => matchesExercise(exerciseWords(e.name + ' ' + e.id), terms))
      .map((e) => ({ e, info: coverage(state, e.id), needs: missing(e.id, kit), current: leadIds.includes(e.id) }))
      .filter(({ e, info }) => filter === 'All' || (filter === 'Holds' && e.type === 'hold') ||
        (filter === 'Reps' && e.type === 'reps') || filter === info)
      .sort((a, b) => Number(!!a.needs) - Number(!!b.needs) || Number(b.current) - Number(a.current))
  }, [state, query, filter, kit])
  return <>
    <div className="pr-10"><h2 className="font-display text-[22px] font-bold">Choose an exercise</h2></div>
    <input autoFocus aria-label="Search exercises" type="search" className={field} value={query}
      placeholder="Try planche, lever or push-up" onChange={(e) => setQuery(e.target.value)} />
    <div className="flex flex-wrap gap-1.5">{['All', 'Holds', 'Reps', 'Form judge'].map((name) =>
      <ToggleChip key={name} active={filter === name} onClick={() => setFilter(name)}>{name}</ToggleChip>)}</div>
    <div className="max-h-[48vh] overflow-y-auto rounded-control border border-line">
      {choices.map(({ e, info, current, needs }) =>
        <button key={e.id} aria-label={e.name} disabled={!!needs} onClick={() => onChoose(e.id)}
          className="flex min-h-14 w-full items-center justify-between gap-2 border-b border-line px-3 py-2 text-left last:border-0 hover:bg-raised disabled:opacity-60">
          <span className="min-w-0">
            <span className="block text-body font-semibold">{e.name}</span>
            <span className="text-caption text-ink2">{needs ? 'Needs ' + needs : [current && 'Your step', e.type === 'hold' ? 'Seconds' : 'Reps', e.perSide && 'Per side'].filter(Boolean).join(' · ')}</span>
          </span>
          <span className={'shrink-0 text-caption font-semibold ' + (info === 'Form judge' ? 'text-accent-text' : 'text-ink2')}>{info}</span>
        </button>)}
      {!choices.length && <p className="p-4 text-body text-ink2">No matches. Try another name or filter.</p>}
    </div>
    <Button full variant="secondary" onClick={onCancel}>Back to session</Button>
  </>
}

function Builder({ initial, canEdit, startWorkout, placeId, onClose, library }: Props & { initial: RoutineDraft; canEdit: () => boolean }) {
  const { state, dispatch } = useStore()
  const [draft, setDraft] = useState(initial)
  const [venue, setVenue] = useState(() => atPlanPlace(state, { source: 'template' }, initial.routine.placeId ?? placeId).placeId ?? '')
  const [placeEditor, setPlaceEditor] = useState<GymLocation | null>(null)
  const [liftPicker, setLiftPicker] = useState<number | null>(null)
  const youth = conservative(state.profile)
  const draftKey = library ? ROUTINE_EDITOR_KEY : SKILL_BUILDER_KEY
  const [picker, setPicker] = useState<number | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [storageError, setStorageError] = useState(false)
  const supportsVideo = canRecordForm()
  const [filmChoice, setFilm] = useState(state.settings.recordForm)
  const film = supportsVideo && filmChoice
  const [autoAnalyze, setAutoAnalyze] = useState(state.settings.autoAnalyze)
  const [preview, setPreview] = useState(Boolean(library?.preview))
  const added = useRef<number | null>(null)
  const { id, routine } = draft
  const { items } = routine
  const lifts = routine.lifts ?? []
  const count = items.length + lifts.length
  const saved = Object.fromEntries(Object.entries(state.skillRoutines ?? {}).filter(([, r]) => library || !r.lifts))
  const active = id && saved[id] ? id : undefined
  const changed = active ? JSON.stringify(saved[active]) !== JSON.stringify(routine) : !!(count || routine.name)
  const fallbackGym = useMemo(() => defaultGym(state.profile.equipment, state.settings.units === 'imperial' ? 'lb' : 'kg'), [state.profile.equipment, state.settings.units])
  const locations = state.gym?.locations ?? (library ? fallbackGym.locations : [])
  const placed = useMemo(() => atPlanPlace(state, { source: 'template' }, venue), [state, venue])
  const kit = useMemo(() => skillWorkoutKit(state, placed), [state, placed])
  const location = locations.find((p) => p.id === (placed.placeId ?? venue)) ?? locations[0]
  const liftsValid = lifts.every((it) => it.target >= minLiftTarget(GYM_EXERCISE_BY_ID[it.exerciseId], youth, it.kg) &&
    !loadIssue(it, location))
  const checked = liftsValid ? readSkillRoutine({ ...routine, ...(library && location ? { placeId: location.id } : {}) }) : undefined
  const available = items.every((item) => hasEquipmentFor(item.exerciseId, kit)) && lifts.every((it) => canDoHere(it.exerciseId, location))
  const now = Date.now()
  const locked = lifts.map((it) => {
    const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
    if (ex.primary.some((m) => state.gym?.prefs?.musclesOff?.includes(m)))
      return { reason: ex.name + ' trains a muscle you switched off. Swap the exercise or check your gym preferences.' }
    const gate = plyoGate(ex, state.gym?.sessions ?? [], youth, now)
    return gate.allowed ? undefined : { reason: ex.name + ' · ' + (gate.reason ?? 'Progression unavailable.') }
  }).find((issue) => issue !== undefined)
  const requiredPrep = items.some((item) => {
    const s = skillOfExercise(item.exerciseId)
    return s && needsYouthWarmup(state.profile, s)
  })
  const ready = checked && available && !locked
  const gymAfter = ready && location && library && lifts.length ? personalPreset(checked, location.id) : undefined
  const request = ready && items.length ? { ...placed, routine: checked, routineCamera: { film, autoAnalyze }, ...(gymAfter ? { gymAfter } : {}) } : undefined
  const built = useMemo(() => preview && request ? finalizeWorkout(state, request) : undefined,
    [preview, state, draft, venue, film, autoAnalyze])
  const recovery = built && isPainSafe(built)
  const minutes = (built?.minutes ?? 0) + (gymAfter && !recovery ? liftMinutes(lifts, gymAfter.warmUpMin ?? 0) : 0)
  const total = items.reduce((sum, item) => sum + item.sets * (EXERCISE_BY_ID[item.exerciseId].perSide ? 2 : 1), 0)
    + lifts.reduce((sum, item) => sum + item.sets, 0)
  const camera = items.some((item) => ['Form judge', 'Replay review', 'Rep review'].includes(coverage(state, item.exerciseId)))
  const hasJudge = items.some((item) => coverage(state, item.exerciseId) === 'Form judge')
  const cards = useRef<(HTMLDivElement | null)[]>([])
  useLayoutEffect(() => {
    if (picker !== null || liftPicker !== null || added.current === null) return
    cards.current[added.current]?.scrollIntoView?.({ block: 'nearest' })
    added.current = null
  }, [draft, picker, liftPicker])
  useLayoutEffect(() => {
    if (initial === draft || !canEdit()) return
    try {
      localStorage.setItem(draftKey, JSON.stringify({ ...draft, epoch: state.epoch }))
      setStorageError(false)
    } catch { setStorageError(true) }
  }, [draft, initial, canEdit, state.epoch, draftKey])

  function edit(patch: Partial<SkillRoutine>) {
    setConfirm(null)
    setDraft({ id: active, routine: { ...routine, ...patch } })
  }
  function update(i: number, patch: Partial<SkillExercisePlan>) {
    edit({ items: items.map((entry, j) => j === i ? { ...entry, ...patch } : entry) })
  }
  function choose(exerciseId: string) {
    if (picker === null) return
    const ex = EXERCISE_BY_ID[exerciseId]
    const step = stepForKeyExercise(exerciseId)
    const previous = items[picker]
    const next: SkillExercisePlan = {
      exerciseId, sets: previous?.sets ?? 3,
      target: ex.type === 'hold' ? Math.min(step?.startSec ?? 10, 10) : 6,
      restSec: previous?.restSec ?? (step ? state.settings.restMainSec : state.settings.restAccessorySec),
    }
    const list = items.slice()
    list[picker] = next
    added.current = picker
    edit({ items: list })
    setPicker(null)
  }
  function move(i: number, to: number) {
    const list = items.slice()
    list.splice(to, 0, ...list.splice(i, 1))
    added.current = to
    edit({ items: list })
  }
  function setPlace(next: string) {
    setVenue(next)
    if (library) edit({ placeId: next })
  }
  function chooseLift(exerciseId: string) {
    if (liftPicker === null) return
    const list = lifts.slice()
    list[liftPicker] = newLift(exerciseId, youth)
    added.current = items.length + liftPicker
    edit({ lifts: list })
    setLiftPicker(null)
  }
  function arrangeLift(i: number, to: number, copy = false) {
    const list = lifts.slice()
    const [row] = copy ? [{ ...lifts[i] }] : list.splice(i, 1)
    list.splice(to, 0, row)
    added.current = items.length + to
    edit({ lifts: list })
  }
  function start() {
    if (!canEdit() || !ready) return
    if (gymAfter && loadGymDraft(state.epoch)) {
      pushToast('A gym workout is open. Finish or discard it in Gym first.', 'info')
      return
    }
    if (request && loadSkillDraft(Date.now(), state.epoch)) {
      pushToast('A skill workout is open. Resume it before starting another one.', 'info')
      return
    }
    if (gymAfter && !state.gym) dispatch({ type: 'GYM', op: { op: 'init', gym: fallbackGym } })
    onClose()
    if (request) startWorkout(request)
    else if (gymAfter) library?.startGym(gymAfter)
  }
  function save(copy = false) {
    if (!checked || !canEdit()) return
    const key = !copy && active ? active : newId()
    dispatch({ type: 'SET_SKILL_ROUTINE', id: key, routine: checked, expectedEpoch: state.epoch })
    setDraft({ id: key, routine: checked })
    setConfirm(null)
    if (library) {
      try { localStorage.removeItem(draftKey) } catch { /* The saved routine is independent of the editor. */ }
      onClose()
    }
    pushToast('Routine saved in Train → Routines.', 'success')
  }
  function switchTo(key: string, confirmed = false) {
    if (!confirmed && (changed || key === 'delete')) { setConfirm(key); return }
    if (!canEdit()) return
    if (key === 'delete' && active) dispatch({ type: 'SET_SKILL_ROUTINE', id: active, expectedEpoch: state.epoch })
    setDraft(saved[key] ? { routine: saved[key], id: key } : empty(state))
    setConfirm(null)
  }
  const cameraFields = camera && <div className="rounded-card border border-line px-3 py-1">
    {!supportsVideo && <p role="status" className="py-2 text-footnote text-ink2">This browser can’t record video. Timers and rep logging still work. For camera review, open the app in a browser with video recording.</p>}
    {supportsVideo && <label className={toggle}><input type="checkbox" className={checkbox} checked={film} onChange={(e) => setFilm(e.target.checked)} />Film supported sets</label>}
    {film && hasJudge && <label className={toggle}><input type="checkbox" className={checkbox} checked={autoAnalyze} onChange={(e) => setAutoAnalyze(e.target.checked)} />Auto form check</label>}
    {supportsVideo && <p className="pb-2 text-caption text-ink2">Camera choices apply to this session only.</p>}
  </div>
  const footer = 'sticky bottom-0 -mx-5 -mb-5 border-t border-line bg-surface p-4'
  const editPreview = library?.onEdit ?? (() => setPreview(false))
  const showPreview = preview && checked && (built || gymAfter)
  const heading = library ? active ? 'Edit routine' : 'New routine' : 'Build a session'
  const mixed = items.length > 0 && lifts.length > 0
  const full = count >= MAX_ROUTINE_ITEMS
  return <Modal open onClose={onClose} label={library ? 'Routine editor' : 'Build a session'}>
    <div className="space-y-4 p-5">
      {liftPicker !== null ? <LiftPicker location={location} youth={youth} onChoose={chooseLift} onCancel={() => setLiftPicker(null)} /> :
      picker !== null ? <ExercisePicker kit={kit} onChoose={choose} onCancel={() => setPicker(null)} /> :
        preview && !showPreview && library ? <>
          <h2 className="break-words pr-10 font-display text-[22px] font-bold">{routine.name}</h2>
          <p className="text-footnote text-ink2">{locked?.reason ?? 'Check this routine’s exercises, weights and equipment at your training place before starting.'}</p>
          <Button full onClick={editPreview}>Edit routine</Button>
        </> : showPreview && checked ? <>
          <div className="pr-10">
            <p className="text-caption font-semibold uppercase tracking-wider text-accent-text">Session preview · ~{minutes} min</p>
            <h2 className="mt-1 break-words font-display text-[22px] font-bold">{built?.name ?? checked.name}</h2>
            {library && location && !recovery && <p className="mt-1 text-footnote text-ink2">{location.name} · {count} {count === 1 ? 'exercise' : 'exercises'}</p>}
          </div>
          {mixed && !recovery && <p className="rounded-control bg-accent-soft p-3 text-footnote text-ink">Start with calisthenics. Save that part and tap Continue to gym for your lifts. Progress groups both parts into one workout.</p>}
          {library && !recovery && cameraFields}
          {built && <>
          {mixed && !recovery && <h3 className="font-semibold">1 · Calisthenics</h3>}
          <p className="text-footnote text-ink2">{isPainSafe(built) ? 'Today’s readiness calls for recovery. Your planned routine will stay available.' :
            'Your check-in can lighten today’s work. After that, your planned targets stay fixed between sets.'}</p>
          {built.adjustments?.map((note, i) => <p key={i} className="rounded-control bg-raised p-3 text-footnote text-ink2">{note}</p>)}
          <ol className="divide-y divide-line">
            {built.blocks.map((b, i) => <li key={i} className="flex items-center justify-between gap-2 py-2.5">
              <span className="min-w-0"><span className="block text-body font-semibold">{EXERCISE_BY_ID[b.exerciseId].name}</span>
                <span className="text-footnote text-ink2">{describeBlock(b)} · {b.restSec}s rest</span></span>
              <span className="text-right text-caption text-ink2">{b.section === 'warmup' ? 'Warm-up' : b.section === 'cooldown' ? 'Cool-down' :
                film && b.section === 'main' && isFilmable(b.exerciseId) ? coverage(state, b.exerciseId) :
                film && b.userPlanned && pullReplayFrame(b.exerciseId) ? 'Replay review' :
                film && rungInPlay(state, b.exerciseId, b) ? 'Rep review' : b.target.kind === 'hold' ? 'Timer' : 'Rep log'}</span>
            </li>)}
          </ol>
          </>}
          {gymAfter && recovery && <p className="rounded-control bg-raised p-3 text-footnote">Recovery skips the gym block. Your saved lifts stay in Routines for another day.</p>}
          {gymAfter && !recovery && <>
            <h3 className="font-semibold">{mixed ? '2 · Gym' : 'Gym'}</h3>
            <p className="text-footnote text-ink2">Includes a {gymAfter.warmUpMin}-minute warm-up. Your check-in, sport schedule and recovery can reduce today’s sets or leave out lifts.</p>
            <LiftList lifts={lifts} location={location} />
          </>}
          <div className={footer + ' flex gap-2'}>
            <Button variant="secondary" onClick={editPreview}>Edit</Button>
            <Button className="flex-1" size="lg" onClick={start}>Start session <Icon name="play" size={15} /></Button>
          </div>
        </> : <>
          <div className="pr-9">
            <p className="text-caption font-semibold uppercase tracking-wider text-accent-text">{library ? 'My routines' : 'Calisthenics'}</p>
            <h2 className="font-display text-[22px] font-bold">{heading}</h2>
            <p className="mt-1 text-footnote text-ink2">{library ? 'Choose either type or combine them. Calisthenics comes first, then gym lifts.' : 'Choose your sets first, then train with timers, rest and camera review.'}</p>
          </div>
          {!library && (items.length > 0 || Object.keys(saved).length > 0 || routine.name) && <div className="flex items-center gap-2">
            {!!Object.keys(saved).length && <select aria-label="Saved routines" className={field + ' mt-0 flex-1'} value={active ?? ''}
              onChange={(e) => switchTo(e.target.value || 'clear')}>
              <option value="">Saved routines</option>
              {Object.entries(saved).map(([key, r]) => <option key={key} value={key}>{r.name}</option>)}
            </select>}
            <Button variant="ghost" onClick={() => switchTo('clear')}>New session</Button>
            {active && <button aria-label="Delete saved routine" className={iconButton} onClick={() => switchTo('delete')}><Icon name="trash" size={16} /></button>}
          </div>}
          {confirm && <div className="rounded-control border border-line p-3">
            <p className="text-footnote">{confirm === 'delete' ? 'Delete this routine? Completed sessions stay in History.' : 'Replace the unsaved plan in this editor?'}</p>
            <div className="mt-2 flex gap-2"><Button variant="secondary" onClick={() => setConfirm(null)}>Cancel</Button>
              <Button variant="danger" onClick={() => switchTo(confirm, true)}>{confirm === 'delete' ? 'Delete routine' : 'Replace plan'}</Button></div>
          </div>}
          <label className={label}>{library ? 'Routine name' : 'Session name'}
            <input className={field} maxLength={60} placeholder={library ? 'Back day, Push A, Planche practice…' : DEFAULT_ROUTINE_NAME} value={routine.name} onChange={(e) => edit({ name: e.target.value })} />
          </label>
          {!!locations.length && <label className={label}>Training place
            <select className={field} value={location?.id ?? ''} onChange={(e) => setPlace(e.target.value)}>
              {locations.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>}
          {library && <div className="flex flex-wrap justify-end gap-2">
            {location && <Button variant="ghost" onClick={() => setPlaceEditor(location)}>Edit equipment</Button>}
            <Button variant="ghost" onClick={() => setPlaceEditor(newLocation('New gym', location?.unit ?? 'kg'))}><Icon name="plus" size={15} /> Add place</Button>
          </div>}
          {library && !!items.length && <h3 className="flex items-center gap-2 font-semibold"><Icon name="layers" size={17} /> Calisthenics</h3>}
          {items.map((item, i) => {
            const ex = EXERCISE_BY_ID[item.exerciseId], needs = missing(ex.id, kit)
            const info = coverage(state, ex.id)
            return <div key={i} ref={(el) => { cards.current[i] = el }} className="scroll-mb-28 space-y-3 rounded-card border border-line p-3">
              <div className="flex items-start gap-2">
                <button className="min-h-11 min-w-0 flex-1 text-left" aria-label={'Change exercise ' + (i + 1)} onClick={() => setPicker(i)}>
                  <span className="block font-semibold text-ink">{i + 1}. {ex.name} <Icon name="chevronD" size={13} className="inline" /></span>
                  <span className={'text-caption ' + (info === 'Form judge' ? 'text-accent-text' : 'text-ink2')}>{info}{ex.perSide ? ' · Both sides' : ''}</span>
                </button>
                <button aria-label={'Remove exercise ' + (i + 1)} className={iconButton} onClick={() => edit({ items: items.filter((_, j) => i !== j) })}>
                  <Icon name="trash" size={16} /></button>
              </div>
              {needs && <p className="text-footnote text-danger-text">Needs {needs}. Change the exercise or training place.</p>}
              <div className="grid grid-cols-3 gap-2">
                <NumberField title={ex.perSide ? 'Sets / side' : 'Sets'} value={item.sets} limit={20} onChange={(sets) => update(i, { sets })} />
                <NumberField title={ex.type === 'hold' ? 'Hold (s)' : 'Reps'} value={item.target} limit={ex.type === 'hold' ? 600 : 100} onChange={(target) => update(i, { target })} />
                <NumberField title="Rest (s)" value={item.restSec} min={0} limit={1200} onChange={(restSec) => update(i, { restSec })} />
              </div>
              {ex.perSide && <label className={label}>Start with
                <select className={field} value={item.firstSide ?? ''} onChange={(e) => update(i, { firstSide: e.target.value as 'left' | 'right' || undefined })}>
                  <option value="">Coach’s choice</option><option value="left">Left</option><option value="right">Right</option>
                </select></label>}
              <div className="flex items-center justify-between">
                <Button variant="ghost" disabled={full} onClick={() => {
                  const list = items.slice()
                  list.splice(i + 1, 0, { ...item })
                  added.current = i + 1
                  edit({ items: list })
                }}>Duplicate</Button>
                {items.length > 1 && <div className="flex">
                  <button className={iconButton} disabled={!i} aria-label={'Move exercise ' + (i + 1) + ' up'} onClick={() => move(i, i - 1)}><Icon className="rotate-180" name="chevronD" size={17} /></button>
                  <button className={iconButton} disabled={i === items.length - 1} aria-label={'Move exercise ' + (i + 1) + ' down'} onClick={() => move(i, i + 1)}><Icon name="chevronD" size={17} /></button>
                </div>}
              </div>
            </div>
          })}
          <Button full variant={items.length || library ? 'secondary' : 'primary'} disabled={full} onClick={() => setPicker(items.length)}>
            <Icon name="plus" size={16} />{library ? 'Add calisthenics' : 'Add exercise'}
          </Button>
          {!!items.length && <>
            <div className="rounded-card border border-line px-3 py-1">
              <label className={toggle}><input type="checkbox" className={checkbox} checked={routine.warmup || requiredPrep} disabled={requiredPrep}
                onChange={(e) => edit({ warmup: e.target.checked })} />Include warm-up</label>
              {requiredPrep && <p className="pb-2 text-caption text-ink2">Skill preparation is included for your age setting.</p>}
            </div>
            {cameraFields}
          </>}
          {library && <>
            {!!lifts.length && <h3 className="flex items-center gap-2 font-semibold"><Icon name="dumbbell" size={17} /> Gym</h3>}
            {lifts.map((it, i) => (
              <div key={i} ref={(el) => { cards.current[items.length + i] = el }} className="scroll-mb-28 space-y-3 rounded-card border border-line p-3">
                <LiftCard item={it} index={i} youth={youth} location={location} onSwap={() => setLiftPicker(i)}
                  onRemove={() => edit({ lifts: lifts.filter((_, j) => j !== i) })}
                  onChange={(patch) => edit({ lifts: lifts.map((row, j) => j === i ? { ...row, ...patch } : row) })} />
                <div className="flex items-center justify-between">
                  <Button variant="ghost" disabled={full} onClick={() => arrangeLift(i, i + 1, true)}>Duplicate</Button>
                  {lifts.length > 1 && <div className="flex">
                    <button className={iconButton} disabled={!i} aria-label={'Move gym exercise ' + (i + 1) + ' up'} onClick={() => arrangeLift(i, i - 1)}><Icon className="rotate-180" name="chevronD" size={17} /></button>
                    <button className={iconButton} disabled={i === lifts.length - 1} aria-label={'Move gym exercise ' + (i + 1) + ' down'} onClick={() => arrangeLift(i, i + 1)}><Icon name="chevronD" size={17} /></button>
                  </div>}
                </div>
              </div>
            ))}
            <Button full variant="secondary" disabled={full} onClick={() => setLiftPicker(lifts.length)}><Icon name="plus" size={16} /> Add gym exercise</Button>
            {!!lifts.length && <p className="text-caption text-ink2">Leave a weight blank to enter it in the gym. You’ll see previous sets for this place.</p>}
            {locked && <p className="text-footnote text-danger-text">{locked.reason}</p>}
          </>}
          {!!count && <>
            {storageError && <p role="status" className="text-footnote text-danger-text">This device couldn’t save the draft. Keep the editor open.</p>}
            {active && changed && <Button full variant="ghost" disabled={!checked} onClick={() => save(true)}>Save a copy</Button>}
            <div className={footer}>
              <p className="mb-2 text-center text-caption text-ink2" role="status">{!checked ? 'Check the highlighted numbers.' :
                !available ? 'Change the training place or unavailable exercises.' :
                locked ? 'Change the exercise flagged above.' :
                count + (count === 1 ? ' exercise' : ' exercises') + ' · ' + total + (total === 1 ? ' set' : ' sets') + (active && !changed ? ' · Saved' : '')}</p>
              <div className="flex gap-2">
                <Button className="flex-1" variant="secondary" disabled={!checked || (!!active && !changed)} onClick={() => save()}>{active ? 'Update routine' : 'Save routine'}</Button>
                <Button className="flex-1" disabled={!ready} onClick={() => setPreview(true)}>Review session</Button>
              </div>
            </div>
          </>}
        </>}
    </div>
    {library && placeEditor && <Sheet open onClose={() => setPlaceEditor(null)} label="Training equipment">
      <LocationEditor location={placeEditor} canDelete={false} onDelete={() => {}} onSave={(p) => {
        if (!canEdit()) return
        if (!state.gym) dispatch({ type: 'GYM', op: { op: 'init', gym: fallbackGym } })
        dispatch({ type: 'GYM', op: { op: 'saveLocation', location: p } })
        setPlace(p.id)
        setPlaceEditor(null)
      }} />
    </Sheet>}
  </Modal>
}

export default function SkillSessionBuilder(props: Props) {
  const { getState } = useStore()
  return <WorkoutWriter ownerKey={props.library ? ROUTINE_EDITOR_WRITER : SKILL_BUILDER_WRITER} restoring onClose={props.onClose} load={() => props.library?.initial ?? restoreRoutineDraft(getState(), props.library ? ROUTINE_EDITOR_KEY : SKILL_BUILDER_KEY)}>
    {(initial, canEdit) => <Builder {...props} initial={initial} canEdit={canEdit} />}
  </WorkoutWriter>
}

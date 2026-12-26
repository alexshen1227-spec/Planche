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
import { SKILL_BUILDER_KEY, SKILL_BUILDER_WRITER } from '../lib/storageKeys'
import { DEFAULT_ROUTINE_NAME, MAX_ROUTINE_ITEMS, readSkillRoutine, validRoutineId } from '../lib/skillRoutine'
import { pushToast } from '../lib/toast'
import { Button, ToggleChip } from './ds'
import { Icon } from './Icon'
import { Modal } from './ui'
import { WorkoutWriter } from './WorkoutWriter'

interface Props {
  startWorkout: (request: WorkoutRequest) => void
  placeId?: string
  onClose: () => void
}

interface Draft {
  routine: SkillRoutine
  id?: string
}

const empty = (state: AppState): Draft => ({ routine: { name: '', items: [], warmup: state.settings.warmup } })

function restore(state: AppState): Draft {
  try {
    const raw = JSON.parse(localStorage.getItem(SKILL_BUILDER_KEY) ?? 'null')
    const routine = raw && raw.epoch === state.epoch && readSkillRoutine(raw.routine, true)
    if (routine) return { routine, id: raw.id && validRoutineId(raw.id) && state.skillRoutines?.[raw.id] ? raw.id : undefined }
  } catch { /* A broken draft never touches a saved routine. */ }
  return empty(state)
}

const field = 'mt-1 block min-h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-body font-normal text-ink'
const label = 'block min-w-0 text-footnote font-semibold text-ink2'
const iconButton = 'grid h-11 w-11 shrink-0 place-items-center rounded-control text-ink2 hover:bg-raised disabled:opacity-30'
const toggle = 'flex min-h-11 cursor-pointer items-center gap-2 text-body text-ink2'
const checkbox = 'h-5 w-5 shrink-0 accent-[var(--t-accent)]'

function missing(id: string, kit: EquipmentId[]) {
  return (EXERCISE_BY_ID[id].requires ?? []).filter((k) => !ownsKit(kit, k)).map(equipmentLabel).join(', ')
}

function coverage(state: AppState, exerciseId: string) {
  const ex = EXERCISE_BY_ID[exerciseId]
  if (ex.type === 'hold' && isFilmable(exerciseId)) return isReviewOnly(exerciseId) ? 'Replay review' : 'Form judge'
  if (ex.type === 'reps' && rungInPlay(state, exerciseId, { section: 'main' })) return 'Rep review'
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

function NumberField({ title, value, limit, min = 1, onChange }: {
  title: string; value: number; limit: number; min?: number; onChange: (n: number) => void
}) {
  const valid = Number.isInteger(value) && value >= min && value <= limit
  return <label className={label}>{title}
    <input type="number" inputMode="numeric" aria-label={title} min={min} max={limit} step={1} aria-invalid={!valid}
      className={field + ' text-center tnum aria-invalid:border-danger-text'} value={value < min ? '' : value}
      onFocus={(e) => e.target.select()} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : min - 1)} />
    {!valid && <span className="text-caption text-danger-text">{min}–{limit}, whole numbers</span>}
  </label>
}

function Builder({ initial, canEdit, startWorkout, placeId, onClose }: Props & { initial: Draft; canEdit: () => boolean }) {
  const { state, dispatch } = useStore()
  const [draft, setDraft] = useState(initial)
  const [venue, setVenue] = useState(() => atPlanPlace(state, { source: 'template' }, placeId).placeId ?? '')
  const [picker, setPicker] = useState<number | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [storageError, setStorageError] = useState(false)
  const supportsVideo = canRecordForm()
  const [filmChoice, setFilm] = useState(state.settings.recordForm)
  const film = supportsVideo && filmChoice
  const [autoAnalyze, setAutoAnalyze] = useState(state.settings.autoAnalyze)
  const [preview, setPreview] = useState(false)
  const added = useRef<number | null>(null)
  const { id, routine } = draft
  const { items } = routine
  const saved = state.skillRoutines ?? {}
  const active = id && saved[id] ? id : undefined
  const changed = active ? JSON.stringify(saved[active]) !== JSON.stringify(routine) : !!(items.length || routine.name)
  const locations = state.gym?.locations ?? []
  const placed = useMemo(() => atPlanPlace(state, { source: 'template' }, venue), [state, venue])
  const kit = useMemo(() => skillWorkoutKit(state, placed), [state, placed])
  const checked = readSkillRoutine(routine)
  const available = items.every((item) => hasEquipmentFor(item.exerciseId, kit))
  const requiredPrep = items.some((item) => {
    const s = skillOfExercise(item.exerciseId)
    return s && needsYouthWarmup(state.profile, s)
  })
  const request = checked && available ? { ...placed, routine: checked, routineCamera: { film, autoAnalyze } } : undefined
  const built = preview && request ? finalizeWorkout(state, request) : undefined
  const total = items.reduce((sum, item) => sum + item.sets * (EXERCISE_BY_ID[item.exerciseId].perSide ? 2 : 1), 0)
  const camera = items.some((item) => ['Form judge', 'Replay review', 'Rep review'].includes(coverage(state, item.exerciseId)))
  const hasJudge = items.some((item) => coverage(state, item.exerciseId) === 'Form judge')
  const cards = useRef<(HTMLDivElement | null)[]>([])
  useLayoutEffect(() => {
    if (picker !== null || added.current === null) return
    cards.current[added.current]?.scrollIntoView?.({ block: 'nearest' })
    added.current = null
  }, [draft, picker])
  useLayoutEffect(() => {
    if (initial === draft || !canEdit()) return
    try {
      localStorage.setItem(SKILL_BUILDER_KEY, JSON.stringify({ ...draft, epoch: state.epoch }))
      setStorageError(false)
    } catch { setStorageError(true) }
  }, [draft, initial, canEdit, state.epoch])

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
  function save(copy = false) {
    if (!checked || !canEdit()) return
    const key = !copy && active ? active : newId()
    dispatch({ type: 'SET_SKILL_ROUTINE', id: key, routine: checked, expectedEpoch: state.epoch })
    setDraft({ id: key, routine: checked })
    setConfirm(null)
    pushToast('Routine saved. Open Build a session to use it again.', 'success')
  }
  function switchTo(key: string, confirmed = false) {
    if (!confirmed && (changed || key === 'delete')) { setConfirm(key); return }
    if (!canEdit()) return
    if (key === 'delete' && active) dispatch({ type: 'SET_SKILL_ROUTINE', id: active, expectedEpoch: state.epoch })
    setDraft(saved[key] ? { routine: saved[key], id: key } : empty(state))
    setConfirm(null)
  }
  const footer = 'sticky bottom-0 -mx-5 -mb-5 border-t border-line bg-surface p-4'
  return <Modal open onClose={onClose} label="Build a session">
    <div className="space-y-4 p-5">
      {picker !== null ? <ExercisePicker kit={kit} onChoose={choose} onCancel={() => setPicker(null)} /> :
        built && request ? <>
          <div className="pr-10">
            <p className="text-caption font-semibold uppercase tracking-wider text-accent-text">Session preview · ~{built.minutes} min</p>
            <h2 className="mt-1 break-words font-display text-[22px] font-bold">{built.name}</h2>
          </div>
          <p className="text-footnote text-ink2">{isPainSafe(built) ? 'Today’s readiness calls for recovery. Your planned routine will stay available.' :
            'Your check-in can lighten today’s work. After that, your planned targets stay fixed between sets.'}</p>
          {built.adjustments?.map((note, i) => <p key={i} className="rounded-control bg-raised p-3 text-footnote text-ink2">{note}</p>)}
          <ol className="divide-y divide-line">
            {built.blocks.map((b, i) => <li key={i} className="flex items-center justify-between gap-2 py-2.5">
              <span className="min-w-0"><span className="block text-body font-semibold">{EXERCISE_BY_ID[b.exerciseId].name}</span>
                <span className="text-footnote text-ink2">{describeBlock(b)} · {b.restSec}s rest</span></span>
              <span className="text-right text-caption text-ink2">{b.section === 'warmup' ? 'Warm-up' : b.section === 'cooldown' ? 'Cool-down' :
                film && b.section === 'main' && isFilmable(b.exerciseId) ? coverage(state, b.exerciseId) :
                film && rungInPlay(state, b.exerciseId, b) ? 'Rep review' : b.target.kind === 'hold' ? 'Timer' : 'Rep log'}</span>
            </li>)}
          </ol>
          <div className={footer + ' flex gap-2'}>
            <Button variant="secondary" onClick={() => setPreview(false)}>Edit</Button>
            <Button className="flex-1" size="lg" onClick={() => {
              if (!canEdit()) return
              onClose()
              startWorkout(request)
            }}>Start session <Icon name="play" size={15} /></Button>
          </div>
        </> : <>
          <div className="pr-9">
            <p className="text-caption font-semibold uppercase tracking-wider text-accent-text">Calisthenics</p>
            <h2 className="font-display text-[22px] font-bold">Build a session</h2>
            <p className="mt-1 text-footnote text-ink2">Choose your sets first, then train with timers, rest and camera review.</p>
          </div>
          {(items.length > 0 || Object.keys(saved).length > 0 || routine.name) && <div className="flex items-center gap-2">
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
          <label className={label}>Session name
            <input className={field} maxLength={60} placeholder={DEFAULT_ROUTINE_NAME} value={routine.name} onChange={(e) => edit({ name: e.target.value })} />
          </label>
          {!!locations.length && <label className={label}>Training place
            <select className={field} value={placed.placeId ?? ''} onChange={(e) => setVenue(e.target.value)}>
              {locations.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>}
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
                <Button variant="ghost" disabled={items.length >= MAX_ROUTINE_ITEMS} onClick={() => {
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
          <Button full variant={items.length ? 'secondary' : 'primary'} disabled={items.length >= MAX_ROUTINE_ITEMS} onClick={() => setPicker(items.length)}>
            <Icon name="plus" size={16} />Add exercise
          </Button>
          {!!items.length && <>
            <div className="rounded-card border border-line px-3 py-1">
              <label className={toggle}><input type="checkbox" className={checkbox} checked={routine.warmup || requiredPrep} disabled={requiredPrep}
                onChange={(e) => edit({ warmup: e.target.checked })} />Include warm-up</label>
              {requiredPrep && <p className="pb-2 text-caption text-ink2">Skill preparation is included for your age setting.</p>}
              {camera && !supportsVideo && <p role="status" className="py-2 text-footnote text-ink2">This browser can’t record video. Timers and rep logging still work. For camera review, open the app in a browser with video recording.</p>}
              {camera && supportsVideo && <label className={toggle}><input type="checkbox" className={checkbox} checked={film} onChange={(e) => setFilm(e.target.checked)} />Film supported sets</label>}
              {film && hasJudge && <label className={toggle}><input type="checkbox" className={checkbox} checked={autoAnalyze} onChange={(e) => setAutoAnalyze(e.target.checked)} />Auto form check</label>}
              {camera && supportsVideo && <p className="pb-2 text-caption text-ink2">Camera choices apply to this session only.</p>}
            </div>
            {storageError && <p role="status" className="text-footnote text-danger-text">This device couldn’t save the draft. Keep the editor open.</p>}
            {active && changed && <Button full variant="ghost" disabled={!checked} onClick={() => save(true)}>Save a copy</Button>}
            <div className={footer}>
              <p className="mb-2 text-center text-caption text-ink2" role="status">{!checked ? 'Check the highlighted numbers.' :
                !available ? 'Change the training place or unavailable exercises.' :
                items.length + (items.length === 1 ? ' exercise' : ' exercises') + ' · ' + total + (total === 1 ? ' set' : ' sets') + (active && !changed ? ' · Saved' : '')}</p>
              <div className="flex gap-2">
                <Button className="flex-1" variant="secondary" disabled={!checked || (!!active && !changed)} onClick={() => save()}>{active ? 'Update routine' : 'Save routine'}</Button>
                <Button className="flex-1" disabled={!request} onClick={() => setPreview(true)}>Review session</Button>
              </div>
            </div>
          </>}
        </>}
    </div>
  </Modal>
}

export default function SkillSessionBuilder(props: Props) {
  const { getState } = useStore()
  return <WorkoutWriter ownerKey={SKILL_BUILDER_WRITER} restoring onClose={props.onClose} load={() => restore(getState())}>
    {(initial, canEdit) => <Builder {...props} initial={initial} canEdit={canEdit} />}
  </WorkoutWriter>
}

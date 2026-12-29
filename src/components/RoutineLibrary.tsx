import { useMemo, useState } from 'react'
import { EXERCISE_BY_ID } from '../data/exercises'
import { GYM_EXERCISE_BY_ID } from '../data/gym/exercises'
import { conservative } from '../lib/gym/draft'
import { bodyweightCapacity, strictPracticeDose } from '../lib/gym/bodyweight'
import { newLift } from '../lib/gym/personalPlan'
import { FOCUS_LABEL } from '../lib/gym/focus'
import { chooseGymRoutine, useTodayChoice } from '../lib/plan/todayChoice'
import { canDoHere } from '../lib/gym/availability'
import { useToday } from '../lib/useToday'
import type { GymPreset } from '../lib/plan/screens'
import { ROUTINE_EDITOR_KEY } from '../lib/storageKeys'
import { useStore } from '../lib/store'
import type { SkillRoutine, WorkoutRequest } from '../types'
import SkillSessionBuilder, { restoreRoutineDraft, type RoutineDraft } from './SkillSessionBuilder'
import { Icon } from './Icon'
import { Modal } from './ui'
import { Button, Card, ToggleChip } from './ds'

type Open = { initial: RoutineDraft; preview?: boolean; resume?: boolean }
type Kind = 'Mixed' | 'Gym' | 'Calisthenics'
const kindOf = (r: SkillRoutine): Kind => r.lifts?.length ? r.items.length ? 'Mixed' : 'Gym' : 'Calisthenics'
const names = (r: SkillRoutine) => [
  ...r.items.map((it) => EXERCISE_BY_ID[it.exerciseId].name),
  ...(r.lifts ?? []).map((it) => GYM_EXERCISE_BY_ID[it.exerciseId].name),
]
const totalSets = (r: SkillRoutine) => r.items.reduce((n, it) => n + it.sets * (EXERCISE_BY_ID[it.exerciseId].perSide ? 2 : 1), 0) +
  (r.lifts ?? []).reduce((n, it) => n + it.sets, 0)
const plural = (n: number, word: string) => n + ' ' + word + (n === 1 ? '' : 's')

export default function RoutineLibrary({ startWorkout, startGym, showGym }: {
  startWorkout: (request: WorkoutRequest) => void
  startGym: (preset: GymPreset) => void
  showGym: () => void
}) {
  const { state, dispatch } = useStore()
  const today = useToday()
  const [choice, setChoice] = useTodayChoice(today)
  const starterPull = useMemo(() => {
    const capacity = bodyweightCapacity(state, Date.now())
    if (capacity.reportedPullups === 0 || capacity.base.pullups === 0)
      return { exerciseId: 'partial-pull-up', sets: 2, target: 1, restSec: 120 }
    const dose = strictPracticeDose('pull-up', capacity, 2, [1, 3])
    const known = capacity.base.pullups
    const target = dose?.reps ?? (known === undefined ? 3 : Math.max(1, Math.floor(known * 2 / 3)))
    return { exerciseId: 'pullup', sets: dose?.sets ?? (known !== undefined && known < 3 ? 1 : 2),
      target: Math.min(3, target), restSec: 120 }
  }, [state, today])
  const [editor, setEditor] = useState<Open>()
  const [replace, setReplace] = useState<Open>()
  const [remove, setRemove] = useState<string>()
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<Kind | 'All'>('All')
  const saved = state.skillRoutines ?? {}
  const personal = Object.entries(saved).sort(([a], [b]) =>
    (state.fieldTimes?.['skillRoutine.' + b] ?? 0) - (state.fieldTimes?.['skillRoutine.' + a] ?? 0))
  const coach = state.gym?.routines ?? []
  const search = query.trim().toLowerCase()
  const matching = personal.filter(([, r]) => (kind === 'All' || kind === kindOf(r)) &&
    [r.name, ...names(r)].join(' ').toLowerCase().includes(search))
  const gymMatches = coach.filter((r) => (kind === 'All' || kind === 'Gym') &&
    [r.name, FOCUS_LABEL[r.focus], ...r.anchors.map((id) => GYM_EXERCISE_BY_ID[id]?.name)].join(' ').toLowerCase().includes(search))
  const draft = restoreRoutineDraft(state)
  const unfinished = !!(draft.routine.name || draft.routine.items.length || draft.routine.lifts?.length) &&
    (!draft.id || JSON.stringify(saved[draft.id]) !== JSON.stringify(draft.routine))
  const open = (next: Open) => {
    if (unfinished && !next.resume && !next.preview) setReplace(next)
    else setEditor(next)
  }
  const clear = () => {
    try { localStorage.removeItem(ROUTINE_EDITOR_KEY) } catch { /* Storage can be unavailable. */ }
  }
  function backDay() {
    const place = state.gym?.locations.find((p) => p.id === choice.placeId) ??
      state.gym?.locations.find((p) => canDoHere('db-row', p) && canDoHere('pull-up', p)) ??
      state.gym?.locations.find((p) => canDoHere('db-row', p))
    const row = canDoHere('db-row', place) ? 'db-row' : canDoHere('cable-row', place) ? 'cable-row' : 'thigh-braced-db-row'
    const youth = conservative(state.profile)
    open({ initial: { routine: { name: 'Back day', warmup: true, placeId: place?.id,
      items: [starterPull],
      lifts: [newLift(row, youth), newLift('db-curl', youth)] } } })
  }

  return <section aria-label="My routines" className="animate-rise space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="font-display text-[26px] font-bold">My routines</h1>
      <Button onClick={() => open({ initial: { routine: { name: '', warmup: state.settings.warmup, items: [] } } })}>
        <Icon name="plus" size={17} />New routine
      </Button>
    </div>
    {unfinished && <Card className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <p className="text-caption font-semibold uppercase tracking-wide text-ink2">Unsaved changes</p>
        <p className="break-words font-semibold">{draft.routine.name || 'Untitled routine'}</p>
      </div>
      <Button variant="secondary" onClick={() => open({ initial: draft, resume: true })}>Continue editing</Button>
    </Card>}
    {!personal.length && <Card className="card-sheen relative overflow-hidden p-5" padded={false}>
      <p className="flex items-center gap-2 text-caption font-semibold uppercase tracking-wider text-accent-text">
        <Icon name="layers" size={16} /> Mixed routine · Example
      </p>
      <h2 className="mt-3 font-display text-[23px] font-bold">Back day</h2>
      <p className="mt-1 text-footnote text-ink2">Try a mix of calisthenics and gym work. Change any exercise or set before you save it.</p>
      <div className="my-4 divide-y divide-line rounded-inner border border-line bg-surface px-3 text-footnote">
        <div className="flex items-center gap-3 py-3"><span className="text-accent-text">01</span><span className="flex-1 font-semibold">{EXERCISE_BY_ID[starterPull.exerciseId].name}</span><span className="text-ink2">Calisthenics</span></div>
        <div className="flex items-center gap-3 py-3"><span className="text-accent-text">02</span><span className="flex-1 font-semibold">Row · Dumbbell curl</span><span className="text-ink2">Gym</span></div>
      </div>
      <Button variant="secondary" full onClick={backDay}>Use Back day template <Icon name="chevronR" size={16} /></Button>
    </Card>}
    {personal.length + coach.length >= 3 && <div className="space-y-2">
      <input type="search" aria-label="Search routines" value={query} onChange={(e) => setQuery(e.target.value)}
        placeholder="Find a routine or exercise" className="min-h-11 w-full rounded-control border border-line bg-surface px-3 text-body" />
      <div className="flex flex-wrap gap-1">{(['All', 'Mixed', 'Calisthenics', 'Gym'] as const).map((k) =>
        <ToggleChip key={k} active={k === kind} onClick={() => setKind(k)}>{k}</ToggleChip>)}</div>
    </div>}
    {matching.length > 0 && <div className="grid gap-3 md:grid-cols-2">
      {matching.map(([id, r]) => {
        const list = names(r)
        const place = state.gym?.locations.find((p) => p.id === r.placeId)
        return <Card key={id} className="flex flex-col">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-1.5 text-caption font-semibold uppercase tracking-wider text-accent-text">
                <Icon name={kindOf(r) === 'Gym' ? 'dumbbell' : 'layers'} size={15} />{kindOf(r)}
                {place && <span className="break-words font-medium normal-case tracking-normal text-ink2">· {place.name}</span>}
              </p>
              <h2 className="mt-1 break-words font-display text-[21px] font-bold">{r.name}</h2>
            </div>
            <button aria-label={'Delete ' + r.name} className="grid h-11 w-11 shrink-0 place-items-center rounded-control text-ink2 hover:bg-raised" onClick={() => setRemove(id)}><Icon name="trash" size={17} /></button>
          </div>
          <p className="mt-1 text-footnote text-ink2">{plural(list.length, 'exercise')} · {plural(totalSets(r), 'set')}</p>
          <p className="mb-4 mt-3 flex-1 text-footnote">{list.slice(0, 4).join(' · ')}{list.length > 4 ? ' +' + (list.length - 4) + ' more' : ''}</p>
          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
            <Button className="flex-1" aria-label={'Start ' + r.name} onClick={() => open({ initial: { id, routine: r }, preview: true })}><Icon name="play" size={14} /> Start</Button>
            <Button variant="secondary" aria-label={'Edit ' + r.name} onClick={() => open({ initial: { id, routine: r } })}>Edit</Button>
            <Button variant="ghost" aria-label={'Copy ' + r.name} onClick={() => open({ initial: { routine: { ...r, name: r.name.slice(0, 53) + ' · Copy' } } })}>Copy</Button>
          </div>
        </Card>
      })}
    </div>}
    {!!personal.length && !personal.some(([, r]) => r.name.toLowerCase() === 'back day') && !query && kind === 'All' &&
      <Button full variant="ghost" onClick={backDay}>Use Back day template <Icon name="chevronR" size={15} /></Button>}
    {gymMatches.length > 0 && <>
      <h2 className="font-display text-title3 font-bold">Coach routines</h2>
      <p className="text-footnote text-ink2">Use the coach’s plan in Gym or copy the preferred lifts into a routine with your own sets.</p>
      {gymMatches.map((r) => <Card key={r.id}>
        <h3 className="break-words font-semibold">{r.name}</h3>
        <p className="mt-1 text-footnote text-ink2">{FOCUS_LABEL[r.focus]}{r.defaultMinutes && ' · ' + r.defaultMinutes + ' min'}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => { setChoice(chooseGymRoutine(choice, r)); showGym() }}>Open in Gym</Button>
          {!!r.anchors.length && <Button variant="ghost" onClick={() => open({ initial: { routine: {
            name: r.name.slice(0, 53) + ' · Copy', items: [], warmup: true,
            lifts: r.anchors.map((id) => newLift(id, conservative(state.profile))) } } })}>Copy lifts</Button>}
        </div>
      </Card>)}
    </>}
    {!!(personal.length + coach.length) && !matching.length && !gymMatches.length && <p className="text-footnote text-ink2">No matching routines.</p>}
    {remove && saved[remove] && <Modal open onClose={() => setRemove(undefined)} label="Delete routine">
      <div className="space-y-4 p-5">
        <h2 className="break-words pr-10 font-display text-title2 font-semibold">Delete {saved[remove].name}?</h2>
        <p className="text-footnote text-ink2">Your completed sessions and any workout in progress will stay as they are.</p>
        <div className="flex gap-2"><Button variant="secondary" onClick={() => setRemove(undefined)}>Cancel</Button>
          <Button variant="danger" onClick={() => {
            dispatch({ type: 'SET_SKILL_ROUTINE', id: remove, expectedEpoch: state.epoch })
            if (draft.id === remove) clear()
            setKind('All')
            setQuery('')
            setRemove(undefined)
          }}>Delete routine</Button></div>
      </div>
    </Modal>}
    {replace && <Modal open onClose={() => setReplace(undefined)} label="Unsaved changes">
      <div className="space-y-4 p-5"><h2 className="pr-10 font-semibold">Replace your unsaved draft?</h2>
        <p className="text-footnote text-ink2">Your saved routines will stay unchanged.</p>
        <div className="flex gap-2"><Button variant="secondary" onClick={() => setReplace(undefined)}>Cancel</Button>
          <Button variant="danger" onClick={() => { clear(); setEditor(replace); setReplace(undefined) }}>Replace draft</Button></div>
      </div>
    </Modal>}
    {editor && <SkillSessionBuilder library={{ initial: editor.initial, preview: editor.preview, startGym,
      onEdit: editor.preview && unfinished ? () => { setEditor(undefined); setReplace({ initial: editor.initial }) } : undefined }}
      startWorkout={startWorkout} placeId={choice.placeId}
      onClose={() => { setEditor(undefined); setQuery(''); setKind('All') }} />}
  </section>
}

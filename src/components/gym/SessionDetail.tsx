import { useState } from 'react'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { EXERCISE_BY_ID } from '../../data/exercises'
import { allowsUnloaded, countUnit, countWord } from '../../lib/gym/progression'
import { doubtedLoad, maxCountFor } from '../../lib/gym/state'
import { conservative } from '../../lib/gym/draft'
import { effortLabel, exerciseTitle, nextTimeLines } from '../../lib/gym/sessionLines'
import type { GymSession, GymSet, GymSetCorrection } from '../../lib/gym/types'
import { canEnterLoad, entryLoad, formatLoad, recordsZeroLoad, toKg, unitFor, usesBandResistance } from '../../lib/gym/units'
import { useStore } from '../../lib/store'
import { pushToast } from '../../lib/toast'
import { Button } from '../ds'
import { dayKey } from '../../lib/time'
import { performedAt } from '../../lib/gym/performedVisits'

function when(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
}

/**
 * One saved gym session: its sets, a way to correct a load or rep count, and
 * Delete behind a confirmation. Records, estimated maxes and the next suggested
 * loads are derived from the sessions, so both change them at once.
 */
export function SessionDetail({ session, onClose, exerciseId, reviewedAt }: { session: GymSession; onClose: () => void; exerciseId?: string; reviewedAt?: number }) {
  const { state, dispatch } = useStore()
  const gym = state.gym
  const opener = session.openerSessionId && state.sessions.find((s) => s.id === session.openerSessionId)
  const [confirming, setConfirming] = useState(false)
  const [editing, setEditing] = useState<{ ei: number; si: number } | null>(null)
  const place = gym?.locations.find((l) => l.id === session.locationId)
  const date = reviewedAt === undefined ? undefined : dayKey(reviewedAt)
  const remaining = date === undefined || date === dayKey(session.endedAt) ? session.remaining?.items.filter((item) => !exerciseId || item.exerciseId === exerciseId) : undefined
  // Next time for each lift, from the rule the builder uses on the history as it stands now.
  const next = nextTimeLines(session, gym?.sessions ?? [], place, conservative(state.profile), Date.now(), { state, reviewedAt })

  return (
    <div className="space-y-4">
      <div>
        <h2 className="break-words font-display text-title2 font-semibold">{session.name}</h2>
        {opener && !exerciseId && <details className="my-3 rounded-inner bg-raised px-3 text-footnote">
          <summary className="cursor-pointer py-3 font-semibold text-accent-text">Calisthenics · Part 1</summary>
          <ul className="divide-y divide-line pb-2">
            {opener.sets.map((s, i) => <li key={i} className="flex justify-between gap-3 py-2">
              <span>{EXERCISE_BY_ID[s.exerciseId]?.name ?? s.exerciseId}{s.side && ' · ' + s.side}</span>
              <span className="shrink-0 tnum">{s.value}{s.kind === 'hold' ? 's' : s.value === 1 ? ' rep' : ' reps'}</span>
            </li>)}
          </ul>
        </details>}
        {opener && !exerciseId && <p className="font-semibold text-accent-text">Gym · Part 2</p>}
        <p className="text-footnote text-ink3">{when(reviewedAt ?? session.startedAt)}</p>
        {session.notes ? (
          <p className="mt-2 rounded-control bg-raised p-3 text-footnote text-ink2">
            <span className="font-semibold text-ink">Your note: </span>
            {session.notes}
          </p>
        ) : null}
      </div>
      {session.exercises.map((log, ei) => {
        if (exerciseId && log.exerciseId !== exerciseId) return null
        const datedSets = log.sets.map((set, si) => ({ set, si })).filter(({ set }) => date === undefined || dayKey(performedAt(session, set)) === date)
        if (!datedSets.length) return null
        const advice = next.find((line) => line.logIndex === ei)
        const ex = GYM_EXERCISE_BY_ID[log.exerciseId]
        const unit = ex ? unitFor(ex, place) : place?.unit ?? 'kg'
        return (
          <section key={`${log.exerciseId}-${ei}`}>
            <h3 className="text-body font-semibold">{exerciseTitle(log.exerciseId)}</h3>
            {log.note ? <p className="text-footnote text-ink2">Note: {log.note}</p> : null}
            <ul className="mt-1 divide-y divide-line">
              {datedSets.map(({ set, si }) => (
                <li key={`${set.at}-${si}`} className="py-1">
                  {editing && editing.ei === ei && editing.si === si ? (
                    <SetEditor
                      session={session}
                      exerciseId={log.exerciseId}
                      set={set}
                      unit={set.unit ?? unit}
                      onDone={() => setEditing(null)}
                      onSave={(changes) => {
                        dispatch({
                          type: 'GYM',
                          op: { op: 'correctSet', sessionId: session.id, exerciseIndex: ei, setIndex: si, ...changes },
                        })
                        pushToast('Set corrected.', 'success')
                        setEditing(null)
                      }}
                    />
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-footnote tnum text-ink2">
                        {set.warmup ? 'Warm-up · ' : ''}
                        {countWord(ex, set.reps, set)}
                        {usesBandResistance(ex) ? ' · Band' : set.kg !== undefined || recordsZeroLoad(ex) || !allowsUnloaded(ex)
                          ? ` · ${!allowsUnloaded(ex) && !set.kg ? 'Load unrecorded' : formatLoad(set.kg, set.unit ?? unit, ex)}${ex?.assisted && set.kg ? ' assistance' : ''}` : ''}
                        {effortLabel(set.rpe) ? ` · ${effortLabel(set.rpe)}` : ''}
                      </span>
                      <button
                        onClick={() => setEditing({ ei, si })}
                        aria-label={`Correct set ${si + 1} of ${ex?.name ?? log.exerciseId}`}
                        className="min-h-11 px-3 text-footnote font-medium text-accent-text"
                      >
                        Correct
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {advice ? (
              <div className="mt-1 rounded-control bg-raised p-3">
                {advice.superseded ? (
                  <p className="text-footnote text-ink2">You trained this lift again after these sets. Your current target uses that later work.</p>
                ) : null}
                <p className="text-footnote font-semibold text-ink">{advice.text}</p>
                <p className="text-caption text-ink3">{advice.why}</p>
                {advice.maxNote ? <p className="text-caption text-ink3">{advice.maxNote}</p> : null}
              </div>
            ) : null}
          </section>
        )
      })}
      {remaining?.length ? (
        <section>
          <h3 className="text-body font-semibold">Unfinished sets</h3>
          <ul className="mt-1 text-footnote text-ink2">
            {remaining.map((item, i) => <li key={i}>{exerciseTitle(item.exerciseId)} · {item.sets.length} {item.sets.length === 1 ? 'set' : 'sets'} left</li>)}
          </ul>
        </section>
      ) : null}
      {!exerciseId && (confirming ? (
        <div className="rounded-card border border-line-strong bg-raised p-4" role="alertdialog" aria-label="Confirm delete">
          <p className="text-body font-semibold">
            Delete {opener ? 'the gym part of ' : ''}“{session.name}” from {when(session.startedAt)}?
          </p>
          <p className="mt-1 text-footnote text-ink2">
            Every set in it goes, and your records, estimated maxes and next suggested loads are worked out again without it.
            This cannot be undone.
          </p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Button
              variant="danger"
              onClick={() => {
                dispatch({ type: 'GYM', op: { op: 'deleteSession', id: session.id } })
                pushToast('Session deleted.', 'info')
                onClose()
              }}
            >
              Delete it
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <Button variant="secondary" full onClick={() => setConfirming(true)}>
          {opener ? 'Delete gym part' : 'Delete session'}
        </Button>
      ))}
    </div>
  )
}

function SetEditor({
  session,
  exerciseId,
  set,
  unit,
  onSave,
  onDone,
}: {
  session: GymSession
  exerciseId: string
  set: GymSet
  unit: 'kg' | 'lb'
  onSave: (changes: GymSetCorrection) => void
  onDone: () => void
}) {
  const { state } = useStore()
  const [loadEdit, setLoad] = useState<string>()
  const [countEdit, setReps] = useState<string>()
  const [effortEdit, setEffort] = useState<string>()
  const [warmupEdit, setWarmup] = useState<boolean>()
  const [doubt, setDoubt] = useState<{ bestKg: number; probablyKg?: number; typedKg: number } | null>(null)
  const field = 'min-h-11 w-24 rounded-control border border-line-strong bg-surface px-3 text-body tnum'

  // An untouched field follows incoming corrections while the editor stays open.
  const recordedLoad = set.kg === undefined ? '' : String(entryLoad(set.kg, unit))
  const load = loadEdit ?? recordedLoad
  const reps = countEdit ?? String(set.reps)
  const effort = effortEdit ?? String(set.rpe ?? '')
  const warmup = warmupEdit ?? Boolean(set.warmup)
  const count = Number(reps), rpe = effort.trim() === '' ? null : Number(effort.replace(',', '.'))
  const valid = /^\d+$/.test(reps.trim()) && count <= maxCountFor(exerciseId)
  const validEffort = rpe === null || (Number.isInteger(rpe * 2) && rpe >= 1 && rpe <= 10)
  const entered = load.trim().replace(',', '.')
  const typed = entered === '' ? null : /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(entered) ? toKg(Number(entered), unit) : NaN
  const loadChanged = loadEdit !== undefined && (entered === '' || recordedLoad === '' ? entered !== recordedLoad : Number(entered) !== Number(recordedLoad))
  const exercise = GYM_EXERCISE_BY_ID[exerciseId]
  const location = state.gym?.locations.find((place) => place.id === session.locationId)
  const showLoad = canEnterLoad(exercise, location, set.kg)
  const oldBandLoad = usesBandResistance(exercise) && set.kg !== undefined
  // A loaded lift cannot be corrected to no weight: that would read as a 0 kg set.
  const loadOk = !loadChanged || (typed === null ? allowsUnloaded(exercise)
    : Number.isFinite(typed) && (typed > 0 || (typed === 0 && recordsZeroLoad(exercise))) && typed < 1000)
  const changes: GymSetCorrection = {}
  if (loadChanged) changes.kg = typed
  if (count !== set.reps) changes.reps = count
  if (rpe !== (set.rpe ?? null)) changes.rpe = rpe
  if (warmup !== Boolean(set.warmup)) changes.warmup = warmup

  if (doubt) {
    const shown = (kg: number) => formatLoad(kg, unit)
    return (
      <div className="space-y-2 rounded-control bg-raised p-3">
        <p className="text-footnote text-ink2">
          Did you mean {doubt.probablyKg !== undefined ? shown(doubt.probablyKg) : 'a lighter load'}? {shown(doubt.typedKg)} is well above
          your best of {shown(doubt.bestKg)} on this lift.
        </p>
        <div className="flex flex-wrap gap-2">
          {doubt.probablyKg !== undefined ? <Button onClick={() => onSave({ ...changes, kg: doubt.probablyKg })}>Use {shown(doubt.probablyKg)}</Button> : null}
          <Button variant="secondary" onClick={() => onSave({ ...changes, kg: doubt.typedKg })}>
            Keep {shown(doubt.typedKg)}
          </Button>
          <Button variant="ghost" onClick={() => setDoubt(null)}>
            Edit again
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-end gap-2 py-1">
      {showLoad && <label className="text-caption text-ink3">
        {exercise?.assisted ? 'Assistance' : 'Load'} ({unit})
        <input className={`${field} mt-0.5 block`} inputMode="decimal" value={load} aria-invalid={!loadOk} onChange={(e) => setLoad(e.target.value)} placeholder={recordsZeroLoad(exercise) ? 'Unknown' : allowsUnloaded(exercise) ? 'Bodyweight' : 'Weight'} />
      </label>}
      {oldBandLoad && <label className="flex w-full items-center gap-2 text-caption text-ink2">
        <input type="checkbox" checked={loadEdit === ''} onChange={(event) => setLoad(event.target.checked ? '' : undefined)} />
        Remove the old weight entry ({formatLoad(set.kg, unit)}). Your band target uses reps.
      </label>}
      <label className="text-caption text-ink3">
        <span className="capitalize">{countUnit(exercise, set)}</span>{countUnit(exercise, set) === 'trips' ? ` of ${exercise!.distanceM} m` : ''}
        <input className={`${field} mt-0.5 block`} inputMode="numeric" value={reps} aria-invalid={!valid} onChange={(e) => setReps(e.target.value)} />
      </label>
      <label className="text-caption text-ink3">Effort (RPE)
        <input className={`${field} mt-0.5 block`} inputMode="decimal" value={effort} placeholder="Unrecorded" aria-invalid={!validEffort} onChange={(e) => setEffort(e.target.value)} />
      </label>
      <label className="flex min-h-11 items-center gap-2 text-footnote text-ink2">
        <input type="checkbox" checked={warmup} onChange={(e) => setWarmup(e.target.checked)} />Warm-up set
      </label>
      {!valid && <p className="w-full text-caption text-danger-text">Enter a whole count from 0 to {maxCountFor(exerciseId)}.</p>}
      {!validEffort && <p className="w-full text-caption text-danger-text">Enter an effort from 1 to 10 in whole or half steps, or leave it blank.</p>}
      {!loadOk && <p className="w-full text-caption text-danger-text">{recordsZeroLoad(exercise) ? 'Enter a load of zero or more, or leave the setting blank.' : 'Enter a valid weight for this lift.'}</p>}
      <Button
        disabled={!valid || !loadOk || !validEffort || !Object.keys(changes).length}
        onClick={() => {
          if (!loadChanged || typed === null || exercise?.assisted) return onSave(changes)
          const d = doubtedLoad(state.gym?.sessions ?? [], exerciseId, typed, session.id, session.locationId, session)
          if (d) setDoubt({ ...d, typedKg: typed })
          else onSave(changes)
        }}
      >
        Save
      </Button>
      <Button variant="ghost" onClick={onDone}>
        Cancel
      </Button>
    </div>
  )
}

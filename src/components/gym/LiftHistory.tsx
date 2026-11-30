import { useMemo, useState } from 'react'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { useStore } from '../../lib/store'
import { ExerciseHistory } from './ExerciseHistory'
import { SessionDetail } from './SessionDetail'
import { Sheet } from '../ds'
import { performedSetVisits } from '../../lib/gym/performedVisits'

export function LiftHistory() {
  const { state } = useStore()
  const sessions = state.gym?.sessions
  const exercises = useMemo(() => {
    const latest = new Map<string, number>()
    for (const session of [...(sessions ?? [])].sort((a, b) => b.startedAt - a.startedAt)) {
      for (const id of new Set(session.exercises.map((log) => log.exerciseId))) {
        if (!GYM_EXERCISE_BY_ID[id]) continue
        for (const visit of performedSetVisits(session, id)) {
          if (visit.sets.some((set) => !set.warmup && set.reps > 0)) latest.set(id, Math.max(latest.get(id) ?? -Infinity, visit.at))
        }
      }
    }
    return [...latest.keys()].sort((a, b) => latest.get(b)! - latest.get(a)!)
  }, [sessions])
  const [picked, setPicked] = useState<string>()
  const [review, setReview] = useState<{ sessionId: string; exerciseId: string; at: number }>()
  const visit = sessions?.find((s) => s.id === review?.sessionId)
  const selected = picked && exercises.includes(picked) ? picked : exercises[0]

  return (
    <section id="lift-history" aria-labelledby="lift-history-title" className="scroll-mt-5 space-y-4 rounded-card border border-line bg-surface p-4">
      <h2 id="lift-history-title" className="font-display text-title3 font-semibold text-ink">Lift history</h2>
      {selected ? <>
        <label className="block text-caption font-medium text-ink2">Exercise
          <select value={selected} onChange={(event) => setPicked(event.target.value)}
            className="mt-1 block min-h-11 w-full rounded-control border border-line bg-raised px-3 text-body text-ink">
            {exercises.map((id) => <option key={id} value={id}>{GYM_EXERCISE_BY_ID[id].name}</option>)}
          </select>
        </label>
        <ExerciseHistory key={selected} exerciseId={selected} embedded onOpenSession={(sessionId, at) => setReview({ sessionId, exerciseId: selected, at })} />
      </> : <p className="text-footnote text-ink2">Log a working set in a gym workout to start your lift history.</p>}
      <Sheet open={Boolean(visit)} onClose={() => setReview(undefined)} label="Review lift">
        {visit && review && <SessionDetail key={`${visit.id}/${review.at}`} session={visit} exerciseId={review.exerciseId} reviewedAt={review.at} onClose={() => setReview(undefined)} />}
      </Sheet>
    </section>
  )
}

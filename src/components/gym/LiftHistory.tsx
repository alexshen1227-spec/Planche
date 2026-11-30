import { useMemo, useState } from 'react'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { useStore } from '../../lib/store'
import { ExerciseHistory } from './ExerciseHistory'

export function LiftHistory() {
  const { state } = useStore()
  const sessions = state.gym?.sessions
  const exercises = useMemo(() => {
    const ids = new Set<string>()
    for (const visit of [...(sessions ?? [])].sort((a, b) => b.startedAt - a.startedAt)) {
      for (const log of visit.exercises) {
        if (GYM_EXERCISE_BY_ID[log.exerciseId] && log.sets.some((s) => !s.warmup && s.reps > 0)) ids.add(log.exerciseId)
      }
    }
    return [...ids]
  }, [sessions])
  const [picked, setPicked] = useState<string>()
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
        <ExerciseHistory key={selected} exerciseId={selected} embedded />
      </> : <p className="text-footnote text-ink2">Log a working set in a gym workout to start your lift history.</p>}
    </section>
  )
}

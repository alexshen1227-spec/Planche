import { useEffect, useReducer } from 'react'
import type { WorkoutRequest } from '../../types'
import { OVERNIGHT_WINDOW_MS, type SavedWorkout } from '../../lib/plan/savedWorkout'
import type { GymEntry } from '../../lib/plan/screens'
import { PartialWorkout } from '../gym/PartialWorkout'
import { PartialSkillWorkout } from './PartialSkillWorkout'

export function OvernightWorkout({ saved, startWorkout, onStartGym }: {
  saved: SavedWorkout
  startWorkout: (request: WorkoutRequest) => void
  onStartGym: (entry: GymEntry) => void
}) {
  const expiresAt = saved.session.endedAt + OVERNIGHT_WINDOW_MS
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    const timer = window.setTimeout(refresh, Math.max(0, expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [expiresAt])
  if (Date.now() >= expiresAt) return null
  return <section className="mt-4 rounded-inner border border-line bg-raised p-3" aria-label="Last night’s saved workout">
    <h3 className="mb-1 text-caption font-semibold text-ink2">Last night’s saved workout</h3>
    {saved.kind === 'skill' ? <PartialSkillWorkout session={saved.session} startWorkout={startWorkout} />
      : <PartialWorkout session={saved.session} onContinue={() => onStartGym({ resumeSessionId: saved.session.id })} />}
  </section>
}

import { useState } from 'react'
import type { Session, WorkoutRequest } from '../../types'
import { countsSkillDay, skillPlanVersion } from '../../lib/skillSession'
import { useStore } from '../../lib/store'
import { endTheDay } from '../../lib/plan/nextBlock'
import { dayKey } from '../../lib/time'
import { EXERCISE_BY_ID } from '../../data/exercises'
import { Button } from '../ds'

export function PartialSkillWorkout({ session, startWorkout, routineOnly }: {
  session: Session; startWorkout: (request: WorkoutRequest) => void; routineOnly?: boolean
}) {
  const { dispatch, state } = useStore()
  const [choice, setChoice] = useState<{ id: string; place: string }>()
  const remaining = session.remaining
  if (!remaining) return null
  const places = state.gym?.locations ?? []
  const personal = remaining.blocks.some((b) => b.userPlanned)
  const preferred = choice?.id === session.id ? choice.place : remaining.placeId
  const placeId = places.find((p) => p.id === preferred)?.id ?? state.gym?.activeLocationId
  const rounds = remaining.blocks.reduce((count, b) => count + b.sets, 0)
  const savedDay = dayKey(session.endedAt)
  return (
    <div>
      <p className="text-body font-semibold text-ink">{session.workoutName}</p>
      <p className="mt-1 text-footnote text-ink2">
        {countsSkillDay(session) ? `${session.sets.length} ${session.sets.length === 1 ? 'round' : 'rounds'} saved.` : 'Warm-up saved. Your working rounds are still ahead.'}
        {' '}{rounds} {rounds === 1 ? 'round' : 'rounds'} left, starting with {EXERCISE_BY_ID[remaining.blocks[0].exerciseId].name}.
      </p>
      {personal && places.length > 1 && <label className="mt-3 block text-footnote font-semibold text-ink2">
        Continue at
        <select className="mt-1 block min-h-11 w-full rounded-control border border-line bg-raised px-3 text-body text-ink"
          value={placeId} onChange={(e) => setChoice({ id: session.id, place: e.target.value })}>
          {places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>}
      <div className="mt-3 flex flex-wrap items-center gap-x-3">
        <Button onClick={() => startWorkout({ source: session.workoutKind, resumeSessionId: session.id, ...(personal ? { placeId } : {}) })}>Continue skill workout</Button>
        <button onClick={() => {
          dispatch({ type: 'REVISE_SKILL_REMAINDER', sessionId: session.id, from: skillPlanVersion(session), expectedEpoch: state.epoch, skipped: rounds })
          if (!routineOnly && savedDay === dayKey(Date.now())) endTheDay()
        }} className="min-h-11 px-1 text-footnote font-medium text-accent-text">{routineOnly ? 'Close this workout' : savedDay === dayKey(Date.now()) ? 'End the day here' : 'End last night’s workout here'}</button>
      </div>
    </div>
  )
}

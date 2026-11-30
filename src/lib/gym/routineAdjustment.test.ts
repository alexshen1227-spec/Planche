import { expect, it } from 'vitest'
import { weekForChoice } from '../plan/currentWeek'
import { gymPreset, steerInput } from '../plan/screens'
import { GYM_PLACE, makeAthlete } from '../plan/wholeAthleteLoop'
import { reducer } from '../store'
import { bodyweightCapacity } from './bodyweight'
import { buildGymSession } from './builder'
import { draftItemFromPlan, resumePartial, sessionFromDraft, type GymDraft } from './draft'
import { sanitizeGym } from './state'
import { adjustVisit } from './visitAdjustment'
import type { GymRoutine } from './types'

it('keeps the named routine and its actual lifted set through a busy-station pivot and a partial save', () => {
  const at = new Date(2027, 0, 4, 15).getTime()
  const goals = { strength: 4, physique: 4, skills: 0, power: 0, endurance: 0 }
  const routine: GymRoutine = { id: 'school', name: 'After-school back', focus: 'pull', updatedAt: at,
    anchors: ['lat-pulldown', 'seated-high-cable-row', 'hammer-curl'] }
  const state = reducer(makeAthlete({ skills: [], birthYear: 2011, active: 'gym', prefs: { goals } }),
    { type: 'GYM', op: { op: 'saveRoutine', routine } })
  const limits = gymPreset(weekForChoice(state, { kind: 'gym', gymFocus: 'pull', routineId: routine.id, minutes: 55, placeId: GYM_PLACE.id }, at).days[0].plan.gym!)
  const options = { location: GYM_PLACE, sessions: [], ratings: {}, youth: true, capacity: bodyweightCapacity(state, at), goals,
    focus: routine.focus, anchors: routine.anchors }
  const built = buildGymSession({ ...options, ...limits, ...steerInput(limits), now: at })
  expect(built.items.map((it) => it.exerciseId)).toEqual(expect.arrayContaining(routine.anchors))
  const draft: GymDraft = { id: 'visit', name: built.name, routine: limits.routine, locationId: GYM_PLACE.id, startedAt: at,
    items: built.items.map((it) => draftItemFromPlan(it, GYM_PLACE, [])) }
  const original = draft.items.find((it) => it.exerciseId === 'seated-high-cable-row')!
  const done = { ...original.sets[0], done: true, reps: 6, load: 18, rpe: 7, at: at + 180_000 }
  original.sets[0] = done
  const adjusted = adjustVisit(draft, options, ['cable'], 15, at + 185_000)
  expect(adjusted.seconds).toBeLessThanOrEqual(15 * 60)
  const replacement = adjusted.draft.items.find((it) => it.swappedFrom === original.exerciseId)!
  expect(replacement.sets.some((s) => !s.done)).toBe(true)
  expect(adjusted.draft.items.find((it) => it.exerciseId === original.exerciseId)?.sets).toEqual([done])
  expect(draft.unavailableEquipment).toBeUndefined()
  const saved = sessionFromDraft(adjusted.draft, at + 190_000)
  const restored = sanitizeGym({ ...state.gym!, sessions: [saved] })!
  expect(restored.sessions[0].exercises).toHaveLength(1)
  expect(restored.sessions[0].exercises[0]).toMatchObject({ exerciseId: original.exerciseId, sets: [{ kg: 18, reps: 6, rpe: 7, at: done.at }] })
  const resumed = resumePartial(restored.sessions[0], [], GYM_PLACE, at + 200_000)!
  expect(resumed).toMatchObject({ name: routine.name, routine: limits.routine, unavailableEquipment: ['cable'] })
  expect(resumed.items.some((it) => it.exerciseId === replacement.exerciseId && it.swappedFrom === original.exerciseId)).toBe(true)
  expect(restored.locations.find((l) => l.id === GYM_PLACE.id)?.equipment).toContain('cable')
})

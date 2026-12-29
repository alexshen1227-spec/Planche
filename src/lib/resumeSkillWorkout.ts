import type { AppState, CheckIn, Workout, WorkoutRequest } from '../types'
import { estimateMinutes, finalizeWorkoutWithPlan, hasEquipmentFor, isPainSafe, restrictTemplate } from '../data/workouts'
import { stepForKeyExercise } from '../data/progressions'
import { hereKit, skillWorkoutSurface } from './plan/trainingPlace'
import { defaultSurface } from '../data/equipment'
import { rebaseSurfaceHolds } from './skillSurface'
import { readTodayChoice } from './plan/todayChoice'
import { latestSkillPartial, resumableBlock, resumableRoutine, skillPlanVersion } from './skillSession'
import { conservative } from './gym/draft'

export const isMaximumRound = (block: Workout['blocks'][number]) => block.role === 'attempt' || block.retest === true

/** Start, or recheck, the actual remaining rounds using the equipment and readiness available now. */
export function resumeSkillWorkout(state: AppState, id: string, checkIn?: CheckIn, now = Date.now(), pickedPlace?: string) {
  const latest = latestSkillPartial(state.sessions, now, state.gym?.sessions)
  const session = latest?.id === id ? latest : state.sessions.find((s) => s.id === id && resumableRoutine(s, now))
  const left = session?.remaining
  if (!left || !session || session.id !== id) return undefined
  // Personal sessions can have their own venue independent of the Today card.
  const personal = left.blocks.some((block) => block.userPlanned)
  const preferred = personal ? pickedPlace ?? left.placeId : undefined
  const placeId = state.gym?.locations.some((p) => p.id === preferred) ? preferred
    : readTodayChoice(now).placeId ?? left.placeId ?? state.gym?.activeLocationId
  const location = state.gym?.locations.find((place) => place.id === placeId)
  const kit = location ? hereKit(state, location) : state.profile.equipment
  const youth = conservative(state.profile, now)
  const practice = youth ? left.blocks.filter((b) => !isMaximumRound(b)) : left.blocks
  const maximumOnly = practice.length !== left.blocks.length && !practice.some(resumableBlock)
  const originalHold = (maximumOnly || session.workoutKind === 'test') && left.blocks.find((b) => b.section === 'main')
  const step = originalHold && stepForKeyExercise(originalHold.exerciseId)
  const request: WorkoutRequest = { source: maximumOnly ? 'test' : session.workoutKind, resumeSessionId: id, skills: left.skills,
    ...(left.routineCamera && session.workoutKind === 'template' ? { routineCamera: left.routineCamera } : {}),
    ...(step ? { stepId: step.id } : {}),
    kit, ...(location ? { placeId: location.id } : {}), ...(left.focus ? { focus: left.focus } : {}) }
  const samePlace = placeId === left.placeId
  // Older remainders did not record an explicit choice. Only a log from their actual
  // venue supplies one; an unlabelled set stays unlabelled.
  const priorSurface = left.surface ?? session.sets.slice().reverse().find((s) => s.surface && (s.placeId ?? session.placeId) === left.placeId)?.surface
  const surface = samePlace && priorSurface ? defaultSurface(kit, priorSurface) : skillWorkoutSurface(state, request, now)
  if (priorSurface) request.surface = surface
  const current = finalizeWorkoutWithPlan(state, request, checkIn, now)
  const restrictedTest = session.workoutKind === 'test' && current.workout.kind !== 'test'
  const recovery = isPainSafe(current.workout)
  if ((recovery && !left.recovery) || restrictedTest || maximumOnly) {
    const workout = { ...current.workout, request, adjustments: [...(current.workout.adjustments ?? []),
      youth && current.workout.id.startsWith('form-check-') ? 'Your earlier sets are saved. Today’s form check uses a comfortable working hold.'
        : 'Your saved session stays in history. Today’s check-in calls for a separate, lighter workout.'] }
    return { workout, plan: current.plan }
  }
  const allowed = (b: Workout['blocks'][number]) => hasEquipmentFor(b.exerciseId, kit) &&
    (!recovery || current.workout.blocks.some((safe) => safe.exerciseId === b.exerciseId && safe.section === b.section))
  // Old automatic sessions can still carry an unperformed max re-test. Keep the other prescribed rounds.
  const blocks = practice.filter(allowed)
  if (!blocks.some(resumableBlock)) return undefined
  const deferred = practice.filter((b) => !allowed(b))
  const gymAfter = left.gymAfter?.personal && location ? { ...left.gymAfter, placeId: location.id } : left.gymAfter
  const preset = { ...request, ...(gymAfter ? { gymAfter } : {}) }
  const minutes = estimateMinutes(blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach)
  const saved: Workout = { id: (left.recovery ? 'pain-safe-recovery-continue-' : 'continue-') + id, name: session.workoutName, kind: session.workoutKind,
    focus: 'Continue the rounds left in your saved workout.', minutes, blocks, request: preset,
    skills: left.skills, lineup: left.lineup, strategy: session.strategy, baseTargetSec: session.baseTargetSec,
    continuation: { id, endedAt: session.endedAt, version: skillPlanVersion(session) }, ...(deferred.length ? { deferredBlocks: deferred } : {}) }
  const adjusted = priorSurface && priorSurface !== surface ? rebaseSurfaceHolds(saved, current.workout) : saved
  const workout = recovery ? adjusted : restrictTemplate(adjusted, current.plan)
  const adjustments = ['Your earlier sets are saved. These rounds continue the same session.']
  if (deferred.length) adjustments.push('Rounds that need different equipment or load an area you are resting stay in your saved workout.')
  return { workout: { ...workout, adjustments }, plan: current.plan }
}

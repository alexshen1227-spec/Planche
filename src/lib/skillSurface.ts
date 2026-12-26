import type { Block, Workout } from '../types'
import { EXERCISE_BY_ID } from '../data/exercises'
import { isSurfaceAware } from '../data/equipment'
import { isPainSafe } from '../data/workouts'

/** A change of hand support can change the hold or the easier shape the coach
 * recommends. Keep completed rounds, their order, and any reduced dose on a continuation. */
export function rebaseSurfaceHolds(workout: Workout, fresh: Workout, index = 0, startedBlock = false): Workout {
  if (isPainSafe(workout) || isPainSafe(fresh) || workout.kind === 'template') return workout
  const formCheck = fresh.id.startsWith('form-check-') || fresh.id.startsWith('micro-easy-')
  const blocks = workout.blocks.map((block, i): Block => {
    if (i < index || block.section !== 'main' || block.target.kind !== 'hold' ||
        !isSurfaceAware(EXERCISE_BY_ID[block.exerciseId]) || !['skill', 'backoff', 'bridge', 'attempt'].includes(block.role ?? '')) return block
    let comparable = fresh.blocks.find((b) => b.section === block.section && b.role === block.role &&
      b.exerciseId === block.exerciseId && Boolean(b.retest) === Boolean(block.retest))
    // A shape available on one support may still need the previous shape on the other.
    // The pre-set screen shows the replacement before the athlete starts the timer.
    if (!comparable && (!startedBlock || i > index)) {
      comparable = fresh.blocks.find((b) => b.section === 'main' && b.role === 'skill' && isSurfaceAware(EXERCISE_BY_ID[b.exerciseId]) &&
        (b.skill ?? fresh.skills?.[0]) === (block.skill ?? workout.skills?.[0]))
    }
    if (!comparable || comparable.target.kind !== 'hold') return block
    const sec = workout.continuation ? Math.min(block.target.sec, comparable.target.sec) : comparable.target.sec
    const changedShape = comparable.exerciseId !== block.exerciseId
    return { ...block, exerciseId: comparable.exerciseId, role: comparable.role, target: { kind: 'hold', sec },
      ...(changedShape ? { sets: Math.min(block.sets, comparable.sets), retest: undefined } : {}),
      firstSide: workout.continuation || (startedBlock && i === index) ? block.firstSide : comparable.firstSide,
      note: sec === comparable.target.sec ? comparable.note : 'Continue at the saved, shorter target. Come down sooner if the shape changes.' }
  })
  return { ...workout, blocks, ...(formCheck ? { focus: fresh.focus, name: fresh.name } : {}),
    ...(!workout.continuation ? { baseTargetSec: fresh.baseTargetSec, skillMeta: fresh.skillMeta } : {}) }
}

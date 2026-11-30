import { describe, expect, it } from 'vitest'
import { GYM_EXERCISE_BY_ID } from '../../data/gym/exercises'
import { addDays } from '../time'
import { liftTrend, useStallVariation } from './progression'
import type { GymSession } from './types'

const now = new Date(2027, 0, 20, 15).getTime()
function visit(day: number, reps: number[], target: number, rpe: number, exerciseId = 'pull-up'): GymSession {
  const at = addDays(now, -day)
  return { id: `${day}-${exerciseId}`, locationId: 'gym', startedAt: at - 60_000, endedAt: at, name: 'Pull',
    exercises: [{ exerciseId, repRange: [target, target], plannedWorkingSets: reps.length, targetRpe: 7,
      sets: reps.map((n) => ({ at, reps: n, rpe })) }] }
}

describe('fixed-dose unassisted practice', () => {
  it.each(['pull-up', 'push-up'])('recognises more completed work as %s is distributed across more sets', (id) => {
    const history = [[4, 4], [3, 3, 3], [4, 4, 4], [3, 3, 3, 3]]
      .map((reps, i) => visit(18 - i * 3, reps, reps[0], 7, id))
    expect(liftTrend(history, id, now).status).toBe('progressing')
    expect(useStallVariation(history, GYM_EXERCISE_BY_ID[id], now)).toBe(false)
    const partial = visit(2, [2], 4, 9, id)
    partial.exercises[0].plannedWorkingSets = 4
    expect(liftTrend([...history, partial], id, now)).toEqual(liftTrend(history, id, now))
  })

  it('allows a true plateau to rotate, then samples strict work after two completed alternative days', () => {
    const pull = GYM_EXERCISE_BY_ID['pull-up']
    const stalled = [18, 15, 12, 9].map((day) => visit(day, [3, 3, 2], 4, 9))
    expect(liftTrend(stalled, pull.id, now).status).toBe('stalled')
    expect(useStallVariation(stalled, pull, now)).toBe(true)
    const warm = visit(5, [8, 8], 8, 7, 'lat-pulldown')
    warm.exercises[0].sets.forEach((s) => { s.warmup = true })
    const practice = [...stalled, warm, visit(4, [0], 8, 7, 'lat-pulldown'), visit(3, [8, 8], 8, 7, 'lat-pulldown')]
    expect(useStallVariation([...practice, visit(3, [8], 8, 7, 'lat-pulldown'), visit(-1, [8], 8, 7, 'lat-pulldown')], pull, now)).toBe(true)
    expect(useStallVariation([...practice, visit(1, [8], 8, 7, 'lat-pulldown')], pull, now)).toBe(false)
    expect(useStallVariation([...practice, visit(1, [2, 2, 2], 2, 7)], pull, now)).toBe(false)
  })
})

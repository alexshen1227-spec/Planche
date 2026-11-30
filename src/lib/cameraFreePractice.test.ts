import { describe, expect, it } from 'vitest'
import { STEP_BY_ID } from '../data/progressions'
import type { Session, SetLog, StepId } from '../types'
import { barMet, cameraFreePractice, qualifyingProgress } from './progression'
import { addDays } from './time'

const now = new Date(2026, 10, 29, 12).getTime()
const clean = { rating: 'clean', confirmed: true } as const

function session(at: number, values: number[], step: StepId = 'foundations', set: Partial<SetLog> = {}): Session {
  const sets: SetLog[] = values.map((value, i) => ({ exerciseId: STEP_BY_ID[step].keyExerciseId, at: at + i * 60_000,
    kind: 'hold', section: 'main', target: STEP_BY_ID[step].unlockSec, value, ...set }))
  return { id: String(at), startedAt: at, endedAt: at + values.length * 60_000, workoutName: 'Skill practice',
    workoutKind: 'auto', stepId: step, sets }
}

describe('a camera-free practice record and its separate self-check', () => {
  it('shows all 59 logged holds and the 38s best, and only readiness changes when a person rates two different days', () => {
    const sessions = Array.from({ length: 18 }, (_, i) => session(addDays(now, -36 + i * 2), i < 5 ? [19, 21, 30, 38] : [28, 30, 31]))
    expect(cameraFreePractice({ sessions }, 'foundations', now)).toEqual({ sets: 59, best: 38, days: 0, needed: 2 })
    expect(qualifyingProgress({ sessions }, 'foundations').value).toBe(0)
    sessions[16].sets[1].form = clean
    sessions[16].sets[2].form = clean
    expect(cameraFreePractice({ sessions }, 'foundations', now)?.days).toBe(1)
    sessions[17].sets[2].form = clean
    expect(cameraFreePractice({ sessions }, 'foundations', now)).toEqual({ sets: 59, best: 38, days: 2, needed: 2 })
    expect(qualifyingProgress({ sessions }, 'foundations').value).toBe(0)
    expect(barMet({ sessions }, 'foundations')).toBe(false)
  })

  it('does not turn a midnight split, an old hold, camera evidence or a mistimed or assisted set into extra self-check days', () => {
    const late = new Date(2026, 10, 25, 23, 55).getTime()
    const sessions = [session(late, [31], 'foundations', { form: clean }), session(late + 10 * 60_000, [30], 'foundations', { form: clean }),
      session(addDays(now, -43), [40], 'foundations', { form: clean }),
      session(addDays(now, -4), [40], 'foundations', { form: clean, endReason: 'interruption' }),
      session(addDays(now, -5), [40], 'foundations', { form: clean, assist: 'band' }),
      session(addDays(now, -6), [40], 'foundations', { form: clean, timing: { method: 'video' } }),
      session(addDays(now, -7), [40], 'foundations', { form: clean, clipKey: 'film' }),
      session(addDays(now, -8), [28], 'foundations', { form: clean }),
      session(addDays(now, -9), [33], 'foundations', { form: { rating: 'slipped', confirmed: true } }),
      { ...session(addDays(now, -10), [32], 'foundations', { form: clean }), checkIn: { joints: 'pain' as const, energy: 'ok' as const, at: addDays(now, -10) } }]
    expect(cameraFreePractice({ sessions }, 'foundations', now)).toEqual({ sets: 5, best: 33, days: 1, needed: 2 })
  })

  it('requires a rated hold at the standard on both sides on each practice day for a unilateral step', () => {
    const flag = 'flag-tuck'
    const time = STEP_BY_ID[flag].unlockSec
    const sessions = [-9, -6, -3].map((d) => session(addDays(now, d), [time, time], flag, { form: clean, side: 'left' }))
    sessions[1].sets[1].side = 'right'
    sessions[2].sets[1].side = 'right'
    sessions[2].sets[1].value = time - 1
    expect(cameraFreePractice({ sessions }, flag, now)).toMatchObject({ sets: 6, days: 1 })
    sessions[2].sets[1].value = time
    expect(cameraFreePractice({ sessions }, flag, now)?.days).toBe(2)
    expect(barMet({ sessions }, flag)).toBe(false)
  })
})

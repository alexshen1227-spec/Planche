import { describe, expect, it } from 'vitest'
import type { AppState, Session, SetLog, StepId, TrainingSurface } from '../types'
import { STEPS, STEP_BY_ID } from '../data/progressions'
import { finalizeWorkoutWithPlan } from '../data/workouts'
import { ASSESSMENT_ITEMS, ASSESSMENT_BY_ID, placeFromAssessment, type AssessmentItemId } from './assessment'
import { capacityOn, bridgeStatus, earlyPromotionEarned } from './bridge'
import { placeSkill, placementRecord } from './placement'
import { makeAthlete } from './plan/wholeAthleteLoop'
import { barMet, bestHoldPractice, cameraFreePractice, capacityTimerBest, qualifyingProgress, recentSideCapacity } from './progression'
import { reducer } from './store'
import { addDays } from './time'

const now = new Date(2026, 10, 29, 12).getTime()
const one = STEP_BY_ID.oneleg.keyExerciseId
const base = (step: StepId = 'oneleg') => makeAthlete({ skills: ['planche'], steps: { planche: step }, kit: ['floor'], birthYear: 2010, active: 'home' })
const generate = (state: AppState, minutes = 35, when = now) => finalizeWorkoutWithPlan(state, { source: 'auto', skills: ['planche'], minutes, kit: ['floor'] }, undefined, when)
function save(s: AppState, ago: number, rounds: [NonNullable<SetLog['side']>, number][], extras: Partial<SetLog> = {}, kind: Session['workoutKind'] = 'auto') {
  const at = addDays(now, -ago)
  const sets = rounds.map(([side, value], i): SetLog => ({ exerciseId: one, side, value, target: 4, surface: 'floor', kind: 'hold',
    section: 'main', at: at + (i + 1) * 40_000, endReason: 'effort', rpe: 8, ...extras }))
  return reducer(s, { type: 'SAVE_SESSION', session: { id: `visit-${ago}-${sets[0].exerciseId}`, startedAt: at, endedAt: at + 300_000,
    workoutName: 'Planche practice', workoutKind: kind, stepId: s.stepId, sets, completion: 'partial',
    remaining: { blocks: [{ exerciseId: one, role: 'skill', section: 'main', sets: 2, target: { kind: 'hold', sec: 4 }, restSec: 120 }] } } })
}
const left = () => save(base(), 12, [['left', 14], ['left', 13]])
const rightRounds: ['right', number][] = [['right', 2], ['right', 1.6]]

describe('advanced planche trained on separate sides and days', () => {
  const checked = (value: number): SetLog['form'] => ({ rating: 'clean', confirmed: true, flightConfirmed: true, variantConfirmed: true,
    auto: { issues: [], heldIssues: [], confidence: 0.95, cleanSeconds: value, cleanRatio: 1 } })

  it.each(['floor', 'parallettes', undefined] as const)('requires the second verified side on the same hand support (%s)', (surface) => {
    const leftFloor = save(base(), 8, [['left', 12.2]], { form: checked(12.2), surface })
    const other = surface === 'parallettes' ? 'floor' : 'parallettes'
    const split = save(leftFloor, 4, [['right', 13]], { form: checked(13), surface: other })
    expect(split.stepId).toBe('oneleg')
    expect(qualifyingProgress(split, 'oneleg').value).toBe(0)
    expect(barMet(split, 'oneleg')).toBe(false)
    expect(bestHoldPractice(split, 'oneleg')).toBeUndefined()
    const nextShape = save(split, 3, [['left', 5]], { exerciseId: 'straddle-planche', side: undefined, form: checked(5), surface: 'floor' })
    expect(earlyPromotionEarned(nextShape, 'oneleg')).toBe(false)
    const paired = save(split, 2, [['right', 12.1]], { form: checked(12.1), surface })
    expect(paired.stepId).toBe('straddle')
    expect(qualifyingProgress(paired, 'oneleg')).toMatchObject({ left: 12.2, right: 12.1, value: 12.1 })
  })

  it('keeps a camera-free left and right on different supports out of the two-sided readiness check', () => {
    const s = save(base(), 4, [['left', 13], ['right', 13]], { form: { rating: 'clean', confirmed: true } })
    const split = { ...s, sessions: s.sessions.map((session) => ({ ...session, sets: session.sets.map((set) =>
      set.side === 'right' ? { ...set, surface: 'parallettes' as const } : set) })) }
    expect(cameraFreePractice(split, 'oneleg', now)).toMatchObject({ sets: 2, days: 0 })
    expect(cameraFreePractice(s, 'oneleg', now)?.days).toBe(1)
  })

  it('starts with the weaker side of the actual support on ordinary visits', () => {
    const floor = save(base(), 8, [['left', 3], ['right', 10], ['left', 3], ['right', 11], ['left', 3], ['right', 10]])
    const both = save(floor, 4, [['left', 10], ['right', 3], ['left', 11], ['right', 3], ['left', 10], ['right', 3]], { surface: 'parallettes' })
    for (const [surface, side] of [['floor', 'left'], ['parallettes', 'right']] as const) {
      const { workout, plan } = finalizeWorkoutWithPlan(both, { source: 'auto', skills: ['planche'], minutes: 35, kit: ['floor', surface], surface }, undefined, now)
      expect(plan.signals.sideGap?.weakSide).toBe(side)
      expect(workout.blocks.find((b) => b.exerciseId === one && b.role === 'skill')).toMatchObject({ firstSide: side, target: { kind: 'hold', sec: 2 } })
    }
  })

  it('uses another hand support as a cautious start rather than opening advanced bridge attempts', () => {
    const bars = save(base('advtuck'), 6, [['left', 19], ['right', 18]], { exerciseId: STEP_BY_ID.advtuck.keyExerciseId, side: undefined, surface: 'parallettes' })
    expect(bridgeStatus(bars, 'advtuck', now)?.open).toBe(false)
    expect(bridgeStatus({ ...bars, profile: { ...bars.profile, equipment: ['floor', 'parallettes'], preferredSurface: 'parallettes' } }, 'advtuck', now)?.open).toBe(true)
  })
  it('prescribes the same work for the same two sides when the right side was finished on another visit', () => {
    const separate = save(left(), 6, rightRounds)
    const together = save(base(), 6, [['left', 14], ['right', 2], ['left', 13], ['right', 1.6]])
    for (const s of [separate, together]) {
      const { workout, plan } = generate(s)
      expect(capacityOn(s, 'oneleg', now)).toBe(2)
      expect(plan.workingHoldSec).toBe(1)
      expect(workout.blocks.find((b) => b.role === 'skill' && b.exerciseId === one)?.target).toEqual({ kind: 'hold', sec: 1 })
      expect(workout.blocks.some((b) => b.role === 'bridge' && b.exerciseId === 'straddle-planche')).toBe(false)
      expect(barMet(s, 'oneleg')).toBe(false)
    }
    expect(generate(separate).plan.decisions.map((d) => d.text).join(' ')).toContain('left at 14s and the right at 2s')
    expect(bridgeStatus(left(), 'oneleg', now)).toMatchObject({ open: false, currentSec: undefined })
    expect(generate(left()).plan.decisions.some((d) => d.text.includes('Log the right side'))).toBe(true)
  })

  it.each([
    ['a different exercise', { exerciseId: 'one-leg-front-lever' }], ['a different surface', { surface: 'parallettes' }],
    ['an older unspecified surface', { surface: undefined }], ['a band', { assist: 'band' }], ['a spotter', { assist: 'partner' }],
    ['timing trouble', { endReason: 'timing' }], ['an interrupted set', { endReason: 'interruption' }], ['lighter practice', { light: true }],
    ['a warm-up', { section: 'warmup' }], ['a lost shape', { form: { rating: 'broke', confirmed: true } }], ['an unlabelled side', { side: undefined }],
  ] as [string, Partial<SetLog>][])('leaves the second side unmeasured after %s', (_label, extra) => {
    const s = save(left(), 4, [['right', 10], ['right', 12]], extra)
    expect(capacityOn(s, 'oneleg', now)).toBeUndefined()
    expect(generate(s).workout.blocks.some((b) => b.exerciseId === 'straddle-planche' && b.role === 'bridge')).toBe(false)
  })

  it('uses the current surface, filters future and stale evidence and accepts two sides labelled before surfaces were recorded', () => {
    const surfaces: (TrainingSurface | undefined)[] = ['floor', undefined]
    for (const surface of surfaces) {
      const s = save(save(base(), 8, [['left', 9], ['left', 8]], { surface }), 4, [['right', 7], ['right', 6]], { surface })
      expect(bridgeStatus(s, 'oneleg', now)).toMatchObject({ open: true, currentSec: 7 })
      expect(generate(s).workout.blocks.some((b) => b.exerciseId === 'straddle-planche' && b.role === 'bridge')).toBe(true)
      expect(barMet(s, 'oneleg')).toBe(false)
    }
    const old = save(save(base(), 72, [['left', 11]]), 4, [['right', 12]])
    expect(capacityOn(old, 'oneleg', now)).toBeUndefined()
    const bothOld = save(save(base(), 84, [['left', 11]]), 75, [['right', 12]])
    expect(capacityOn(bothOld, 'oneleg', now)).toBeUndefined()
    const future = save(left(), -5, [['right', 12]])
    expect(capacityOn(future, 'oneleg', now)).toBeUndefined()
    const micro = save(left(), 3, [['right', 9]], {}, 'micro')
    expect(capacityOn(micro, 'oneleg', now)).toBeUndefined()
  })

  it('retains a target-call lower bound, distinguishes a zero-effort finish, and believes a repeated decline', () => {
    const high = save(left(), 10, [['right', 9], ['right', 8]])
    const targetDay = save(high, 8, [['right', 3], ['right', 3]], { target: 3, calledAtTarget: true, endReason: 'target' })
    expect(capacityOn(targetDay, 'oneleg', now)).toBe(9)
    const oneLow = save(targetDay, 6, rightRounds)
    const twoLow = save(oneLow, 3, rightRounds)
    expect(capacityOn(twoLow, 'oneleg', now)).toBe(2)
    const missed = save(left(), 4, [['right', 0], ['right', 0]])
    expect(recentSideCapacity(missed, 'oneleg', 'floor', now)).toMatchObject({ left: 14, right: 0, value: 0, paired: true })
    expect(bridgeStatus(missed, 'oneleg', now)?.open).toBe(false)
    expect(generate(missed).plan.workingHoldSec).toBe(1)
  })

  it('does not apply a saved assisted timer record to an unassisted shape', () => {
    const s = save(base('straddle'), 3, [['left', 18]], { exerciseId: 'straddle-planche', assist: 'band', side: undefined })
    const oldCopy = { ...s, prs: { ...s.prs, 'straddle-planche': { value: 18, at: s.sessions.at(-1)!.endedAt } } }
    expect(capacityTimerBest(oldCopy, 'straddle', now)).toBeUndefined()
    expect(capacityOn(oldCopy, 'straddle', now)).toBeUndefined()
    expect(bridgeStatus(oldCopy, 'straddle', now)?.open).toBe(false)
  })
})

const lower = { wrist: 2, pushups: 22, hollow: 35, 'ppp-hold': 32, 'planche-lean': 32, 'frog-stand': 32,
  'tuck-planche': 22, 'adv-tuck-planche': 22, experience: 24 }

describe('the visible assessment and first advanced workout', () => {
  it('puts every displayed timer range on just one side of its unlock, including the summit', () => {
    for (const item of ASSESSMENT_ITEMS.filter((i) => i.ladder)) {
      const bar = STEPS.find((s) => s.keyExerciseId === item.id)!.unlockSec
      for (const option of item.options) {
        if (option.value <= 0) continue
        const digits = option.label.match(/\d+/g)!.map(Number)
        const min = option.label.startsWith('Under ') ? 0 : digits[0]
        const max = option.label.startsWith('Under ') ? digits[0] - 1 : option.label.includes('or more') ? Infinity : digits[1]
        expect((max < bar || min >= bar) && option.value >= min && option.value <= max, `${item.id}: ${option.label}`).toBe(true)
      }
    }
  })

  it.each([['10–11s', 'oneleg'], ['12s or more', 'straddle']] as const)('places an actual %s weaker-side answer and fits a first practice to a zero straddle', (label, expected) => {
    const option = (id: AssessmentItemId, text: string) => ASSESSMENT_BY_ID[id].options.find((o) => o.label === text)!.value
    const answers = { ...lower, 'one-leg-planche': option('one-leg-planche', label), 'straddle-planche': option('straddle-planche', 'Not yet') }
    expect(placeFromAssessment(answers).stepId).toBe(expected)
    expect(placeSkill('planche', answers).stepId).toBe(expected)
    const s = { ...base(expected), assessment: placementRecord('planche', answers, now - 60_000) }
    for (const minutes of [20, 35, 55]) {
      const { workout } = generate(s, minutes)
      const entry = workout.blocks.find((b) => b.exerciseId === 'straddle-planche' && b.section === 'main')
      if (entry) { expect(entry.sets).toBe(1); expect(entry.target).toEqual({ kind: 'hold', sec: 1 }); expect(entry.note).toMatch(/skip/i) }
      expect(workout.blocks.some((b) => b.exerciseId === one && b.section === 'main' && b.sets >= 2)).toBe(true)
      expect(workout.blocks.some((b) => b.exerciseId === 'band-straddle-planche')).toBe(false)
    }
    expect(generate(s).workout.blocks.some((b) => b.exerciseId === 'straddle-planche' && b.section === 'main')).toBe(true)
  })

  it('respects a shorter nonzero straddle and the known lower bound of an old “10s or more” response', () => {
    const old = { ...lower, 'one-leg-planche': 13, 'straddle-planche': 0 }
    expect(placeFromAssessment(old).stepId).toBe('oneleg')
    const answers = { ...old, 'one-leg-planche': 12, 'straddle-planche': ASSESSMENT_BY_ID['straddle-planche'].options.find((o) => o.label === '1–3s')!.value }
    const s = { ...base('straddle'), assessment: placementRecord('planche', answers, now - 60_000) }
    const key = generate(s).workout.blocks.find((b) => b.exerciseId === 'straddle-planche' && b.role === 'skill')!
    expect(key.target).toEqual({ kind: 'hold', sec: 1 })
    expect(key.sets).toBeGreaterThan(1)
  })
})

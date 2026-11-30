import { describe, expect, it } from 'vitest'
import type { AppState, CheckIn, Session, SetLog, SkillId, StepId } from '../types'
import { STEP_BY_ID } from '../data/progressions'
import { finalizeWorkoutWithPlan } from '../data/workouts'
import { qualifyingProgress } from './progression'
import { sessionFromWorkout, startingState } from './skillLoop'
import { remainingSkillWork } from './skillSession'
import { skillView } from './skills'
import { readSignals, unilateralPractice } from './signals'
import { reducer } from './store'
import { addDays } from './time'

const now = new Date(2026, 10, 29, 12).getTime()
const steps = { flag: 'flag-tuck', frontlever: 'fl-oneleg' } as const
const flag = STEP_BY_ID[steps.flag].keyExerciseId
const lever = STEP_BY_ID[steps.frontlever].keyExerciseId
const both = ['left', 'right', 'left', 'right'] as const
const form: SetLog['form'] = { rating: 'clean', confirmed: true, visualReviewPassed: true, flightConfirmed: true,
  armsConfirmed: true, variantConfirmed: true, auto: { issues: [], confidence: 0.95, score: 92, cleanRatio: 1 } }
const placed = startingState({ skills: ['flag', 'frontlever'], steps, equipment: ['floor', 'wall', 'pole', 'pullup-bar'] })
const teen = { ...placed, profile: { ...placed.profile, birthYear: 2010 } }
function log(state: AppState, daysAgo: number, id: string, values: number[], sides: readonly SetLog['side'][] = both, extras: Partial<SetLog> = {}, remainder?: string) {
  const at = addDays(now, -daysAgo)
  const sets: SetLog[] = values.map((value, i) => ({ at: at + (i + 1) * 50_000, exerciseId: id, section: 'main', kind: 'hold',
    value, target: 12, side: sides[i], form, endReason: 'effort', rpe: 7, ...extras }))
  const session: Session = { id: `${id}-${daysAgo}`, startedAt: at, endedAt: at + 500_000, sets, stepId: state.stepId,
    skills: Object.fromEntries(Object.entries(state.tracks ?? {}).map(([skill, t]) => [skill, { stepId: t.stepId }])),
    workoutName: 'Skill practice', workoutKind: 'auto' }
  if (remainder) {
    session.completion = 'partial'
    session.remaining = { blocks: [{ exerciseId: remainder, section: 'main', role: 'skill', sets: 1, target: { kind: 'hold', sec: 5 }, restSec: 60 }] }
  }
  return reducer(state, { type: 'SAVE_SESSION', session })
}
const next = (s: AppState, skill: SkillId, minutes = 30, check?: CheckIn) =>
  finalizeWorkoutWithPlan(s, { source: 'auto', skills: [skill], minutes }, check, now)
const keyBlock = (s: AppState, skill: keyof typeof steps, minutes = 30, check?: CheckIn) =>
  next(s, skill, minutes, check).workout.blocks.find((b) => b.exerciseId === STEP_BY_ID[steps[skill]].keyExerciseId && b.section === 'main')

describe('side-specific practice across saved workouts', () => {
  it('shares twelve equal rounds across four independently planned short visits, even with older paired practice', () => {
    let state = log(teen, 21, flag, [5, 5, 5, 5])
    state = log(state, 40, flag, [6, 6, 6, 6], ['right', 'right', 'right', 'right'])
    const rounds: SetLog['side'][] = []
    for (const [i, daysAgo] of [14, 10, 6, 2].entries()) {
      const at = addDays(now, -daysAgo)
      const generated = finalizeWorkoutWithPlan(state, { source: 'auto', skills: ['flag'], minutes: 35 }, undefined, at)
      const block = generated.workout.blocks.find((b) => b.exerciseId === flag && b.role === 'skill' && b.section === 'main')!
      const first = block.firstSide ?? 'left'
      const other = first === 'left' ? 'right' : 'left'
      expect(first).toBe(i % 2 ? 'right' : 'left')
      expect(block.sets).toBeGreaterThan(3)
      if (i % 2) {
        expect(generated.plan.signals.owedSide).toBe('right')
        expect(generated.plan.decisions.some((d) => d.text.includes('Start on the right'))).toBe(true)
        expect(generated.plan.signals.sideGap).toBeNull()
      }
      const visit = [first, other, first] as const
      rounds.push(...visit)
      state = log(state, daysAgo, flag, [5, 5, 5], visit, { form: undefined }, flag)
    }
    expect(rounds.filter((s) => s === 'right')).toHaveLength(6)
    expect(rounds.filter((s) => s === 'left')).toHaveLength(6)
    expect(keyBlock(state, 'frontlever')?.firstSide).toBeUndefined()
  })

  it('keeps a real weak-side lead for a single extra turn and bounds a growing deficit on the other side', () => {
    const weakRight = log(teen, 11, flag, [10, 4, 10, 4])
    const oneExtra = log(weakRight, 8, flag, [4, 10, 4], ['right', 'left', 'right'])
    expect(unilateralPractice(oneExtra.sessions, now).get(flag)).toMatchObject({ firstSide: 'right', reason: 'gap' })
    const twoExtra = log(oneExtra, 4, flag, [4, 10, 4], ['right', 'left', 'right'])
    expect(unilateralPractice(twoExtra.sessions, now).get(flag)).toMatchObject({ firstSide: 'left', reason: 'rounds', gap: { weakSide: 'right' } })
    const plan = next(twoExtra, 'flag')
    expect(plan.plan.decisions.some((d) => d.text.includes('Start on the left'))).toBe(true)
    expect(plan.workout.blocks.find((b) => b.exerciseId === flag && b.role === 'skill')?.firstSide).toBe('left')
  })

  it('starts opposite sides on the flag and lever, and records the prescribed side', () => {
    const flagWork = log(log(teen, 9, flag, [10, 4, 10, 4]), 7, flag, [10, 4])
    const state = log(flagWork, 4, lever, [3, 8, 3, 8])
    const sides = unilateralPractice(state.sessions, now)
    for (const [skill, side] of [['flag', 'right'], ['frontlever', 'left']] as const) {
      const id = STEP_BY_ID[steps[skill]].keyExerciseId
      expect(sides.get(id)).toMatchObject({ firstSide: side, reason: 'gap' })
      const plan = next(state, skill)
      expect(plan.plan.signals.sideGap).toMatchObject({ exerciseId: id, weakSide: side })
      expect(plan.plan.decisions.some((d) => d.text.includes(`Start on the ${side}`))).toBe(true)
      expect(keyBlock(state, skill)?.firstSide).toBe(side)
      const actual = sessionFromWorkout(state, plan.workout, plan.lineup, now, 'next', () => 5)
      expect(actual.sets.find((s) => s.exerciseId === id && s.section === 'main')?.side).toBe(side)
    }
    expect(readSignals(skillView(state, 'planche'), now).sideGap).toBeNull()
  })

  it('keeps the strong-side mark from a short visit and gives the other side first turn', () => {
    const leftOnly = log(teen, 5, flag, [10], ['left'], {}, flag)
    expect(qualifyingProgress(leftOnly, steps.flag)).toEqual({ left: 10, right: 0, value: 0 })
    expect(keyBlock(leftOnly, 'flag', 15)).toMatchObject({ firstSide: 'right' })
    expect(keyBlock(leftOnly, 'frontlever')?.firstSide).toBeUndefined()
    expect(unilateralPractice(leftOnly.sessions, now).get(flag)?.gap).toBeUndefined()
    const rightOnly = log(leftOnly, 3, flag, [4], ['right'], {}, flag)
    expect(qualifyingProgress(rightOnly, steps.flag)).toEqual({ left: 10, right: 4, value: 4 })
    expect(keyBlock(rightOnly, 'flag')).toMatchObject({ firstSide: 'left' })
    const pain: CheckIn = { at: now, joints: 'pain', energy: 'ok', regions: ['shoulder'] }
    expect(keyBlock(leftOnly, 'flag', 25, pain)).toBeUndefined()
  })

  it.each([
    ['light work', { light: true }], ['interruption', { endReason: 'interruption' }], ['timing error', { endReason: 'timing' }],
    ['assistance', { assist: 'band' }], ['warm-up', { section: 'warmup' }], ['lost form', { form: { rating: 'broke', confirmed: true } }],
  ] as [string, Partial<SetLog>][])('does not label a side weaker from %s', (_label, extras) => {
    const state = log(teen, 4, flag, [10, 2, 10, 2], both, extras)
    expect(unilateralPractice(state.sessions, now).get(flag)).toBeUndefined()
    expect(keyBlock(state, 'flag')?.firstSide).toBeUndefined()
  })

  it('reads recent comparable pairs, and keeps an older verified mark on the road after it stops guiding the dose', () => {
    const old = log(teen, 45, flag, [10, 4, 10, 4])
    expect(qualifyingProgress(old, steps.flag)).toMatchObject({ left: 10, right: 4 })
    expect(unilateralPractice(old.sessions, now).get(flag)).toBeUndefined()
    const recent = log(old, 6, flag, [10, 4, 10, 4])
    expect(unilateralPractice(log(recent, 2, flag, [6, 6, 6, 6]).sessions, now).get(flag)).toBeUndefined()
    const separate = log(log(teen, 6, flag, [10, 10], ['left', 'left']), 3, flag, [4, 4], ['right', 'right'])
    expect(unilateralPractice(separate.sessions, now).get(flag)).toEqual({ firstSide: 'left', reason: 'unpaired' })
    const once = log(teen, 3, flag, [9, 4])
    expect(unilateralPractice(once.sessions, now).get(flag)).toBeUndefined()
    expect(unilateralPractice(log(teen, 3, flag, [8, 4, 8, 4], [undefined, undefined, undefined, undefined]).sessions, now).get(flag)).toBeUndefined()
    expect(unilateralPractice(log(teen, 3, flag, [9, 4, 6, 6]).sessions, now).get(flag)).toBeUndefined()
  })

  it('keeps the next owed side when the player saves one hold or resumes an older unlabelled workout', () => {
    const start = log(teen, 5, flag, [10, 4, 10, 4])
    const w = next(start, 'flag').workout
    const block = w.blocks.find((b) => b.exerciseId === flag && b.section === 'main')!
    const first = { ...start.sessions[0].sets[1], at: now }
    const partial = remainingSkillWork({ ...w, blocks: [block] }, [first], { 0: [now] })
    expect(partial?.blocks[0]?.firstSide).toBe('left')
    const older = { ...block, firstSide: undefined }
    const pending = remainingSkillWork({ ...w, blocks: [older] }, [], {}, {}, (b) => unilateralPractice(start.sessions, now).get(b.exerciseId)?.firstSide ?? 'left')
    expect(pending?.blocks[0]?.firstSide).toBe('right')
  })

  it('keeps changed targets, surfaces, future sets and timer allowances out of a side comparison', () => {
    const raw = log(teen, 4, flag, [10, 3, 10, 3]).sessions[0]
    const byTarget = { ...raw, sets: raw.sets.map((s) => ({ ...s, target: s.side === 'left' ? 10 : 3 })) }
    expect(unilateralPractice([byTarget], now).has(flag)).toBe(false)
    const bySurface = { ...raw, sets: raw.sets.map((s) => ({ ...s, surface: s.side === 'left' ? 'floor' as const : 'parallettes' as const })) }
    expect(unilateralPractice([bySurface], now).has(flag)).toBe(false)
    const atCall = { ...raw, sets: raw.sets.map((s) => ({ ...s, calledAtTarget: true, endReason: 'target' as const, form: undefined })) }
    expect(unilateralPractice([atCall], now).has(flag)).toBe(false)
    const future = { ...raw, sets: raw.sets.map((s) => ({ ...s, at: now + 86_400_000 })) }
    expect(unilateralPractice([future], now).has(flag)).toBe(false)
    const zero = { ...raw, sets: raw.sets.map((s) => ({ ...s, value: s.side === 'right' ? 0 : 8 })) }
    expect(unilateralPractice([zero], now).get(flag)).toMatchObject({ firstSide: 'right', reason: 'gap', gap: { weakMean: 0 } })
  })

  it('keeps a novice’s other side in a brief supported flag visit and leaves out the pole hold when the pole is unavailable', () => {
    const step: StepId = 'flag-foundations'
    const beginning = startingState({ skills: ['flag'], steps: { flag: step }, equipment: ['floor', 'pole'], sessionMinutes: 20 })
    const s = log(beginning, 4, STEP_BY_ID[step].keyExerciseId, [6], ['right'])
    expect(next(s, 'flag', 15).workout.blocks.find((b) => b.exerciseId === 'supported-flag')).toMatchObject({ firstSide: 'left' })
    const away = finalizeWorkoutWithPlan(s, { source: 'auto', skills: ['flag'], minutes: 20, kit: ['floor'] }, undefined, now).workout
    expect(away.blocks.some((b) => b.exerciseId === 'supported-flag')).toBe(false)
    expect(away.blocks.find((b) => b.exerciseId === 'side-plank')?.firstSide).toBeUndefined()
  })
})

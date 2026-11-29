import { describe, expect, it } from 'vitest'
import type { AppState, AutoForm, Session, SetLog } from '../types'
import { ALL_STEPS, skillOfStep, STEP_BY_ID, stepAfter } from '../data/progressions'
import { EXERCISE_BY_ID } from '../data/exercises'
import { autoFromResult, mergeHumanReview, mergeModelReading, suggestedRatingFor, type HumanReview } from '../components/FormCheckRow'
import { EARLY_PROMOTION_SHARE } from './bridge'
import { applySession } from './engine'
import { chooseSampleCount, judgeTrackedFrames } from './poseForm'
import { IDEAL, synthesizeClip } from './poseSynth'
import {
  barMet,
  countedClipWindow,
  creditShortfall,
  isReviewOnly,
  progressionCredit,
  qualifyingProgress,
  requiresArmsConfirmation,
  requiresFlightConfirmation,
  unseenVariantCriteria,
} from './progression'
import { makeAthlete } from './plan/wholeAthleteLoop'
import { reducer } from './store'
import { trackOf, trackedSkills } from './skills'

// "When the camera says clean and I rate it clean, does the app make me progress?" — asked by the athlete, and
// answered here on every road: a filmed hold is judged by the real judge on the app's own sampling, rated Clean and
// confirmed the way the rating row does it, and saved through the engine. It unlocks the next step when its verified
// time reaches the bar. Six holds verified at exactly the bar once did not, from binary arithmetic alone (8.7 − 0.7 is
// 7.999999999999999), while every screen showed "8s / 8s verified".

const T0 = new Date(2026, 10, 2, 17, 0, 0).getTime()

/** A clean clip of the athlete's hold, sampled the way `analyseClipNow` samples a recording. */
function clipFor(id: string, clipSec: number, analysedSec: number, seed: number) {
  const window = Math.min(clipSec, analysedSec + 0.25)
  const n = chooseSampleCount(window)
  const clip = synthesizeClip({ ...IDEAL[id], durationSec: window, frames: n, seed, noise: 0.015 })
  const from = Math.min(window * 0.04, 0.15)
  const to = Math.max(from, window * 0.98)
  const times = Array.from({ length: n }, (_, i) => (n === 1 ? (from + to) / 2 : from + ((to - from) * i) / (n - 1)))
  return { ...clip, tracked: clip.tracked.map((f, i) => ({ ...f, t: times[i] })), times, from, to, holdWindow: window, duration: clipSec, creditedHoldSec: analysedSec }
}

/** A stopwatch hold filmed from `lateStartSec` after Go and judged by the camera, not yet rated (both sides if one-sided). */
function judgedHold(id: string, value: number, lateStartSec: number, at: number, target: number): SetLog[] {
  const sides: (undefined | 'left' | 'right')[] = EXERCISE_BY_ID[id].perSide ? ['left', 'right'] : [undefined]
  return sides.map((side, k) => {
    const set: SetLog = { exerciseId: id, kind: 'hold', value, target, section: 'main', at: at + k * 60_000,
      timing: { method: 'stopwatch', allowanceSec: 5, allowance: 'walk-back' },
      ...(lateStartSec > 0.25 ? { recordingOffsetSec: lateStartSec } : {}), ...(side ? { side } : {}) }
    const window = countedClipWindow(set)
    // The clip runs on through the walk back to the phone; the analysis stops where the hold's counted stretch does.
    const result = judgeTrackedFrames(clipFor(id, value - lateStartSec + 5, window.lengthSec, 7 + k), id)
    expect(result.ok, `${id}: ${result.reason}`).toBe(true)
    return { ...set, form: mergeModelReading(undefined, { auto: autoFromResult(result, window.lengthSec, 0), suggestedRating: suggestedRatingFor(result), suggestedIssues: result.issues }) }
  })
}

/** The athlete's answer as the rating row sends it once every button is tapped: Clean, and what the camera cannot see. */
const cleanAndConfirmed = (id: string, form: SetLog['form']): HumanReview => ({
  rating: 'clean', issues: [], flightConfirmed: requiresFlightConfirmation(id), armsConfirmed: requiresArmsConfirmation(id),
  variantConfirmed: unseenVariantCriteria(id, form?.auto).length > 0,
})

/** The same hold, rated Clean and confirmed the way the rating row does it. */
function filmedHold(id: string, value: number, lateStartSec: number, at: number, target: number): SetLog[] {
  return judgedHold(id, value, lateStartSec, at, target).map((set) => ({ ...set, form: mergeHumanReview(set.form, cleanAndConfirmed(id, set.form)) }))
}

function sessionOf(state: AppState, at: number, sets: SetLog[]): Session {
  const notes: NonNullable<Session['skills']> = {}
  for (const skill of trackedSkills(state)) if (skill !== 'planche') notes[skill] = { stepId: trackOf(state, skill).stepId }
  return { id: `s-${at}`, startedAt: at, endedAt: at + 30 * 60_000, workoutName: 'Path session', workoutKind: 'auto', stepId: state.stepId, sets, ...(Object.keys(notes).length ? { skills: notes } : {}) }
}

const athleteAt = (stepId: string) => {
  const skill = skillOfStep(stepId as never)
  return makeAthlete({ skills: [skill], steps: { [skill]: stepId } as never })
}

describe('a clean filmed hold the athlete rated clean', () => {
  it('unlocks the next step when its verified time reaches the bar, on every road, however late recording started', () => {
    const missed: string[] = []
    let cases = 0
    for (const step of ALL_STEPS) {
      const next = stepAfter(step.id)
      const id = step.keyExerciseId
      // Balance holds need the bar on two separate days (`repeatDays`), and review-only holds have no camera grade.
      if (!next || isReviewOnly(id) || !IDEAL[id] || (step.repeatDays ?? 1) > 1) continue
      for (const lateStartSec of [0, 0.3, 0.5, 0.7, 0.9, 1.1, 1.3, 1.5, 1.7, 1.9]) {
        cases++
        const state = athleteAt(step.id)
        // The logged hold covers the unfilmed start, so what the camera verified is exactly the bar.
        const value = Math.round((step.unlockSec + lateStartSec) * 10) / 10
        const sets = filmedHold(id, value, lateStartSec, T0, step.unlockSec)
        const { events } = applySession(state, sessionOf(state, T0, sets))
        if (!events.unlocks?.some((u) => u.stepId === next.id)) {
          missed.push(`${step.id}: logged ${value}s, filmed from ${lateStartSec}s, credit ${Math.min(...sets.map((s) => progressionCredit(s, id)))}`)
        }
      }
    }
    expect(cases).toBeGreaterThan(150)
    expect(missed).toEqual([])
  }, 120_000)

  it('also opens the next step early, from next-shape holds once the current one is verified past half its bar', () => {
    const missed: string[] = []
    let cases = 0
    for (const step of ALL_STEPS) {
      const next = stepAfter(step.id)
      if (!next || !stepAfter(next.id)) continue
      if (isReviewOnly(step.keyExerciseId) || isReviewOnly(next.keyExerciseId) || !IDEAL[step.keyExerciseId] || !IDEAL[next.keyExerciseId]) continue
      cases++
      let state = athleteAt(step.id)
      const half = Math.ceil(step.unlockSec * EARLY_PROMOTION_SHARE * 10) / 10
      state = applySession(state, sessionOf(state, T0, filmedHold(step.keyExerciseId, half, 0, T0, half))).next
      const later = T0 + 2 * 86_400_000
      const { events } = applySession(state, sessionOf(state, later, filmedHold(next.keyExerciseId, next.startSec, 0, later, next.startSec)))
      if (!events.unlocks?.some((u) => u.stepId === next.id)) missed.push(`${step.id} → ${next.id}`)
    }
    expect(cases).toBeGreaterThan(10)
    expect(missed).toEqual([])
  }, 120_000)

  it('unlocks it when the athlete rates the hold later, from its clip in Learn', () => {
    // The athlete's own case: a 22s tuck, filmed and judged clean, saved without tapping Clean.
    expect(requiresFlightConfirmation('tuck-planche')).toBe(true)
    let state = athleteAt('tuck')
    const [hold] = judgedHold('tuck-planche', 22, 0, T0, 20)
    const session = sessionOf(state, T0, [hold])
    state = applySession(state, session).next
    expect(state.stepId).toBe('tuck')
    // Learn → Tuck planche → Your recorded sets → Review set. The row sends each tap as it is made, and the gallery
    // folds it into the set's current form (ClipGallery's `commit`).
    const tap = (review: HumanReview) => {
      const current = state.sessions.find((s) => s.id === session.id)!.sets[0]
      state = reducer(state, { type: 'UPDATE_SET_FORM', sessionId: session.id, setAt: current.at, form: mergeHumanReview(current.form, { ...review, clipKey: 'clip-1' }) })
    }
    tap({ rating: 'clean', issues: [] })
    expect(state.stepId, 'Clean alone: the camera cannot tell whether the feet touched').toBe('tuck')
    tap({ rating: 'clean', issues: [], flightConfirmed: true })
    expect(state.stepId).toBe(stepAfter('tuck')!.id)
    expect(state.unlocked).toContain(stepAfter('tuck')!.id)
  })
})

describe('progression credit', () => {
  const confirmed = (auto: AutoForm) => ({ rating: 'clean' as const, confirmed: true, flightConfirmed: true, auto })
  const reading = (cleanSeconds: number, analysedSec: number, extra: Partial<AutoForm> = {}): AutoForm =>
    ({ issues: [], heldIssues: [], confidence: 0.9, score: 95, cleanSeconds, cleanRatio: 1, coverage: 1, analysedSec, analysedFromSec: 0, ...extra })
  const hold = (value: number, auto: AutoForm, extra: Partial<SetLog> = {}): SetLog =>
    ({ exerciseId: 'straddle-planche', kind: 'hold', value, target: 15, section: 'main', at: T0, timing: { method: 'stopwatch' }, form: confirmed(auto), ...extra })

  it('is exactly the bar when the camera verified exactly the bar', () => {
    // 16.4 − 1.4 is 14.999999999999998: the straddle's 15s bar, verified, read as just under it.
    const set = hold(16.4, reading(15, 16.4 - 1.4), { recordingOffsetSec: 1.4 })
    expect(progressionCredit(set, 'straddle-planche')).toBe(15)
    const state = athleteAt('straddle')
    expect(barMet(state, 'straddle', [sessionOf(state, T0, [set])])).toBe(true)
    expect(applySession(state, sessionOf(state, T0, [set])).events.unlockedStep).toBe(stepAfter('straddle')!.id)
  })

  it('is rounded down to a tenth, so a hold short of the bar never shows as reaching it', () => {
    // Re-timed from the video: 19.96s of the marked stretch verified, logged as 20.0s.
    const set = hold(20, reading(20, 19.96, { analysedFromSec: 2.04 }), { timing: { method: 'video', videoStartSec: 2.04, videoEndSec: 22 }, exerciseId: 'tuck-planche', target: 20 })
    expect(progressionCredit(set, 'tuck-planche')).toBe(19.9)
    const state = athleteAt('tuck')
    const session = sessionOf(state, T0, [set])
    expect(qualifyingProgress(state, 'tuck', [session]).value).toBe(19.9)
    expect(barMet(state, 'tuck', [session])).toBe(false)
    expect(STEP_BY_ID.tuck.unlockSec).toBe(20)
  })

  it('says why a hold counts for less than its time: a late start or lost footage is not a breakdown', () => {
    const id = 'straddle-planche'
    // Clean throughout, filmed from 0.4s after Go.
    expect(creditShortfall(hold(15.3, reading(14.9, 14.9), { recordingOffsetSec: 0.4 }), id)).toEqual({ reason: 'late-start', creditSec: 14.9, lateStartSec: 0.4 })
    // The camera saw the position break down at 11s.
    expect(creditShortfall(hold(15, reading(11, 15, { cleanRatio: 11 / 15 })), id)).toMatchObject({ reason: 'breakdown', creditSec: 11 })
    // The recording stopped 3s before the hold did; clean to its last frame.
    expect(creditShortfall(hold(15, reading(12, 15, { cleanRatio: 1, unfilmedSec: 3 })), id)).toMatchObject({ reason: 'footage-ended', creditSec: 12 })
    // All of it counted: nothing to explain.
    expect(creditShortfall(hold(15, reading(15, 15)), id)).toBeNull()
    // A hold that earns nothing has no shortfall to explain either: its own line says why it earns nothing.
    expect(creditShortfall(hold(15, reading(15, 15), { form: { ...confirmed(reading(15, 15)), flightConfirmed: false } }), id)).toBeNull()
  })
})

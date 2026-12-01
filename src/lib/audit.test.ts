import { describe, expect, it } from 'vitest'
import type { AppState, AutoForm, CheckIn, FormCheck, FormIssue, Session, SetLog, StepId } from '../types'
import { STEP_BY_ID, STEPS } from '../data/progressions'
import {
  adaptiveTarget,
  challengeBlockedReason,
  finalizeWorkout,
  finalizeWorkoutWithPlan,
  requestFor,
  restrictTemplate,
  TEMPLATE_BY_ID,
  todaysSession,
} from '../data/workouts'
import { ACHIEVEMENTS } from '../data/achievements'
import { initialState, mergeExternalState, normalizeStateWithReport, reducer, reportHasLosses } from './store'
import { buildPlan, debriefSession, rewardFor } from './coach'
import { readSignals, readinessTimeline } from './signals'
import {
  capacityReading,
  endedForNonCapacityReason,
  isBarAttempt,
  isQualifyingSet,
  measuredLevel,
  progressionCredit,
  qualifyingSessionValue,
  qualifyingValueIsFloor,
  sessionLearningPoint,
  sessionLearningValue,
  sessionTargetCap,
  stoppedAtTarget,
} from './progression'
import { forecastUnlock } from './forecast'
import { capacityOn } from './bridge'
import { setToSetCeiling, workingTargetSec } from './workingTarget'
import { adviseNextHold } from './autoregulate'
import { walkMeasureDue } from './sessionTiming'
import { bestSeries, sessionsInWeekOf, weekStreak } from './stats'
import { mergeHumanReview, mergeModelReading, suggestedRatingFor } from '../components/FormCheckRow'

/**
 * Regressions from the 2026-10-05 audit, asserted on the decision each fix
 * makes — never on its wording. A rail that only changes copy is not a rail.
 */

const DAY = 86_400_000
const NOW = Date.UTC(2026, 9, 5, 12)
const at = (daysAgo: number) => NOW - daysAgo * DAY

function athlete(stepId: StepId = 'tuck', overrides: Partial<AppState> = {}): AppState {
  const order = STEP_BY_ID[stepId].order
  const base = initialState()
  return {
    ...base,
    profile: { ...base.profile, birthYear: 1990 }, // Includes adult max tests and automatic re-tests.
    onboarded: true,
    stepId,
    baseStepId: stepId,
    unlocked: STEPS.filter((s) => s.order <= order).map((s) => s.id),
    ...overrides,
  }
}

function verified(cleanSeconds?: number): FormCheck {
  return {
    rating: 'clean',
    confirmed: true,
    flightConfirmed: true,
    auto: { issues: [], confidence: 0.9, ...(cleanSeconds !== undefined ? { cleanSeconds } : {}) },
  }
}

function hold(exerciseId: string, value: number, when: number, overrides: Partial<SetLog> = {}): SetLog {
  return { exerciseId, kind: 'hold', value, target: value, section: 'main', at: when, ...overrides }
}

function trainingDay(daysAgo: number, sets: SetLog[], overrides: Partial<Session> = {}): Session {
  return {
    id: `s-${daysAgo}-${Math.random().toString(36).slice(2, 8)}`,
    startedAt: at(daysAgo),
    endedAt: at(daysAgo) + 30 * 60_000,
    workoutName: 'Training Day',
    workoutKind: 'auto',
    stepId: 'tuck',
    sets,
    ...overrides,
  }
}

describe('joint reports reach the rails wherever they were made', () => {
  it('a pain answer at setup locks out loaded work on the first session', () => {
    const fresh = reducer(initialState(), {
      type: 'COMPLETE_ONBOARDING',
      name: 'A',
      stepId: 'tuck',
      weeklyGoal: 3,
      profile: initialState().profile,
      units: 'metric',
      symptoms: [{ at: NOW - 60_000, joints: 'pain', regions: ['wrist'], source: 'onboarding' }],
    })
    const plan = buildPlan(fresh, NOW)
    expect(plan.loadPermission).toBe('none')
    expect(plan.challengeAllowed).toBe(false)
    expect(finalizeWorkout(fresh, { source: 'auto' }, undefined, NOW).id).toMatch(/^pain-safe-recovery/)
  })

  it('a check-in answered before a discarded session still counts', () => {
    const state = reducer(athlete(), {
      type: 'RECORD_SYMPTOM',
      event: { at: NOW - 3_600_000, joints: 'pain', regions: ['elbow'], source: 'check-in', energy: 'ok' },
    })
    expect(state.sessions).toHaveLength(0)
    expect(buildPlan(state, NOW).loadPermission).toBe('none')
  })

  it('a report made mid-set is on the timeline immediately', () => {
    const state = reducer(athlete(), {
      type: 'RECORD_SYMPTOM',
      event: { at: NOW - 60_000, joints: 'niggle', regions: ['wrist'], source: 'attempt' },
    })
    const timeline = readinessTimeline(state, NOW)
    expect(timeline.at(-1)).toMatchObject({ joints: 'niggle', source: 'attempt' })
    expect(buildPlan(state, NOW).challengeAllowed).toBe(false)
  })

  it('a report dated in the future cannot outrank a real past one', () => {
    const state = athlete('tuck', {
      symptoms: [
        { id: 'past', at: NOW - DAY, joints: 'pain', regions: ['elbow'], source: 'check-in' },
        { id: 'future', at: NOW + 30 * DAY, joints: 'good', source: 'check-in' },
      ],
    })
    expect(readSignals(state, NOW).lastCheckIn?.joints).toBe('pain')
  })
})

describe('every way of starting a workout goes through the same final decision', () => {
  const trained = () =>
    athlete('tuck', {
      sessions: [6, 4, 2].map((d) => trainingDay(d, [hold('tuck-planche', 8, at(d), { form: verified() })])),
    })

  it('a max test asked for on a day that rules out maximal effort becomes an ordinary session', () => {
    const tired = { joints: 'good' as const, energy: 'tired' as const, at: NOW }
    const { workout, plan } = finalizeWorkoutWithPlan(trained(), { source: 'test', stepId: 'tuck' }, tired, NOW)
    expect(plan.challengeAllowed).toBe(false)
    expect(workout.kind).not.toBe('test')
    expect(workout.adjustments?.length).toBeGreaterThan(0)
  })

  it('a template chosen on a pain day is replaced by the pain-safe session', () => {
    const pain = { joints: 'pain' as const, energy: 'ok' as const, at: NOW, regions: ['wrist' as const] }
    const workout = finalizeWorkout(trained(), { source: 'template', templateId: Object.keys(TEMPLATE_BY_ID)[0] }, pain, NOW)
    expect(workout.id).toMatch(/^pain-safe-recovery/)
  })

  it('a short version survives the readiness re-plan', () => {
    const state = trained()
    const first = finalizeWorkout(state, { source: 'auto', minutes: 15 }, undefined, NOW)
    const answer = { joints: 'good' as const, energy: 'ok' as const, at: NOW }
    const rebuilt = finalizeWorkout(state, requestFor(first), answer, NOW)
    expect(requestFor(rebuilt).minutes).toBe(15)
  })
})

describe('a low-energy day removes every maximal effort', () => {
  it('an athlete within reach of the bar gets no queued attempt when tired', () => {
    const near = athlete('tuck', {
      sessions: [9, 6, 3].map((d) => trainingDay(d, [hold('tuck-planche', 18, at(d), { form: verified() })])),
    })
    const fresh = buildPlan(near, NOW, { joints: 'good', energy: 'fresh', at: NOW })
    const tired = buildPlan(near, NOW, { joints: 'good', energy: 'tired', at: NOW })
    expect(fresh.challengeAllowed).toBe(true)
    expect(tired.challengeAllowed).toBe(false)
    expect(tired.queueUnlockAttempt).toBe(false)
    expect(tired.suggestMaxTest).toBe(false)
    expect(tired.dayType).not.toBe('push')
  })
})

describe('missing logs are missing evidence', () => {
  it('weeks with nothing logged are not banked rest: no push day and no unlock attempt', () => {
    const old = athlete('tuck', {
      sessions: [96, 93, 90].map((d) => trainingDay(d, [hold('tuck-planche', 18, at(d), { form: verified() })])),
    })
    const plan = buildPlan(old, NOW, { joints: 'good', energy: 'ok', at: NOW })
    expect(plan.dayType).not.toBe('push')
    expect(plan.queueUnlockAttempt).toBe(false)
    expect(plan.gap).toBe('unknown')
  })

  it('a max test counts as maximal effort however short it was', () => {
    const state = athlete('tuck', {
      sessions: [
        trainingDay(1, [hold('tuck-planche', 3, at(1)), hold('tuck-planche', 2, at(1) + 60_000)], {
          workoutKind: 'test',
          workoutName: 'Max Test',
        }),
      ],
    })
    expect(readSignals(state, NOW).lastLoadedWasTest).toBe(true)
    expect(buildPlan(state, NOW).dayType).toBe('technique')
  })
})

describe('progression evidence', () => {
  it('a verified-duration badge needs the clean seconds, not the stopwatch', () => {
    // 20s on the timer, but the camera saw only 5 clean seconds.
    const state = athlete('tuck', {
      sessions: [trainingDay(1, [hold('tuck-planche', 20, at(1), { form: verified(5) })])],
    })
    const tuck20 = ACHIEVEMENTS.find((a) => a.id === 'tuck-20')!
    const tuck5 = ACHIEVEMENTS.find((a) => a.id === 'tuck-5')!
    const last = state.sessions[0]
    expect(tuck20.check(state, last)).toBe(false)
    expect(tuck5.check(state, last)).toBe(true)
  })

  it('the qualified chart plots the same credit the unlock uses', () => {
    const state = athlete('tuck', {
      sessions: [
        trainingDay(2, [hold('tuck-planche', 20, at(2), { form: verified(5) })]),
        trainingDay(1, [hold('tuck-planche', 30, at(1), { form: verified(6) })]),
      ],
    })
    expect(bestSeries(state, 'tuck-planche').map((p) => p.value)).toEqual([5, 6])
  })

  it('a one-sided unilateral session earns no bilateral point, and both sides plot the weaker', () => {
    const left = hold('one-leg-planche', 15, at(1), { side: 'left', form: verified() })
    const right = hold('one-leg-planche', 5, at(1) + 60_000, { side: 'right', form: verified() })
    const both = athlete('oneleg', { sessions: [trainingDay(1, [left, right], { stepId: 'oneleg' })] })
    expect(bestSeries(both, 'one-leg-planche').map((p) => p.value)).toEqual([5])
    expect(sessionLearningValue(both.sessions[0], 'oneleg')).toBe(5)
    const oneSide = athlete('oneleg', { sessions: [trainingDay(1, [left], { stepId: 'oneleg' })] })
    expect(bestSeries(oneSide, 'one-leg-planche')).toEqual([])
    expect(sessionLearningValue(oneSide.sessions[0], 'oneleg')).toBe(0)
  })

  it('assisted holds are training, never unlock evidence', () => {
    const banded = hold('tuck-planche', 25, at(1), { form: verified(), assist: 'band' })
    expect(isQualifyingSet(banded, 'tuck-planche')).toBe(false)
    expect(progressionCredit(banded, 'tuck-planche')).toBe(0)
    const declaredNone = { ...banded, assist: 'none' as const }
    expect(isQualifyingSet(declaredNone, 'tuck-planche')).toBe(true)
  })

  it('an attempt that ended for a non-capacity reason does not set the working dose', () => {
    const interrupted = hold('tuck-planche', 1, at(1), { endReason: 'interruption' })
    const lockedScreen = hold('tuck-planche', 1, at(1), { timing: { method: 'interrupted' } })
    const balance = hold('tuck-planche', 1, at(1), { endReason: 'balance' })
    expect(endedForNonCapacityReason(interrupted)).toBe(true)
    expect(endedForNonCapacityReason(lockedScreen)).toBe(true)
    expect(endedForNonCapacityReason(balance)).toBe(false)
    expect(sessionLearningValue(trainingDay(1, [interrupted, lockedScreen]), 'tuck')).toBe(0)
    expect(sessionLearningValue(trainingDay(1, [balance]), 'tuck')).toBe(1)
  })
})

describe('a machine reading never stands in for the athlete', () => {
  const reading = {
    auto: { issues: [], confidence: 0.9, cleanSeconds: 10 },
    suggestedRating: 'clean' as const,
    suggestedIssues: [],
    clipKey: 'clip-1',
  }

  it('a camera result alone stays an unconfirmed suggestion', () => {
    expect(mergeModelReading(undefined, reading).confirmed).toBe(false)
  })

  it('a late camera result keeps the athlete’s newer answer', () => {
    const human = mergeHumanReview(undefined, { rating: 'slipped', issues: ['arms'] })
    const late = mergeModelReading(human, reading)
    expect(late.confirmed).toBe(true)
    expect(late.rating).toBe('slipped')
    expect(late.issues).toEqual(['arms'])
    expect(late.auto?.cleanSeconds).toBe(10)
  })

  it('flight and variant confirmations only survive a Clean rating', () => {
    const review = mergeHumanReview(undefined, { rating: 'broke', issues: [], flightConfirmed: true, variantConfirmed: true })
    expect(review.flightConfirmed).toBeUndefined()
    expect(review.variantConfirmed).toBeUndefined()
  })

  it('suggests a rating from what the camera measured', () => {
    expect(suggestedRatingFor({ issues: [], cleanRatio: 1 })).toBe('clean')
    expect(suggestedRatingFor({ issues: ['arms', 'sag'], cleanRatio: 1 })).toBe('broke')
  })
})

describe('saved history converges across tabs and replacements', () => {
  const s1 = trainingDay(1, [hold('tuck-planche', 8, at(1))])

  it('a deletion survives a later write from a tab that still had the session', () => {
    const both = reducer(athlete(), { type: 'SAVE_SESSION', session: s1 })
    const a = reducer(both, { type: 'DELETE_SESSION', id: s1.id })
    const b = reducer(both, { type: 'SET_SETTINGS', patch: { weeklyGoal: 4 } })
    expect(mergeExternalState(a, b).sessions.some((s) => s.id === s1.id)).toBe(false)
    expect(mergeExternalState(b, a).sessions.some((s) => s.id === s1.id)).toBe(false)
  })

  it('settings changed in two tabs merge field by field', () => {
    const start = athlete()
    const a = reducer(start, { type: 'SET_SETTINGS', patch: { theme: 'light' } })
    const b = reducer(start, { type: 'SET_SETTINGS', patch: { weeklyGoal: 4 } })
    const merged = mergeExternalState(a, b)
    expect(merged.settings.theme).toBe('light')
    expect(merged.settings.weeklyGoal).toBe(4)
  })

  it('a tab still holding the pre-reset dataset cannot merge it back', () => {
    const withData = reducer(athlete(), { type: 'SAVE_SESSION', session: s1 })
    const reset = reducer(withData, { type: 'RESET' })
    expect(mergeExternalState(reset, withData).sessions).toHaveLength(0)
    expect(mergeExternalState(withData, reset).sessions).toHaveLength(0)
  })

  it('an import staged before a newer save does not erase it', () => {
    const staged = athlete()
    const expectedRev = staged.rev ?? 0
    const saved = reducer(staged, { type: 'SAVE_SESSION', session: s1 })
    const imported = reducer(saved, { type: 'IMPORT_REPLACE', state: athlete('lean'), expectedRev })
    expect(imported).toBe(saved)
  })

  it('every change is a new revision', () => {
    const a = athlete()
    const b = reducer(a, { type: 'SET_SETTINGS', patch: { weeklyGoal: 5 } })
    expect((b.rev ?? 0) > (a.rev ?? 0)).toBe(true)
  })

  it('a clip that finishes after saving attaches to the saved set', () => {
    const saved = reducer(athlete(), { type: 'SAVE_SESSION', session: s1 })
    const next = reducer(saved, { type: 'ATTACH_SET_CLIP', sessionId: s1.id, setAt: s1.sets[0].at, clipKey: 'late-clip' })
    expect(next.sessions[0].sets[0].clipKey).toBe('late-clip')
  })
})

describe('imported data is repaired honestly', () => {
  it('a set with an unknown section is kept as history but cannot earn progression', () => {
    const raw = {
      ...athlete(),
      sessions: [
        {
          ...trainingDay(1, []),
          sets: [{ ...hold('tuck-planche', 25, at(1), { form: verified() }), section: 'bogus' }],
        },
      ],
    }
    const { state, report } = normalizeStateWithReport(raw, NOW)
    const set = state.sessions[0].sets[0]
    expect(set.value).toBe(25)
    expect(set.repaired).toContain('section')
    expect(isQualifyingSet(set, 'tuck-planche')).toBe(false)
    expect(report.repairedSets).toBe(1)
    expect(reportHasLosses(report)).toBe(true)
  })

  it('exact duplicate sessions in one file become one session', () => {
    const s = trainingDay(1, [hold('tuck-planche', 8, at(1))])
    const { state, report } = normalizeStateWithReport({ ...athlete(), sessions: [s, s, s] }, NOW)
    expect(state.sessions).toHaveLength(1)
    expect(report.duplicateSessions).toBe(2)
  })

  it('a bad set inside a duplicated session is reported once', () => {
    const s = trainingDay(1, [hold('tuck-planche', 8, at(1)), hold('no-such-move', 5, at(1) + 1)])
    const { report } = normalizeStateWithReport({ ...athlete(), sessions: [s, s] }, NOW)
    expect(report.droppedSets).toEqual([{ reason: 'unknown exercise', count: 1 }])
    expect(report.setsIn).toBe(2)
    expect(report.setsKept).toBe(1)
  })
})

describe('goals and streaks only count what has happened', () => {
  it('a session stamped next week does not meet this week’s goal', () => {
    const state = athlete('tuck', {
      settings: { ...initialState().settings, weeklyGoal: 1 },
      sessions: [trainingDay(-8, [hold('tuck-planche', 8, at(-8))])],
    })
    expect(sessionsInWeekOf(state, at(-8), NOW)).toHaveLength(0)
    expect(weekStreak(state, NOW).weeks).toBe(0)
  })
})

describe('what a session claims is what was done', () => {
  it('saving only the warm-ups of a skipped max test does not count as a test', () => {
    const warmupsOnly = trainingDay(2, [{ ...hold('wrist-circles', 10, at(2)), kind: 'reps', section: 'warmup' }], {
      workoutKind: 'test',
      workoutName: 'Max Test',
    })
    const state = athlete('tuck', { sessions: [warmupsOnly] })
    expect(readSignals(state, NOW).daysSinceMaxTest).toBeNull()
    expect(readSignals(state, NOW).lastLoadedWasTest).toBe(false)
  })

  it('an unreviewed machine "broke" does not rewrite what the coach thinks happened', () => {
    const machineOnly: FormCheck = {
      rating: 'broke',
      confirmed: false,
      issues: ['arms', 'sag'],
      auto: { issues: ['arms', 'sag'], confidence: 0.9, cleanSeconds: 1, cleanRatio: 0.1 },
    }
    const day = trainingDay(1, [hold('tuck-planche', 10, at(1), { form: machineOnly })])
    expect(sessionLearningValue(day, 'tuck')).toBe(10)
    const confirmedBroke = trainingDay(1, [
      hold('tuck-planche', 10, at(1), { form: { ...machineOnly, confirmed: true } }),
    ])
    expect(sessionLearningValue(confirmedBroke, 'tuck')).toBe(0)
  })
})

describe('a mistaken joint report can be withdrawn without rewriting history', () => {
  it('undoing a mis-tapped pain report restores normal loading', () => {
    const tapped = reducer(athlete(), {
      type: 'RECORD_SYMPTOM',
      event: { at: NOW - 120_000, joints: 'pain', regions: ['elbow'], source: 'attempt' },
    })
    expect(buildPlan(tapped, NOW).loadPermission).toBe('none')
    const undone = reducer(tapped, {
      type: 'RECORD_SYMPTOM',
      event: { at: NOW - 60_000, joints: 'pain', regions: ['elbow'], source: 'attempt', correction: true },
    })
    expect(undone.symptoms).toHaveLength(2)
    expect(buildPlan(undone, NOW).loadPermission).not.toBe('none')
  })

  it('a correction stamped just after an older report withdraws that one, not the latest', () => {
    const older = { id: 'a', at: NOW - 3 * DAY, joints: 'pain' as const, regions: ['wrist' as const], source: 'check-in' as const }
    const newer = { id: 'b', at: NOW - DAY, joints: 'niggle' as const, regions: ['shoulder' as const], source: 'check-in' as const }
    const state = athlete('tuck', {
      symptoms: [older, newer, { id: 'c', at: older.at + 1, joints: 'pain', source: 'manual', correction: true }],
    })
    const complaints = readinessTimeline(state, NOW).filter((r) => r.joints !== 'good')
    expect(complaints.map((r) => r.at)).toEqual([newer.at])
  })

  it('a targeted correction withdraws only the selected report even if another arrived before the correction', () => {
    let state = athlete('tuck')
    for (const [at, region] of [[NOW - 3000, 'wrist'], [NOW - 2000, 'elbow']] as const) {
      state = reducer(state, { type: 'RECORD_SYMPTOM', event: { at, joints: 'pain', regions: [region], source: 'attempt' } })
    }
    for (const at of [NOW - 1000, NOW]) {
      state = reducer(state, { type: 'RECORD_SYMPTOM', event: { at, correctsAt: NOW - 3000, joints: 'pain', source: 'attempt', correction: true } })
    }
    expect(readinessTimeline(state, NOW).map((r) => r.regions)).toEqual([['elbow']])
  })

  it('a withdrawn complaint no longer costs the strategy that preceded it', () => {
    // Held to the limit, so each is a measurement the reward can read.
    const limit = { endReason: 'effort' as const }
    const strategyDay = trainingDay(5, [hold('tuck-planche', 10, at(5), limit)], { strategy: 'volume' })
    const follow = trainingDay(2, [hold('tuck-planche', 11, at(2), limit)])
    const prior = [9, 8, 7].map((d) => trainingDay(d, [hold('tuck-planche', 10, at(d), limit)]))
    const sessions = [...prior, strategyDay, follow]
    const complaint = { id: 'p', at: at(3), joints: 'pain' as const, source: 'check-in' as const }
    const withComplaint = rewardFor(sessions, strategyDay, [complaint])
    const withdrawn = rewardFor(sessions, strategyDay, [
      complaint,
      { id: 'q', at: at(3) + 1, joints: 'pain', source: 'manual', correction: true },
    ])
    const none = rewardFor(sessions, strategyDay, [])
    expect(withComplaint).not.toBeNull()
    expect(withdrawn).toBe(none)
    expect(withComplaint!).toBeLessThan(withdrawn!)
  })
})

describe('a hold can be timed from its video', () => {
  it('re-timing a saved hold from the clip replaces the value, keeps the timer reading and replays records', () => {
    const set = hold('tuck-planche', 3, at(1), {
      raw: 8,
      timing: { method: 'stopwatch', allowanceSec: 5, allowance: 'walk-back' },
    })
    const saved = reducer(athlete(), { type: 'SAVE_SESSION', session: trainingDay(1, [set]) })
    expect(saved.prs['tuck-planche']?.value).toBe(3)
    const session = saved.sessions[0]
    const retimed = reducer(saved, {
      type: 'UPDATE_SET_TIMING',
      sessionId: session.id,
      setAt: set.at,
      value: 6.4,
      timing: { method: 'video', videoStartSec: 0.8, videoEndSec: 7.2 },
    })
    const after = retimed.sessions[0].sets[0]
    expect(after.value).toBe(6.4)
    expect(after.raw).toBe(8)
    expect(after.timing).toEqual({ method: 'video', videoStartSec: 0.8, videoEndSec: 7.2 })
    // Records come from replaying history, so the re-timed value is the PR now.
    expect(retimed.prs['tuck-planche']?.value).toBe(6.4)
  })

  it('video timing survives an export round trip; a backwards interval does not', () => {
    const good = hold('tuck-planche', 5, at(1), { timing: { method: 'video', videoStartSec: 1, videoEndSec: 6 } })
    const bad = hold('tuck-planche', 5, at(1) + 1, { timing: { method: 'video', videoStartSec: 6, videoEndSec: 1 } })
    const { state } = normalizeStateWithReport({ ...athlete(), sessions: [trainingDay(1, [good, bad])] }, NOW)
    const [a, b] = state.sessions[0].sets
    expect(a.timing).toEqual({ method: 'video', videoStartSec: 1, videoEndSec: 6 })
    expect(b.timing).toEqual({ method: 'video' })
  })
})

describe('stopping at the target does not shrink the next target', () => {
  const daySession = (daysAgo: number, value: number, target: number) =>
    trainingDay(daysAgo, [0, 1, 2].map((i) => hold('tuck-planche', value, at(daysAgo) + i * 60_000, { target })), {
      baseTargetSec: 8,
    })

  it('a prescription completed as asked holds the next base up', () => {
    const state = athlete('tuck', { sessions: [daySession(2, 8.3, 8)] })
    expect(adaptiveTarget(state, 'tuck', NOW)).toBeGreaterThanOrEqual(8)
  })

  it('a missed prescription is a real reading and lifts nothing', () => {
    const state = athlete('tuck', { sessions: [daySession(2, 5, 8)] })
    expect(adaptiveTarget(state, 'tuck', NOW)).toBeLessThan(8)
  })

  it('preserves a dose exceeded on every prescribed main hold even when the athlete skipped a warm-up', () => {
    const sets = Array.from({ length: 5 }, (_, i) => hold('bent-arm-lean-hold', 10, at(2) + i * 60_000, {
      target: 8, form: { rating: 'clean', confirmed: true }, rpe: 8,
    }))
    const session = trainingDay(2, sets, { stepId: 'n90-lean', baseTargetSec: 8, completion: 'partial',
      plannedMainRounds: { 'bent-arm-lean-hold': 5 }, skippedRounds: 1 })
    expect(adaptiveTarget(athlete('n90-lean', { sessions: [session] }), 'n90-lean', NOW)).toBeGreaterThanOrEqual(8)
    const unfinished = { ...session, sets: sets.slice(0, 2) }
    expect(adaptiveTarget(athlete('n90-lean', { sessions: [unfinished] }), 'n90-lean', NOW)).toBeLessThan(8)
  })

  it('an old completed prescription does not hold anything up after a long gap', () => {
    const state = athlete('tuck', { sessions: [daySession(30, 8.3, 8)] })
    expect(adaptiveTarget(state, 'tuck', NOW)).toBeLessThan(8)
  })
})

describe('one permission for maximal effort includes the day itself', () => {
  // Found by playing the app: right after a max test, on a scheduled easy
  // week, the Train tab still offered another max test.
  const DAY = 86_400_000
  const morning = new Date(2026, 10, 1, 9).getTime()
  const evening = new Date(2026, 10, 1, 18).getTime()
  const session = (start: number, rpe: number): Session => ({
    id: `gate-${start}`,
    startedAt: start,
    endedAt: start + 1_800_000,
    workoutName: 'Training Day',
    workoutKind: 'auto',
    stepId: 'tuck',
    rpe,
    sets: [0, 1, 2, 3].map(
      (i): SetLog => ({ exerciseId: 'tuck-planche', kind: 'hold', value: 9, target: 9, section: 'main', surface: 'parallettes', at: start + i * 60_000 }),
    ),
  })
  const athlete = (sessions: Session[]): AppState => {
    const base = initialState()
    return {
      ...base,
      onboarded: true,
      stepId: 'tuck',
      baseStepId: 'tuck',
      unlocked: STEPS.filter((s) => s.order <= STEP_BY_ID.tuck.order).map((s) => s.id),
      sessions,
      profile: { ...base.profile, equipment: ['floor', 'parallettes'], preferredSurface: 'parallettes' },
    }
  }

  it('withholds a max test after a hard session today, and says so', () => {
    const trainedToday = buildPlan(athlete([session(morning - 5 * DAY, 7), session(morning, 9)]), evening)
    expect(trainedToday.challengeAllowed).toBe(false)
    expect(challengeBlockedReason(trainedToday)).toBe('you already trained hard today')
    expect(finalizeWorkout(athlete([session(morning - 5 * DAY, 7), session(morning, 9)]), { source: 'test' }, undefined, evening).kind).not.toBe('test')
  })

  it('still allows one on a fresh day', () => {
    expect(buildPlan(athlete([session(morning - 5 * DAY, 7)]), evening).challengeAllowed).toBe(true)
  })
})

describe('a scaled template says why', () => {
  // Found by playing the app: a scheduled easy week read "Scaled for low
  // energy" to an athlete who had just answered "Fresh".
  it('names the easy week, the lighter day or the energy answer — whichever it was', () => {
    const plan = buildPlan(initialState())
    const template = Object.values(TEMPLATE_BY_ID)[0]
    const scaled = (over: Partial<typeof plan>) => restrictTemplate(template, { ...plan, loadPermission: 'normal', volumeFactor: 0.6, ...over }).focus
    expect(scaled({ dayType: 'deload' })).toMatch(/Scaled for this easy week/)
    expect(scaled({ dayType: 'technique' })).toMatch(/Scaled for a lighter day/)
    const tired = { ...plan.signals, lastCheckIn: { ...(plan.signals.lastCheckIn ?? { at: 0, joints: 'good' as const }), source: 'fresh' as const, energy: 'tired' as const } }
    expect(scaled({ dayType: 'build', signals: tired as typeof plan.signals })).toMatch(/Scaled for low energy/)
    expect(scaled({ dayType: 'deload' })).not.toMatch(/low energy/)
  })
})

describe('the coach’s read speaks about the step’s own hold', () => {
  // Found by playing the app: after a wrist routine, its plank was reported
  // as "Best hold today 13s — logged as a PR … the 20s unlock".
  const at = Date.UTC(2026, 10, 1, 12)
  const base = initialState()
  const state: AppState = {
    ...base,
    onboarded: true,
    stepId: 'advtuck',
    baseStepId: 'advtuck',
    unlocked: STEPS.filter((s) => s.order <= STEP_BY_ID.advtuck.order).map((s) => s.id),
    prs: { 'adv-tuck-planche': { value: 9, at: at - 86_400_000 } },
  }
  const session = (exerciseId: string, value: number): Session => ({
    id: `d-${exerciseId}`,
    startedAt: at,
    endedAt: at + 600_000,
    workoutName: 'Wrist Prep',
    workoutKind: 'template',
    stepId: 'advtuck',
    sets: [{ exerciseId, kind: 'hold', value, target: value, section: 'main', at }],
  })
  const read = (s: Session) => debriefSession(state, state, s).map((d) => d.text).join(' ')

  it('calls a session without the key hold supporting work', () => {
    expect(read(session('ppp-hold', 13))).toMatch(/^Supporting work logged/)
  })

  it('names a PR only when it was one', () => {
    expect(read(session('adv-tuck-planche', 7))).not.toMatch(/PR/)
    expect(read(session('adv-tuck-planche', 11))).toMatch(/a PR/)
  })
})

describe('next-shape attempts are reported as they stand', () => {
  // Found by playing a new athlete's first day: unrated, unfilmed frog stand
  // attempts were summed up as "Held clean for 10s — rated Clean, camera pass
  // — it opens the step early …", which reads as a report of what happened.
  const at = Date.UTC(2026, 10, 1, 12)
  const base = initialState()
  const state: AppState = {
    ...base,
    onboarded: true,
    stepId: 'lean',
    baseStepId: 'lean',
    unlocked: STEPS.filter((s) => s.order <= STEP_BY_ID.lean.order).map((s) => s.id),
  }
  const frog: Session = {
    id: 'frog-attempts',
    startedAt: at,
    endedAt: at + 600_000,
    workoutName: 'Session',
    workoutKind: 'auto',
    stepId: 'lean',
    sets: [12, 7].map((value, i) => ({
      exerciseId: 'frog-stand',
      kind: 'hold' as const,
      value,
      target: 10,
      section: 'main' as const,
      at: at + i * 60_000,
    })),
  }

  it('says nothing is verified, and puts the evidence as a condition', () => {
    const line = debriefSession(state, state, frog).find((d) => /Frog Stand attempts/.test(d.text))
    expect(line?.kind).toBe('info')
    expect(line?.text).toMatch(/none of it verified yet/)
    expect(line?.text).not.toMatch(/Held clean/)
    // The frog stand is verified by its replay checklist, not the pose check.
    expect(line?.text).not.toMatch(/camera pass/)
  })
})

describe('a due re-test happens inside the session', () => {
  // Found by simulating the athlete the hold screen asks for: one who stops
  // every set at its call logs only lower bounds, so their target sat on the
  // last measured number until they chose a separate max test — 5s for twelve
  // weeks while the hold grew from 8s to 30s.
  const obedient = (extra: Session[] = []) =>
    athlete('tuck', {
      sessions: [
        ...[24, 21, 19, 17, 14, 12, 10, 7, 5].map((daysAgo) =>
          trainingDay(daysAgo, [6, 6, 6, 6].map((v, i) => hold('tuck-planche', v, at(daysAgo) + i * 60_000, { target: 6 })), {
            baseTargetSec: 6,
          }),
        ),
        ...extra,
      ],
    })

  it('queues one max clean hold at the bar, first in the main work', () => {
    const state = obedient()
    const plan = buildPlan(state, NOW)
    expect(plan.suggestMaxTest).toBe(true)
    expect(plan.queueRetest).toBe(true)
    const blocks = todaysSession(state, plan).blocks
    const first = blocks.find((b) => b.section === 'main')
    expect(first).toMatchObject({ role: 'attempt', retest: true, sets: 1, target: { kind: 'hold', sec: STEP_BY_ID.tuck.unlockSec } })
    expect(first?.note).toMatch(/re-measures/)
    // One maximal focus a day: no next-shape attempts beside it.
    expect(blocks.some((b) => b.role === 'bridge')).toBe(false)
  })

  it('is not queued again once a session has measured the hold', () => {
    const measured = trainingDay(3, [hold('tuck-planche', 14, at(3), { target: STEP_BY_ID.tuck.unlockSec }), hold('tuck-planche', 8, at(3) + 60_000, { target: 8 })])
    const state = obedient([measured])
    expect(readSignals(state, NOW).daysSinceMaxTest).toBe(3)
    const plan = buildPlan(state, NOW)
    expect(plan.queueRetest).toBe(false)
    // And the measurement re-anchors the working target above the old one.
    expect(adaptiveTarget(state, 'tuck', NOW)).toBeGreaterThan(6)
  })

  it('backs off for a week when it was offered and skipped', () => {
    // Re-queued at every session, a skipped re-test kept next-shape attempts
    // (never beside a max effort) out of all of them.
    const skipped = (daysAgo: number) =>
      trainingDay(daysAgo, [hold('tuck-planche', 6, at(daysAgo), { target: 6 })], { retestOffered: true, baseTargetSec: 6 })
    expect(buildPlan(obedient([skipped(3)]), NOW).queueRetest).toBe(false)
    expect(buildPlan(obedient([skipped(8)]), NOW).queueRetest).toBe(true)
    // Done, it is a measurement like any other.
    const done = trainingDay(3, [hold('tuck-planche', 14, at(3), { target: STEP_BY_ID.tuck.unlockSec })], { retestOffered: true })
    expect(readSignals(obedient([done]), NOW).daysSinceSkippedRetest).toBeNull()
  })

  it('measures a newly opened step soon, not three weeks after the test that opened it', () => {
    // The max test that unlocked advanced tuck measured the tuck.
    const unlockTest = trainingDay(4, [hold('tuck-planche', 21, at(4), { target: STEP_BY_ID.tuck.unlockSec })], {
      workoutKind: 'test',
      workoutName: 'Max test',
    })
    const promoted = { ...obedient([unlockTest]), stepId: 'advtuck' as const, unlocked: [...STEPS.filter((s) => s.order <= STEP_BY_ID.advtuck.order).map((s) => s.id)] }
    expect(readSignals(obedient([unlockTest]), NOW).daysSinceMaxTest).toBe(4)
    expect(readSignals(promoted, NOW).daysSinceMaxTest).toBeNull()
    expect(buildPlan(promoted, NOW).queueRetest).toBe(true)
  })

  it('never on a day a max effort is not allowed', () => {
    const plan = buildPlan(obedient(), NOW, { joints: 'good', energy: 'tired', at: NOW })
    expect(plan.challengeAllowed).toBe(false)
    expect(plan.queueRetest).toBe(false)
  })
})

describe('a max effort at the bar is not a missed working set', () => {
  // Found while checking the in-session re-test: the hit rate read every
  // main set against its target, and a max test's sets target the bar — so
  // after any max test the coach said "Most sets fell short last time —
  // easing the target back" and cut the target it had just re-measured.
  const bar = STEP_BY_ID.tuck.unlockSec
  const working = (daysAgo: number) =>
    trainingDay(daysAgo, [6, 6, 6, 6].map((v, i) => hold('tuck-planche', v, at(daysAgo) + i * 60_000, { target: 6 })))

  it('reads the hit rate past a max test, from the working sets before it', () => {
    const test = trainingDay(2, [hold('tuck-planche', 12, at(2), { target: bar }), hold('tuck-planche', 13, at(2) + 180_000, { target: bar })], {
      workoutKind: 'test',
      workoutName: 'Max test',
    })
    const state = athlete('tuck', { sessions: [working(6), working(4), test] })
    expect(readSignals(state, NOW).mainHitRate).toBe(1)
    expect(buildPlan(state, NOW).decisions.some((d) => /fell short/.test(d.text))).toBe(false)
  })

  it('counts only the working sets of a session that opened with an attempt', () => {
    const day = trainingDay(2, [
      hold('tuck-planche', 11, at(2), { target: bar }),
      ...[6, 6, 6].map((v, i) => hold('tuck-planche', v, at(2) + (i + 1) * 60_000, { target: 6 })),
    ])
    const state = athlete('tuck', { sessions: [working(6), day] })
    const sig = readSignals(state, NOW)
    expect(sig.mainHitRate).toBe(1)
    expect(sig.mainSetCount).toBe(3)
  })
})

describe('what the coach says about the target is the target', () => {
  // "You hit nearly every set last time — nudging the target up 7%" sat beside
  // the same 5s, session after session: the coach spoke from its factor, and
  // at five seconds 7% is a third of a second that rounding took.
  // The session reads the real clock, so this history is relative to it.
  const now = Date.now()
  const ago = (daysAgo: number) => now - daysAgo * DAY
  const hitEvery = (sec: number, lastSet = sec) =>
    athlete('tuck', {
      sessions: [6, 4, 2].map((daysAgo) => ({
        ...trainingDay(
          daysAgo,
          [sec, sec, sec, lastSet].map((v, i) => hold('tuck-planche', v, ago(daysAgo) + i * 60_000, { target: sec })),
          { baseTargetSec: sec },
        ),
        startedAt: ago(daysAgo),
        endedAt: ago(daysAgo) + 30 * 60_000,
      })),
    })

  it.each([
    [5, 5],
    [10, 10],
    [5, 9], // a last set taken past the call: the record moves
    [10, 16],
  ])('quotes the working target the session prescribes (%ss sets, last %ss)', (sec, lastSet) => {
    const state = hitEvery(sec, lastSet)
    const plan = buildPlan(state, now)
    const line = plan.decisions.find((d) => /hit nearly every set/.test(d.text))?.text
    expect(line).toBeDefined()
    const today = todaysSession(state, plan).blocks.find((b) => b.section === 'main' && b.role === 'skill')
    const sec_ = today?.target.kind === 'hold' ? today.target.sec : NaN
    // The number it ends on is today's target, and no percentage is promised.
    const quoted = [...line!.matchAll(/(\d+)s/g)].map((m) => Number(m[1]))
    expect(quoted[quoted.length - 1]).toBe(sec_)
    expect(line).not.toMatch(/%/)
    if (sec_ === sec) expect(line).not.toMatch(/→/)
  })
})

describe('found by an independent review of the 2026-11 changes', () => {
  // Each of these reached an athlete as a number or a sentence; the review
  // confirmed them with throwaway tests, and these keep them fixed.

  it('does not read last step’s next-shape attempts as this step’s missed working sets', () => {
    // Promoted to advanced tuck; the newest session with advanced tuck holds
    // is the tuck session that attempted it (3s, 2s, 2s against its 5s bar).
    const bridging = trainingDay(3, [
      hold('adv-tuck-planche', 3, at(3), { target: 5 }),
      hold('adv-tuck-planche', 2, at(3) + 60_000, { target: 5 }),
      hold('adv-tuck-planche', 2, at(3) + 120_000, { target: 5 }),
      hold('tuck-planche', 12, at(3) + 300_000, { target: 12 }),
    ])
    const promoted = athlete('advtuck', { sessions: [bridging] })
    const sig = readSignals(promoted, NOW)
    expect(sig.mainHitRate).toBeNull()
    expect(sig.lastWorkingTarget).toBeNull()
    expect(buildPlan(promoted, NOW).decisions.some((d) => /fell short/.test(d.text))).toBe(false)
  })

  it('quotes the coach’s own last target, not a template’s fixed one', () => {
    const coach = trainingDay(5, [15, 15, 15].map((v, i) => hold('tuck-planche', v, at(5) + i * 60_000, { target: 15 })), {
      baseTargetSec: 15,
    })
    const template = trainingDay(2, [6, 6, 6, 6].map((v, i) => hold('tuck-planche', v, at(2) + i * 60_000, { target: 6 })), {
      workoutKind: 'template',
      workoutName: 'Setup Practice',
    })
    expect(readSignals(athlete('tuck', { sessions: [coach, template] }), NOW).lastWorkingTarget).toBe(15)
  })

  it('queues the in-session max hold only on its cadence, whatever a plateau suggests', () => {
    // A plan whose re-test clock says three days: due or not is the clock's
    // call, not the plateau's.
    // Verified holds swinging 5–13s around a level line: a measurement-noise
    // plateau, which suggests a max test. The last max hold (9s, as level as
    // the rest) was three days ago.
    const pattern = [9, 13, 5]
    const noisy = [30, 27, 24, 21, 18, 15, 12, 9, 6].map((daysAgo, i) =>
      trainingDay(daysAgo, [hold('tuck-planche', pattern[i % 3], at(daysAgo), { target: 8, endReason: 'effort', form: verified(pattern[i % 3]) })], {
        baseTargetSec: 8,
      }),
    )
    const measured = trainingDay(3, [hold('tuck-planche', 9, at(3), { target: STEP_BY_ID.tuck.unlockSec, form: verified(9) })])
    const state = athlete('tuck', { sessions: [...noisy, measured] })
    const plan = buildPlan(state, NOW)
    expect(readSignals(state, NOW).daysSinceMaxTest).toBe(3)
    expect(plan.plateau?.suggestMaxTest).toBe(true)
    expect(plan.suggestMaxTest).toBe(true)
    expect(plan.queueRetest).toBe(false)
  })
})

describe('a hold stopped at its call is a floor, not a measurement', () => {
  const key = 'tuck-planche'
  const set = (value: number, target: number, overrides: Partial<SetLog> = {}): SetLog => ({
    exerciseId: key,
    kind: 'hold',
    value,
    target,
    section: 'main',
    at: at(3),
    ...overrides,
  })
  const one = (sets: SetLog[]) => trainingDay(3, sets)

  it('reads the best set, so a later set falling short does not make it a measurement', () => {
    const stopped = [set(7.4, 8, { calledAtTarget: true }), set(7.2, 8, { calledAtTarget: true }), set(6, 8)]
    expect(sessionLearningPoint(one(stopped), 'tuck')).toEqual({ value: 8, floorAt: 8 })
    // A set held past its target is the measurement, whatever the others did.
    expect(sessionLearningPoint(one([...stopped, set(11, 8)]), 'tuck')).toEqual({ value: 11, floorAt: null })
  })

  it('takes the athlete’s word for why a hold ended', () => {
    expect(stoppedAtTarget(set(8, 8), 'tuck')).toBe(true)
    expect(stoppedAtTarget(set(8, 8, { endReason: 'effort' }), 'tuck')).toBe(false)
    expect(stoppedAtTarget(set(8, 8, { endReason: 'balance' }), 'tuck')).toBe(false)
    expect(stoppedAtTarget(set(5, 8, { endReason: 'target' }), 'tuck')).toBe(true)
    // A maximal effort at the bar is never a floor.
    expect(stoppedAtTarget(set(9, STEP_BY_ID.tuck.unlockSec, { calledAtTarget: true }), 'tuck')).toBe(false)
    // Done as prescribed is a different question: the base it completed still holds the next one up.
    expect(sessionTargetCap(one([set(8, 8, { endReason: 'effort' })]), 'tuck', null)).toBe(8)
  })

  it('follows a higher reading at once and waits for a second lower one', () => {
    const points = (values: (number | string)[]) =>
      values.map((v, i) => (typeof v === 'string' ? { at: i, value: Number(v.slice(1)), cappedAt: 3 } : { at: i, value: v }))
    expect(measuredLevel(points([5, 5, 8.4]))).toBe(8.4)
    expect(measuredLevel(points([10, 10, 7]))).toBe(10)
    expect(measuredLevel(points([10, 7, 7]))).toBe(7)
    expect(measuredLevel(points([5, 'F9', 'F9']))).toBe(5)
    expect(measuredLevel(points(['F3']))).toBeNull()
  })

  it('names the measurement, not the hit rate, when it lifts the target', () => {
    const coachDay = (daysAgo: number, sets: SetLog[]) => trainingDay(daysAgo, sets, { baseTargetSec: 5 })
    const stoppedAt5 = (daysAgo: number) =>
      [0, 1, 2].map((i) => set(4.6, 5, { at: at(daysAgo) + i * 60_000, calledAtTarget: true }))
    const sessions = [
      ...[16, 14, 12, 10, 8, 6].map((d) => coachDay(d, stoppedAt5(d))),
      coachDay(2, [...stoppedAt5(2), set(18.6, 5, { at: at(2) + 600_000 })]),
    ]
    const plan = buildPlan(athlete('tuck', { sessions }), NOW)
    const text = plan.decisions.map((d) => d.text).join(' ')
    expect(text).toMatch(/Your 18\.6s hold measured you well past your 5s working target, so the target moves 5s → \d+s\./)
    expect(text).not.toMatch(/You hit nearly every set last time — the working target moves/)
  })

  it('does not call a bigger target "clean hold grew"', () => {
    const filmed = (value: number, target: number, daysAgo: number) =>
      trainingDay(daysAgo, [set(value, target, { at: at(daysAgo), calledAtTarget: value <= target, form: { ...verified(value), auto: { issues: [], confidence: 0.9, cleanSeconds: value, cleanRatio: 1 } } })])
    const grew = (prevSession: Session, session: Session) =>
      debriefSession(athlete('tuck', { sessions: [prevSession] }), athlete('tuck', { sessions: [prevSession, session] }), session).some((d) =>
        /clean hold grew/.test(d.text),
      )
    // A technique day stopped at 2s, then an intensity day stopped at 4s.
    expect(grew(filmed(2, 2, 5), filmed(4, 4, 3))).toBe(false)
    // Held past the target both times: that is the hold growing.
    expect(grew(filmed(5, 3, 5), filmed(7, 4, 3))).toBe(true)
  })
})

describe('found by a review of the floor rule', () => {
  const key = 'tuck-planche'
  const set = (value: number, target: number, overrides: Partial<SetLog> = {}): SetLog => ({
    exerciseId: key,
    kind: 'hold',
    value,
    target,
    section: 'main',
    at: at(3),
    ...overrides,
  })
  // Timed by the player's stopwatch: the player records whether it came down at the call.
  const timed = { timing: { method: 'stopwatch' as const } }
  const stoppedDay = (daysAgo: number, target: number, base = target) =>
    trainingDay(
      daysAgo,
      [0, 1, 2].map((k) => set(target - 0.4, target, { at: at(daysAgo) + k * 60_000, calledAtTarget: true })),
      { baseTargetSec: base },
    )

  it('lets old scatter go once the athlete is measured again', () => {
    // Six scattered holds to the limit months ago, then weeks of holds
    // stopped at the call: the last measurements were scattered, so noisy —
    // and the re-test that settles it is queued anyway (next test).
    // (The swing is v2.test's noise fixture, three months earlier.)
    const scattered = [8, 14, 5, 13, 5, 8]
    const old = [146, 135, 125, 114, 102, 93].map((d, i) => trainingDay(d, [set(scattered[i], 4, { at: at(d), endReason: 'effort' })]))
    const recent = [26, 23, 20, 18, 16, 13, 11, 9, 6].map((d) => stoppedDay(d, 7))
    expect(readSignals(athlete('tuck', { sessions: [...old, ...recent] }), NOW).noisy).toBe(true)
    // Then a max clean hold: the scatter from months before stops counting.
    const retest = trainingDay(3, [set(9, STEP_BY_ID.tuck.unlockSec, { at: at(3) })])
    const sig = readSignals(athlete('tuck', { sessions: [...old, ...recent, retest] }), NOW)
    expect(sig.noisy).toBe(false)
  })

  it('never lets scattered readings hold back the max clean hold that would settle them', () => {
    const scattered = [8, 13, 7, 12, 8, 13, 7, 12, 8]
    const sessions = [24, 21, 19, 17, 14, 12, 10, 7, 3].map((d, i) =>
      trainingDay(d, [set(scattered[i], 6, { at: at(d), endReason: 'effort' })]),
    )
    const plan = buildPlan(athlete('tuck', { sessions }), NOW)
    expect(plan.signals.noisy).toBe(true)
    expect(plan.challengeAllowed).toBe(true)
    expect(plan.queueRetest).toBe(true)
  })

  it('measures a session by its max effort, not by sets the call lifted to their target', () => {
    // Re-tested at the bar at 9s; the working sets after it failed, but within the allowance of their call.
    const retest = trainingDay(3, [
      set(9, STEP_BY_ID.tuck.unlockSec, { at: at(3), ...timed }),
      ...[1, 2, 3].map((k) => set(6.5, 11, { at: at(3) + k * 60_000, calledAtTarget: true, ...timed })),
    ])
    expect(sessionLearningPoint(retest, 'tuck')).toEqual({ value: 9, floorAt: null })
  })

  it('reads a breakdown the camera saw as a measurement, not a floor', () => {
    const auto = { issues: [], confidence: 0.9, cleanSeconds: 8, cleanRatio: 0.8 }
    const sagged = set(10, 10, { form: { rating: 'clean', confirmed: true, flightConfirmed: true, auto } })
    expect(stoppedAtTarget(sagged, 'tuck')).toBe(false)
    const day = trainingDay(3, [sagged])
    expect(sessionLearningPoint(day, 'tuck')).toEqual({ value: 8, floorAt: null })
    // Even when the athlete said it ended at the target: the camera they confirmed saw it go at 8s.
    expect(stoppedAtTarget({ ...sagged, endReason: 'target' }, 'tuck')).toBe(false)
    // Verified with one flag: still the camera's measurement of the clean hold.
    const flagged = set(10, 10, {
      form: { rating: 'clean', confirmed: true, flightConfirmed: true, auto: { ...auto, issues: ['sag'] } },
    })
    const flaggedDay = trainingDay(3, [flagged])
    expect(qualifyingValueIsFloor(flaggedDay, 'tuck', qualifyingSessionValue(flaggedDay, 'tuck'))).toBe(false)
  })

  it('reads the weaker side’s best for a unilateral hold', () => {
    const one = STEP_BY_ID.oneleg.keyExerciseId
    const side = (value: number, target: number, s: 'left' | 'right', extra: Partial<SetLog> = {}) =>
      set(value, target, { exerciseId: one, side: s, form: verified(value), ...extra })
    // Left stopped at its 7s call twice; right went past it, then fell short once.
    const day = trainingDay(
      3,
      [side(7, 7, 'left', { calledAtTarget: true }), side(7, 7, 'left', { calledAtTarget: true }), side(9, 7, 'right'), side(7, 8, 'right')],
      { stepId: 'oneleg' },
    )
    expect(qualifyingSessionValue(day, 'oneleg')).toBe(7)
    expect(qualifyingValueIsFloor(day, 'oneleg', 7)).toBe(true)
  })

  it('does not let a reading from months before hold the cap up', () => {
    // Re-tested at 16s, then two months of holds stopped at an 8s call.
    const retest = trainingDay(70, [set(16, STEP_BY_ID.tuck.unlockSec, { at: at(70) })])
    const since = [60, 50, 40, 30, 20, 12, 6].map((d) => stoppedDay(d, 8))
    const state = athlete('tuck', { sessions: [retest, ...since] })
    expect(capacityOn(state, 'tuck')).toBe(8)
    // Fresh, the same reading still stands over the floors.
    const recent = athlete('tuck', { sessions: [trainingDay(20, [set(16, STEP_BY_ID.tuck.unlockSec, { at: at(20) })]), ...[12, 6].map((d) => stoppedDay(d, 8))] })
    expect(capacityOn(recent, 'tuck')).toBe(16)
  })

  it('keeps working targets below the bar, so a working set is never read as a max effort', () => {
    const full = STEP_BY_ID.full
    const sessions = [9, 6, 3].map((d) =>
      trainingDay(d, [set(15, full.unlockSec, { exerciseId: full.keyExerciseId, at: at(d) })], { stepId: 'full' }),
    )
    const state = athlete('full', { sessions })
    for (const factor of [0.7, 1, 1.25, 1.3]) expect(workingTargetSec(state, 'full', factor, NOW)).toBeLessThan(full.unlockSec)
  })

  it('takes the athlete’s reason over the call when a hold ended at their limit', () => {
    const balance = set(6, 10, { calledAtTarget: true, endReason: 'balance', ...timed })
    expect(capacityReading(balance)).toBe(6)
    expect(sessionLearningPoint(trainingDay(3, [balance]), 'tuck')).toEqual({ value: 6, floorAt: null })
  })

  it('reads the walk back to the phone as part of the stop, not as extra hold', () => {
    // The app assumes a 5s walk; this athlete takes about 7s. Down at a 5s
    // call, the stopwatch stops 7.3s after it: 2.3s over, and no call flag.
    const assumed = { timing: { method: 'stopwatch' as const, allowance: 'walk-back' as const, allowanceSec: 5 } }
    const slowWalk = set(7.3, 5, { raw: 12.3, ...assumed })
    expect(stoppedAtTarget(slowWalk, 'tuck')).toBe(true)
    // Held well past the call: a measurement.
    expect(stoppedAtTarget(set(9, 5, { raw: 14, ...assumed }), 'tuck')).toBe(false)
    // With the walk measured at 7.5s, the allowance already covers it: 2s over is real.
    const measured = { timing: { method: 'stopwatch' as const, allowance: 'walk-back' as const, allowanceSec: 7.5 } }
    expect(stoppedAtTarget(set(7, 5, { raw: 14.5, ...measured }), 'tuck')).toBe(false)
    // A next-shape attempt stopped at its call by the same slow walker is a floor too.
    const bridge = trainingDay(3, [set(7.2, 5, { exerciseId: STEP_BY_ID.advtuck.keyExerciseId, raw: 12.2, ...assumed })])
    expect(sessionLearningPoint(bridge, 'advtuck').floorAt).toBe(5)
  })

  it('does not read a quick walker’s filmed stop at the call as a breakdown', () => {
    // Walks 2s against the assumed 5s: the stopwatch nets 1.1s of a 3s target.
    // A hold stopped at its call is analysed up to the target, and the camera
    // they confirmed saw it clean to there. Down at the call: a floor.
    const filmed = set(1.1, 3, {
      calledAtTarget: true,
      raw: 6.1,
      timing: { method: 'stopwatch', allowance: 'walk-back', allowanceSec: 5 },
      form: { rating: 'clean', confirmed: true, flightConfirmed: true, auto: { issues: [], confidence: 0.9, cleanSeconds: 3, cleanRatio: 1 } },
    })
    expect(stoppedAtTarget(filmed, 'tuck')).toBe(true)
    expect(sessionLearningPoint(trainingDay(3, [filmed]), 'tuck')).toEqual({ value: 3, floorAt: 3 })
  })

  it('tells an athlete whose stopwatch has reached the bar that the camera is what is missing', () => {
    // Max clean holds of 23s on the 20s bar, never filmed: the step cannot open.
    const unfilmed = [24, 3].map((d) => trainingDay(d, [set(d === 3 ? 23 : 21, STEP_BY_ID.tuck.unlockSec, { at: at(d) })]))
    const sessions = [...[20, 17, 13, 10, 7].map((d) => stoppedDay(d, 11)), ...unfilmed]
    const text = buildPlan(athlete('tuck', { sessions }), NOW)
      .decisions.map((d) => d.text)
      .join(' ')
    expect(text).toMatch(/On the stopwatch your holds have reached about 2\ds, past the 20s bar\. Advanced Tuck opens on a hold the camera has checked, and the camera has not checked one that long/)
    // Filmed and verified close to the bar: the unlock attempt says it instead.
    const filmed = [24, 3].map((d) => trainingDay(d, [set(18, STEP_BY_ID.tuck.unlockSec, { at: at(d), form: verified(18) })]))
    const verifiedText = buildPlan(athlete('tuck', { sessions: [...[20, 17, 13, 10, 7].map((d) => stoppedDay(d, 11)), ...filmed] }), NOW)
      .decisions.map((d) => d.text)
      .join(' ')
    expect(verifiedText).not.toMatch(/On the stopwatch your holds/)
  })

  it('says only what is true about the camera and the stopwatch level', () => {
    const bar = STEP_BY_ID.tuck.unlockSec
    const unfilmedMax = (d: number, v: number) => trainingDay(d, [set(v, bar, { at: at(d) })])
    // Working sets filmed and passing; the max holds past the bar never filmed.
    const filmedWork = [20, 17, 13, 10, 7].map((d) =>
      trainingDay(d, [0, 1, 2].map((k) => set(10.6, 11, { at: at(d) + k * 60_000, calledAtTarget: true, form: verified(10.6) })), { baseTargetSec: 11 }),
    )
    const text = (sessions: Session[], checkIn?: CheckIn, when = NOW) =>
      buildPlan(athlete('tuck', { sessions }), when, checkIn)
        .decisions.map((d) => d.text)
        .join(' ')
    const sessions = [...filmedWork, unfilmedMax(24, 21), unfilmedMax(3, 23)]
    expect(text(sessions)).toMatch(/the camera has not checked one that long/)
    expect(text(sessions)).not.toMatch(/have not passed the check/)
    // Months later, the old holds are not "your holds".
    expect(text(sessions, undefined, NOW + 130 * DAY)).not.toMatch(/On the stopwatch your holds/)
    // A day the rails cancel max efforts does not ask for one.
    expect(text(sessions, { joints: 'pain', energy: 'ok', at: NOW, regions: ['elbow'] })).not.toMatch(/On the stopwatch your holds/)
  })

  it('tells a frog stand athlete the step opens on their own replay review', () => {
    const frog = STEP_BY_ID.frog
    const sessions = [24, 3].map((d) =>
      trainingDay(d, [set(frog.unlockSec + 2, frog.unlockSec, { exerciseId: frog.keyExerciseId, at: at(d) })], { stepId: 'frog' }),
    )
    const text = buildPlan(athlete('frog', { sessions }), NOW)
      .decisions.map((d) => d.text)
      .join(' ')
    expect(text).toMatch(/opens on a filmed hold you have reviewed against the checklist/)
    expect(text).not.toMatch(/camera has checked/)
  })

  it('names a measurement only on the first plan after it', () => {
    // Re-tested at 13s nine days ago; the targets since worked from it, and the last day was an easy 5s.
    const sessions = [
      ...[20, 18, 16].map((d) => stoppedDay(d, 5)),
      trainingDay(9, [set(13, STEP_BY_ID.tuck.unlockSec, { at: at(9) })]),
      stoppedDay(7, 8),
      stoppedDay(5, 8),
      stoppedDay(2, 5, 8),
    ]
    const text = buildPlan(athlete('tuck', { sessions }), NOW)
      .decisions.map((d) => d.text)
      .join(' ')
    expect(text).not.toMatch(/measured you well past/)
  })

  it('says holds were stopped at the call only when they mostly were', () => {
    const full = STEP_BY_ID.full.keyExerciseId
    const filmed = (daysAgo: number, value: number, target: number, extra: Partial<SetLog> = {}) =>
      trainingDay(daysAgo, [set(value, target, { exerciseId: full, at: at(daysAgo), form: verified(value), ...extra })], {
        stepId: 'full',
      })
    // Two holds to the limit and one stopped at its call: too few measured for a rate, but not because of the call.
    const mostlyMeasured = athlete('full', {
      sessions: [filmed(12, 3.6, 2, timed), filmed(8, 3.8, 2, timed), filmed(4, 2, 2, { calledAtTarget: true, ...timed })],
    })
    const forecast = forecastUnlock(mostlyMeasured, 'full', NOW)
    expect(forecast.kind).toBe('insufficient')
    expect(forecast.kind === 'insufficient' ? forecast.need : '').not.toMatch(/target call/)
    const mostlyStopped = athlete('full', {
      sessions: [12, 10, 8, 6, 4].map((d) => filmed(d, 2, 2, { calledAtTarget: true, ...timed })),
    })
    const stopped = forecastUnlock(mostlyStopped, 'full', NOW)
    expect(stopped.kind === 'insufficient' ? stopped.need : stopped.kind).toMatch(/target call/)
  })
})

describe('the measure-your-walk card', () => {
  const walked = (daysAgo: number): Session =>
    trainingDay(daysAgo, [
      { exerciseId: 'tuck-planche', kind: 'hold', value: 6, raw: 11, target: 7, section: 'main', at: at(daysAgo), timing: { method: 'stopwatch', allowance: 'walk-back', allowanceSec: 5 } },
    ])
  const base = initialState()

  it('shows after three sessions with the assumed walk taken off, and not before', () => {
    expect(walkMeasureDue({ settings: base.settings, sessions: [walked(9), walked(6)] })).toBe(false)
    expect(walkMeasureDue({ settings: base.settings, sessions: [walked(9), walked(6), walked(3)] })).toBe(true)
  })

  it('never shows once the walk is measured, or with the phone within reach', () => {
    const sessions = [walked(9), walked(6), walked(3)]
    expect(walkMeasureDue({ settings: { ...base.settings, walkBackSec: 3.4 }, sessions })).toBe(false)
    expect(walkMeasureDue({ settings: { ...base.settings, phoneWithinReach: true }, sessions })).toBe(false)
  })
})

describe('found by a review of the walk rule', () => {
  const key = 'tuck-planche'
  const set = (value: number, target: number, overrides: Partial<SetLog> = {}): SetLog => ({
    exerciseId: key,
    kind: 'hold',
    value,
    target,
    section: 'main',
    at: at(3),
    ...overrides,
  })
  const walked = (allowanceSec: number) => ({
    timing: { method: 'stopwatch' as const, allowance: 'walk-back' as const, allowanceSec },
  })
  const camera = (cleanSeconds: number, issues: FormIssue[] = []): Partial<SetLog> => ({
    form: { rating: 'clean', confirmed: true, flightConfirmed: true, auto: { issues, confidence: 0.9, cleanSeconds, cleanRatio: 1 } },
  })

  it('gives only the assumed walk room for a slow walk, never a measured one', () => {
    // Measured at 2.5s, the slowest of three: 4s past an 8s target is held past the call.
    expect(stoppedAtTarget(set(12, 8, { raw: 14.5, ...walked(2.5) }), 'tuck')).toBe(false)
    // Under the assumed 5s, 2.5s over could be a 7.5s walk: still a floor.
    expect(stoppedAtTarget(set(10.5, 8, { raw: 15.5, ...walked(5) }), 'tuck')).toBe(true)
  })

  it('believes the camera that saw a hold go well past its call', () => {
    // Held a 2s full planche to 4.5s, filmed: the walk band cannot hide it.
    const full = STEP_BY_ID.full.keyExerciseId
    const past = set(4.5, 2, { exerciseId: full, raw: 9.5, ...walked(5), ...camera(4.5) })
    expect(stoppedAtTarget(past, 'full')).toBe(false)
    // A breakdown after the target, at 11.2s of a 10s target, is the camera's measurement too.
    expect(stoppedAtTarget(set(12.5, 10, { raw: 17.5, ...walked(5), ...camera(11.2) }), 'tuck')).toBe(false)
    // And in the verified series, where one secondary flag still qualifies.
    const day = trainingDay(3, [set(4.5, 2, { exerciseId: full, raw: 9.5, ...walked(5), ...camera(4.5, ['sag']) })], { stepId: 'full' })
    expect(qualifyingValueIsFloor(day, 'full', qualifyingSessionValue(day, 'full'))).toBe(false)
  })

  it('reads a quick walker’s filmed stop at the call as a floor in the verified series too', () => {
    const filmed = set(1.1, 3, { calledAtTarget: true, raw: 6.1, ...walked(5), ...camera(3) })
    const day = trainingDay(3, [filmed])
    expect(qualifyingValueIsFloor(day, 'tuck', qualifyingSessionValue(day, 'tuck'))).toBe(true)
    // Not flagged, the camera analysed only the 1.1s credited and saw it clean to the end:
    // no breakdown, so it says nothing about where the hold ended.
    const short = set(1.1, 3, { raw: 6.1, ...walked(5), ...camera(1.1) })
    expect(stoppedAtTarget({ ...short, form: { ...short.form!, auto: { ...short.form!.auto!, cleanRatio: 1 } } }, 'tuck')).toBe(false)
  })

  it('does not take footage that ran out for a breakdown', () => {
    // Down at the 5s call, logged 3s net of a quick walk; the recording started
    // half a second late, so the check ran to 4.5s and saw it clean to the end.
    // One secondary flag: verified, not trusted. No breakdown was seen, so the
    // camera says nothing about where the hold ended — the call flag does.
    const late = set(3, 5, {
      calledAtTarget: true,
      raw: 8,
      recordingOffsetSec: 0.5,
      ...walked(5),
      ...camera(4.5, ['sag']),
    })
    const day = trainingDay(3, [{ ...late, form: { ...late.form!, auto: { ...late.form!.auto!, cleanRatio: 1 } } }])
    expect(qualifyingValueIsFloor(day, 'tuck', qualifyingSessionValue(day, 'tuck'))).toBe(true)
  })

  it('counts a slow walker’s stops at the call as the prescription done', () => {
    // Every set 2s over its 8s target with no flag: completed, so the next base holds.
    const day = trainingDay(3, [0, 1, 2].map((k) => set(10, 8, { at: at(3) + k * 60_000, raw: 15, ...walked(5) })))
    expect(sessionTargetCap(day, 'tuck', null)).toBe(8)
  })

  it('never raises a working set to the bar between sets', () => {
    const tuck = STEP_BY_ID.tuck
    const next = adviseNextHold(17, [{ value: 26, target: 17 }], setToSetCeiling(tuck, tuck.keyExerciseId))
    expect(next.target).toBeLessThan(tuck.unlockSec)
    expect(isBarAttempt(set(next.target, next.target), 'tuck')).toBe(false)
  })

  it('does not lift a hold re-timed from its video or edited down', () => {
    expect(capacityReading(set(8.2, 10, { calledAtTarget: true, timing: { method: 'video' } }))).toBe(8.2)
    expect(capacityReading(set(6, 10, { calledAtTarget: true, timing: { method: 'edited' } }))).toBe(6)
  })
})

describe('found by a review of the camera window', () => {
  const key = 'tuck-planche'
  const set = (value: number, target: number, overrides: Partial<SetLog> = {}): SetLog => ({
    exerciseId: key,
    kind: 'hold',
    value,
    target,
    section: 'main',
    at: at(3),
    ...overrides,
  })
  const walked = { timing: { method: 'stopwatch' as const, allowance: 'walk-back' as const, allowanceSec: 5 } }
  // A reading as the form check writes it: clean time over the window it analysed.
  const read = (cleanSeconds: number, analysedSec: number, extra: Partial<AutoForm> = {}): Partial<SetLog> => ({
    form: {
      rating: 'clean',
      confirmed: true,
      flightConfirmed: true,
      auto: { issues: [], confidence: 0.9, cleanSeconds, cleanRatio: Math.min(1, cleanSeconds / analysedSec), analysedSec, ...extra },
    },
  })

  it('does not take the end of the camera’s window for the end of the hold', () => {
    // Down at the 5s call, logged 3s net of a quick walk; the recording started
    // half a second late, so the check covered 4.5s of clip and saw it clean.
    const late = set(3, 5, { calledAtTarget: true, raw: 8, recordingOffsetSec: 0.5, ...walked, ...read(4.5, 4.5) })
    expect(capacityReading(late)).toBe(5)
    expect(sessionLearningPoint(trainingDay(3, [late]), 'tuck')).toEqual({ value: 5, floorAt: 5 })
    // The recording stopped at 7s of a 10s window, clean to its last frame
    // (the judge's ratio is over the filmed part, so 1).
    const cut = set(8, 10, { calledAtTarget: true, raw: 13, ...walked, ...read(7, 10, { unfilmedSec: 3, cleanRatio: 1 }) })
    expect(capacityReading(cut)).toBe(10)
    expect(stoppedAtTarget(cut, 'tuck')).toBe(true)
    // Footage ending a tenth short of the target, too little to be disclosed
    // as unfilmed: the judge's ratio over what it filmed is 1, so no breakdown.
    const short = set(3, 5, { calledAtTarget: true, raw: 8, ...walked, ...read(4.9, 5, { cleanRatio: 1 }) })
    expect(capacityReading(short)).toBe(5)
  })

  it('reads the camera in hold time when the recording started late', () => {
    // A 6.5s walker down at the 10s call: 10.3s of hold is 9.8s of clip.
    const slow = set(11.8, 10, { raw: 16.8, recordingOffsetSec: 0.5, ...walked, ...read(9.8, 11.3) })
    expect(stoppedAtTarget(slow, 'tuck')).toBe(true)
  })

  it('reads the trend from the camera when it has enough, not pooled with the stopwatch', () => {
    // A slow walker's unfilmed max holds read two seconds long; the filmed ones
    // after them are right, and rising. Pooled, that looked like a decline.
    const bar = STEP_BY_ID.tuck.unlockSec
    const unfilmed = [30, 26, 22].map((d, i) => trainingDay(d, [set([10, 10.5, 11][i], bar, { at: at(d) })]))
    const filmed = [18, 14, 10, 6].map((d, i) => {
      const v = [9.2, 9.6, 10, 10.4][i]
      return trainingDay(d, [set(v, bar, { at: at(d), ...read(v, v) })])
    })
    expect(readSignals(athlete('tuck', { sessions: [...unfilmed, ...filmed] }), NOW).trendPerWeek!).toBeGreaterThan(0.5)
  })

  it('does not count a breakdown the camera saw as the target done', () => {
    // A 7s walker failing at 9.5s of a 10s target logs 11.5s with no call flag.
    const failed = set(11.5, 10, { raw: 16.5, ...walked, ...read(9.5, 11.5) })
    expect(sessionTargetCap(trainingDay(3, [failed]), 'tuck', null)).toBeNull()
  })

  it('gives a measured walk of exactly five seconds no room for a slow one', () => {
    const measured = { timing: { method: 'stopwatch' as const, allowance: 'walk-back' as const, allowanceSec: 5, walkMeasured: true } }
    expect(stoppedAtTarget(set(10.5, 8, { raw: 15.5, ...measured }), 'tuck')).toBe(false)
    expect(stoppedAtTarget(set(10.5, 8, { raw: 15.5, ...walked }), 'tuck')).toBe(true)
  })

  it('says what is missing from the filmed max holds, not just that they were filmed', () => {
    const bar = STEP_BY_ID.tuck.unlockSec
    const unfilmed = (d: number, v: number) => trainingDay(d, [set(v, bar, { at: at(d) })])
    const text = (sessions: Session[]) =>
      buildPlan(athlete('tuck', { sessions }), NOW)
        .decisions.map((d) => d.text)
        .join(' ')
    // A filmed max hold that passed at 14s, and longer ones never filmed.
    const passed = trainingDay(17, [set(14, bar, { at: at(17), form: verified(14) })])
    const withPass = text([passed, unfilmed(10, 18), unfilmed(3, 19)])
    expect(withPass).toMatch(/On the stopwatch your holds/)
    expect(withPass).not.toMatch(/have not passed the check/)
    expect(withPass).toMatch(/has not checked one that long/)
    // A filmed max hold the check failed: that is what to look at.
    const failed = trainingDay(17, [set(18, bar, { at: at(17), form: { rating: 'clean', confirmed: true, flightConfirmed: true, auto: { issues: ['arms'], confidence: 0.9, cleanSeconds: 0, cleanRatio: 0 } } })])
    expect(text([failed, unfilmed(10, 18), unfilmed(3, 19)])).toMatch(/have not passed the check yet/)
  })
})


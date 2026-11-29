import { describe, expect, it } from 'vitest'
import type { AppState, CheckIn, FormCheck, FormIssue, Session, SetLog, Workout } from '../types'
import { BODY_REGIONS } from '../types'
import { EXERCISE_BY_ID } from '../data/exercises'
import { STEP_BY_ID } from '../data/progressions'
import { initialState, normalizeState, rebuildDerivedState, reconcileAchievements, skipToStep } from './store'
import { defaultGym, defaultPrefs } from './gym/state'
import { applySession } from './engine'
import {
  bestHoldPractice,
  formEvidenceCoversArms,
  passesProgressionFormCheck,
  progressionCredit,
  progressionRelevantIssues,
  qualifyingProgress,
  sessionLearningValue,
  trainingSetValue,
} from './progression'
import {
  MATERIAL_TOLERANCE,
  POSE_PROFILES,
  bandedScore,
  bridgeKeypointGaps,
  chooseSampleCount,
  coarseElbow,
  computeFormScore,
  elbowSlack,
  gradeCoverage,
  hasVerifiableHoldDuration,
  materialIssuesForReading,
  plancheArmAngle,
  signedElbowBend,
  pickFixFirst,
  poseKeypointsAtTime,
  replayKeypointsAtTime,
  reliableJointAngle,
  selectSideViewLeg,
  suppressBilateralCollisions,
  suppressIsolatedMetricSpikes,
  stabilizeKeypointSpikes,
  sustainedCleanSeconds,
  sustainedMinimum,
  sustainedMaterialIssues,
  sustainedObservableCleanSeconds,
  sustainedTypical,
  trimTerminalDismountFrames,
  unrotateKeypoints,
} from './poseForm'
import { apparentBodyWidthRatio, MAX_SIDE_VIEW_RATIO } from './poseBackend'
import {
  armStats,
  buildPlan,
  debriefSession,
  equipmentAdvice,
  formatStrategyEvidence,
  pickStrategy,
  previousTrainedStep,
  rewardFor,
  STRATEGY_BY_ID,
} from './coach'
import {
  adaptiveTarget,
  describeTarget,
  estimateMinutes,
  mainHoldSets,
  painSafeRecoveryWorkout,
  primaryTargetBlock,
  todaysSession,
} from '../data/workouts'
import { validateImport } from './exportImport'
import { restoredSessionSetup } from './draft'
import { buildSampleState } from '../data/sample'
import { ACHIEVEMENTS, ACHIEVEMENT_VERSION } from '../data/achievements'
import { ownsCameraAttempt, selectRecorderMime } from './recorder'
import { observedRestSec, readSignals, robustSlopePerWeek, trustedCameraEvidence } from './signals'
import {
  creditedHoldSeconds,
  leadInSecondsFor,
  stopLatencySecondsFor,
  stopSetupCredits,
} from './sessionTiming'

const DAY = 86_400_000

function state(stepId: AppState['stepId'] = 'foundations'): AppState {
  return {
    ...initialState(),
    onboarded: true,
    stepId,
    baseStepId: stepId,
    unlocked: [stepId],
  }
}

function form(
  rating: FormCheck['rating'] = 'clean',
  confirmed = true,
  cameraIssues: FormIssue[] = [],
  confidence = 0.9,
  cleanSeconds?: number,
  cleanRatio?: number,
): FormCheck {
  return {
    rating,
    confirmed,
    flightConfirmed: true,
    auto: { issues: cameraIssues, confidence, cleanSeconds, cleanRatio },
  }
}

function log(
  exerciseId: string,
  value: number,
  overrides: Partial<SetLog> = {},
): SetLog {
  return {
    exerciseId,
    kind: 'hold',
    value,
    target: value,
    section: 'main',
    at: Date.now(),
    ...overrides,
  }
}

function session(
  stepId: AppState['stepId'],
  sets: SetLog[],
  overrides: Partial<Session> = {},
): Session {
  const at = overrides.startedAt ?? Date.now()
  return {
    id: crypto.randomUUID(),
    startedAt: at,
    endedAt: at + 1_000,
    workoutName: 'Test session',
    workoutKind: 'test',
    stepId,
    sets,
    ...overrides,
  }
}

describe('progression hold timing', () => {
  const mainHolds = [
    'ppp-hold',
    'frog-stand',
    'tuck-planche',
    'adv-tuck-planche',
    'one-leg-planche',
    'straddle-planche',
    'full-planche',
  ]

  it.each(mainHolds)('uses the longer setup and stop allowance for %s', (exerciseId) => {
    expect(leadInSecondsFor(exerciseId)).toBe(8)
    expect(stopLatencySecondsFor(exerciseId, 2.3)).toBe(5)
  })

  it('keeps Planche Lean and non-progression holds on calibrated timing', () => {
    expect(leadInSecondsFor('planche-lean')).toBe(5)
    expect(stopLatencySecondsFor('planche-lean', 2.3)).toBe(2.3)
    expect(leadInSecondsFor('one-leg-lean')).toBe(5)
    expect(stopLatencySecondsFor('one-leg-lean', 2.3)).toBe(2.3)
  })

  it('drops the walk-back allowance only when the athlete says they do not walk', () => {
    // The 5s exists to model climbing out of the position and crossing the
    // room. An athlete whose phone is within reach never takes that walk, and
    // was losing a quarter of the tuck planche's 20s bar to it — plus any
    // attempt under five seconds silently logging as zero.
    for (const exerciseId of mainHolds) {
      expect(stopLatencySecondsFor(exerciseId, 0.4, true)).toBe(0.4)
      expect(stopLatencySecondsFor(exerciseId, 0.4, false)).toBe(5)
    }
    // A 4s hold survives instead of vanishing.
    const credited = (raw: number, latency: number) => Math.max(0, Math.round((raw - latency) * 10) / 10)
    expect(credited(4, stopLatencySecondsFor('tuck-planche', 0.4, true))).toBe(3.6)
    expect(credited(4, stopLatencySecondsFor('tuck-planche', 0.4, false))).toBe(0)
  })

  it('replaces the assumed five-second walk with the athlete’s measured one, both ways', () => {
    // A 4s attempt logged as ~0 under the assumption; a 2.6s walker measured
    // gets 1.4s of it, and a 6.4s walker gets the longer allowance they need.
    expect(stopLatencySecondsFor('tuck-planche', 2.3, false, 2.6)).toBe(2.6)
    expect(stopLatencySecondsFor('tuck-planche', 2.3, false, 6.4)).toBe(6.4)
    expect(creditedHoldSeconds(4, 'tuck-planche', 2.3, false, 2.6)).toBe(1.4)
    // Never below the reaction delay that applies either way.
    expect(stopLatencySecondsFor('tuck-planche', 2.3, false, 2)).toBe(2.3)
    // Within reach, the lean, and unmeasured athletes are untouched.
    expect(stopLatencySecondsFor('tuck-planche', 0.4, true, 2.6)).toBe(0.4)
    expect(stopLatencySecondsFor('planche-lean', 2.3, false, 2.6)).toBe(2.3)
    expect(stopLatencySecondsFor('tuck-planche', 2.3, false)).toBe(5)
    // The one-tap correction is told the same walk.
    expect(stopSetupCredits(8, 'tuck-planche', 2.3, 2.6)).toMatchObject({ walkedBack: 5.4, withinReach: 5.7 })
  })

  it('re-credits a logged hold from the untouched stopwatch, so the tap never drifts', () => {
    // The rest screen offers a one-tap correction between the two allowances.
    // It recomputes from `raw` rather than nudging the credited value, so
    // tapping back and forth has to land on exactly the same two numbers
    // however many times it is pressed.
    const raw = 8.6
    const recredit = (didWalk: boolean) =>
      Math.max(0, Math.round((raw - stopLatencySecondsFor('adv-tuck-planche', 2.3, !didWalk)) * 10) / 10)

    expect(recredit(true)).toBe(3.6)
    expect(recredit(false)).toBe(6.3)
    // Idempotent: the same answer always gives the same number.
    expect([recredit(true), recredit(false), recredit(true), recredit(false)]).toEqual([3.6, 6.3, 3.6, 6.3])
    // A hold shorter than the walk-back allowance survives the correction
    // instead of staying pinned at zero.
    const brief = 3.2
    expect(Math.max(0, brief - stopLatencySecondsFor('adv-tuck-planche', 2.3, false))).toBe(0)
    expect(
      Math.round((brief - stopLatencySecondsFor('adv-tuck-planche', 2.3, true)) * 10) / 10,
    ).toBe(0.9)
  })

  it('describes the seconds the stop correction will actually add', () => {
    // Below the five-second walk allowance, clipping at zero means the visible
    // change is smaller than the 2.7s difference between the two allowances.
    expect(stopSetupCredits(3.2, 'adv-tuck-planche', 2.3)).toEqual({
      walkedBack: 0,
      withinReach: 0.9,
      delta: 0.9,
    })
    expect(stopSetupCredits(8.6, 'adv-tuck-planche', 2.3)).toEqual({
      walkedBack: 3.6,
      withinReach: 6.3,
      delta: 2.7,
    })
    expect(creditedHoldSeconds(8.6, 'adv-tuck-planche', 2.3, true)).toBe(6.3)
  })

  it('never credits reaction time it has no basis for, whichever way the setting is', () => {
    // The floor is the reaction delay that applies either way: saying the
    // phone is far away must never *reduce* the deduction below the athlete's
    // own measured reflex time.
    expect(stopLatencySecondsFor('tuck-planche', 6, false)).toBe(6)
    // And the setting is a statement about walking, not a licence to zero it.
    expect(stopLatencySecondsFor('tuck-planche', 0, true)).toBe(0)
    expect(stopLatencySecondsFor('tuck-planche', -3, true)).toBe(0)
    // Default is the conservative reading for callers that do not pass it.
    expect(stopLatencySecondsFor('tuck-planche', 2.3)).toBe(5)
  })

  it('reconstructs coach-observed rest with the matching lead-in', () => {
    const at = Date.now()
    const tuck = session('tuck', [
      log('tuck-planche', 10, { at }),
      log('tuck-planche', 10, { at: at + 123_000 }),
    ])
    const lean = session('lean', [
      log('planche-lean', 10, { at }),
      log('planche-lean', 10, { at: at + 117_300 }),
    ])

    expect(observedRestSec(tuck, 'tuck-planche')).toBe(100)
    expect(observedRestSec(lean, 'planche-lean')).toBe(100)
  })

  it('uses the actual raw hold and skipped countdown when learning rest', () => {
    const at = Date.now()
    const skippedLead = session('tuck', [
      log('tuck-planche', 7, { at }),
      log('tuck-planche', 7, { at: at + 112_000, raw: 12, leadInSec: 0 }),
    ])
    expect(observedRestSec(skippedLead, 'tuck-planche')).toBe(100)
  })

  it('includes setup, phone reach and no final rest in session estimates', () => {
    expect(
      estimateMinutes([
        {
          exerciseId: 'tuck-planche',
          sets: 3,
          target: { kind: 'hold', sec: 5 },
          restSec: 150,
          section: 'main',
        },
      ]),
    ).toBe(6)
  })

  it('surfaces the main work target before warm-up details', () => {
    const workout: Workout = {
      id: 'target-preview',
      name: 'Target preview',
      focus: 'Test',
      minutes: 10,
      kind: 'auto',
      blocks: [
        {
          exerciseId: 'wrist-rocks',
          sets: 1,
          target: { kind: 'reps', reps: 10 },
          restSec: 0,
          section: 'warmup',
        },
        {
          exerciseId: 'one-leg-planche',
          sets: 4,
          target: { kind: 'hold', sec: 8 },
          restSec: 150,
          section: 'main',
        },
      ],
    }

    const target = primaryTargetBlock(workout)!
    expect(target.exerciseId).toBe('one-leg-planche')
    expect(describeTarget(target)).toBe('8s hold each side')
  })
})

describe('restored session setup', () => {
  const defaults = { phoneWithinReach: false, recordForm: true }

  it('keeps per-session stop and camera choices across a reload', () => {
    expect(restoredSessionSetup({ walkedBack: false, cameraOn: false }, defaults)).toEqual({
      walkedBack: false,
      cameraOn: false,
    })
  })

  it('uses profile defaults for older drafts that predate these fields', () => {
    expect(restoredSessionSetup({}, defaults)).toEqual({ walkedBack: true, cameraOn: true })
    expect(
      restoredSessionSetup({}, { phoneWithinReach: true, recordForm: false }),
    ).toEqual({ walkedBack: false, cameraOn: false })
  })
})

describe('camera request ownership', () => {
  it('prevents a retired request from publishing over its replacement', () => {
    const retired = Promise.resolve(false)
    const replacement = Promise.resolve(true)

    expect(ownsCameraAttempt(retired, retired, 1, 1)).toBe(true)
    expect(ownsCameraAttempt(retired, replacement, 1, 2)).toBe(false)
    expect(ownsCameraAttempt(replacement, replacement, 2, 2)).toBe(true)
  })
})

describe('progression safety', () => {
  it('records a poor-form PR without unlocking a harder step', () => {
    const result = applySession(
      state(),
      session('foundations', [log('ppp-hold', 35, { form: form('broke') })]),
    )
    expect(result.next.prs['ppp-hold']?.value).toBe(35)
    expect(result.next.stepId).toBe('foundations')
  })

  it('unlocks from an athlete-confirmed clean hold with a passing camera check', () => {
    const result = applySession(
      state(),
      session('foundations', [log('ppp-hold', 30, { form: form() })]),
    )
    expect(result.next.stepId).toBe('lean')
  })

  it('keeps an athlete-confirmed clean hold as a PR when no form check exists', () => {
    const result = applySession(
      state(),
      session('foundations', [
        log('ppp-hold', 30, { form: { rating: 'clean', confirmed: true } }),
      ]),
    )
    expect(result.next.prs['ppp-hold']?.value).toBe(30)
    expect(result.next.stepId).toBe('foundations')
  })

  it('requires the athlete to confirm true flight because 2D pose cannot see support', () => {
    const cameraAndAthlete = form()
    delete cameraAndAthlete.flightConfirmed
    const unsupportedUnknown = applySession(
      state('tuck'),
      session('tuck', [log('tuck-planche', 20, { form: cameraAndAthlete })]),
    )
    expect(unsupportedUnknown.next.prs['tuck-planche']?.value).toBe(20)
    expect(unsupportedUnknown.next.stepId).toBe('tuck')

    const confirmedFlight = applySession(
      state('tuck'),
      session('tuck', [log('tuck-planche', 20, { form: form() })]),
    )
    expect(confirmedFlight.next.stepId).toBe('advtuck')
  })

  it('does not make a record of a warm-up primer or a cooldown stretch', () => {
    // A primer lean left running to 11.3s was announced under New Records and
    // became the athlete's "best planche lean".
    const done = applySession(
      state('tuck'),
      session('tuck', [
        log('planche-lean', 11.3, { section: 'warmup' }),
        log('tuck-planche', 4),
        log('planche-lean', 8),
        log('wrist-stretch', 30, { section: 'cooldown' }),
      ]),
    )
    expect(done.next.prs['planche-lean']?.value).toBe(8)
    expect(done.next.prs['tuck-planche']?.value).toBe(4)
    expect(done.next.prs['wrist-stretch']).toBeUndefined()
    expect(done.events.prs.map((pr) => `${pr.exerciseId}:${pr.value}`)).toEqual(['tuck-planche:4', 'planche-lean:8'])
    // A later, longer primer changes nothing either.
    const again = applySession(done.next, session('tuck', [log('planche-lean', 20, { section: 'warmup' }), log('tuck-planche', 3)]))
    expect(again.next.prs['planche-lean']?.value).toBe(8)
    expect(again.events.prs).toEqual([])
  })

  it('keeps separate floor and parallettes records without losing the overall PR', () => {
    const first = applySession(
      state('tuck'),
      session('tuck', [
        log('tuck-planche', 4, { surface: 'floor' }),
        log('tuck-planche', 3, { surface: 'parallettes' }),
      ]),
    )
    expect(first.next.prs['tuck-planche']).toMatchObject({
      value: 4,
      bySurface: {
        floor: { value: 4 },
        parallettes: { value: 3 },
      },
    })

    const second = applySession(
      first.next,
      session('tuck', [log('tuck-planche', 5, { surface: 'parallettes' })]),
    )
    expect(second.next.prs['tuck-planche']).toMatchObject({
      value: 5,
      bySurface: {
        floor: { value: 4 },
        parallettes: { value: 5 },
      },
    })
    expect(second.events.prs).toContainEqual(
      expect.objectContaining({ exerciseId: 'tuck-planche', surface: 'parallettes', previous: 3, value: 5 }),
    )
  })

  it('uses an unverified timer PR only to lower an unsafe first target', () => {
    const novice = {
      ...state('tuck'),
      prs: { 'tuck-planche': { value: 3, at: Date.now() } },
    }
    expect(adaptiveTarget(novice, 'tuck')).toBe(2)
    expect(
      adaptiveTarget(
        { ...novice, prs: { 'tuck-planche': { value: 20, at: Date.now() } } },
        'tuck',
      ),
    ).toBe(5)
  })

  it('accepts one isolated camera flag but rejects multiple flags', () => {
    const minor = session('foundations', [
      log('ppp-hold', 30, { form: form('clean', true, ['shrug']) }),
    ])
    expect(applySession(state(), minor).next.stepId).toBe('lean')

    const multiple = session('foundations', [
      log('ppp-hold', 35, { form: form('clean', true, ['arms', 'sag']) }),
    ])
    expect(applySession(state(), multiple).next.stepId).toBe('foundations')
  })

  it('credits only the camera-verified clean portion of a confirmed hold', () => {
    const set = log('ppp-hold', 34, { form: form('clean', true, [], 0.9, 24.2) })
    expect(progressionCredit(set, 'ppp-hold')).toBe(24.2)
    expect(applySession(state(), session('foundations', [set])).next.stepId).toBe('foundations')

    const controlled = log('ppp-hold', 31, { form: form('clean', true, [], 0.9, 30.4) })
    expect(applySession(state(), session('foundations', [controlled])).next.stepId).toBe('lean')
  })

  it('rejects an unconfirmed or low-confidence form check', () => {
    const suggested = session('foundations', [
      log('ppp-hold', 30, { form: form('clean', false) }),
    ])
    expect(applySession(state(), suggested).next.stepId).toBe('foundations')

    const uncertain = session('foundations', [
      log('ppp-hold', 30, { form: form('clean', true, [], 0.34) }),
    ])
    expect(applySession(state(), uncertain).next.stepId).toBe('foundations')
  })

  it('requires a filmed replay review for Frog Stand', () => {
    const unreviewed = session('frog', [
      log('frog-stand', 30, {
        clipKey: 'frog:1',
        form: { rating: 'clean', confirmed: true, clipKey: 'frog:1' },
      }),
    ])
    expect(applySession(state('frog'), unreviewed).next.stepId).toBe('frog')

    const reviewed = session('frog', [
      log('frog-stand', 30, {
        clipKey: 'frog:2',
        form: {
          rating: 'clean',
          confirmed: true,
          clipKey: 'frog:2',
          visualReviewPassed: true,
        },
      }),
    ])
    expect(applySession(state('frog'), reviewed).next.stepId).toBe('tuck')
  })

  it('does not unlock from Quick Log', () => {
    const s = session('foundations', [log('ppp-hold', 40, { form: form() })], {
      workoutName: 'Quick Log',
      workoutKind: 'auto',
    })
    expect(applySession(state(), s).next.stepId).toBe('foundations')
  })

  it('does not jump back up from unrelated work after selecting a lower step', () => {
    const owned = {
      ...state('lean'),
      unlocked: ['foundations', 'lean', 'frog'] as AppState['unlocked'],
      sessions: [
        session('lean', [log('planche-lean', 30, { form: form() })]),
      ],
    }
    const wristWork = session('lean', [log('wrist-stretch', 30, { section: 'cooldown' })], {
      workoutName: 'Wrist Armor',
      workoutKind: 'template',
    })
    expect(applySession(owned, wristWork).next.stepId).toBe('lean')
  })

  it('recognizes a clean-rated practice target while keeping the filmed gate and its bilateral rule', () => {
    const clean = { rating: 'clean' as const, confirmed: true }
    const ordinary = log('ppp-hold', 21, { form: clean })
    const history = { sessions: [session('foundations', [
      ordinary, { ...ordinary, value: 30, assist: 'band' }, { ...ordinary, value: 40, endReason: 'timing' },
      { ...ordinary, value: 50, form: { ...clean, confirmed: false } },
    ])] }
    expect(bestHoldPractice(history, 'foundations')?.value).toBe(21)
    expect(qualifyingProgress(history, 'foundations').value).toBe(0)
    const left = session('oneleg', [log('one-leg-planche', 14, { side: 'left', form: clean })])
    const right = session('oneleg', [log('one-leg-planche', 11, { side: 'right', form: clean })])
    expect(bestHoldPractice({ sessions: [left] }, 'oneleg')).toBeUndefined()
    expect(bestHoldPractice({ sessions: [left, right] }, 'oneleg')).toMatchObject({ value: 11, sessionId: right.id })
  })

  it('uses the weaker side for a unilateral unlock', () => {
    const base = state('oneleg')
    const oneSide = session('oneleg', [
      log('one-leg-planche', 14, { side: 'left', form: form() }),
      log('one-leg-planche', 9, { side: 'right', form: form() }),
    ])
    expect(qualifyingProgress(base, 'oneleg', [oneSide])).toMatchObject({
      value: 9,
      left: 14,
      right: 9,
    })
    expect(applySession(base, oneSide).next.stepId).toBe('oneleg')

    const both = session('oneleg', [log('one-leg-planche', 12, { side: 'right', form: form() })])
    const after = applySession(applySession(base, oneSide).next, both).next
    expect(after.stepId).toBe('straddle')
  })

  it('keeps sample history compatible with the same evidence contract', () => {
    const sample = buildSampleState()
    expect(sample.stepId).toBe('tuck')
    expect(sample.sessions.length).toBeGreaterThan(20)
  })
})

describe('manual progression placement', () => {
  it('makes every earlier step available without inventing evidence', () => {
    const original = state()
    const skipped = skipToStep(original, 'tuck')

    expect(skipped.stepId).toBe('tuck')
    expect(skipped.baseStepId).toBe('tuck')
    expect(skipped.unlocked).toEqual(['foundations', 'lean', 'frog', 'tuck'])
    expect(skipped.prs).toEqual(original.prs)
    expect(skipped.achievements).toEqual(original.achievements)
    expect(qualifyingProgress(skipped, 'foundations').value).toBe(0)
  })

  it('survives a history rebuild and preserves an intentionally selected lower step', () => {
    const skipped = skipToStep(state(), 'straddle')
    const lower = { ...skipped, stepId: 'tuck' as const }
    const rebuilt = rebuildDerivedState(lower)

    expect(rebuilt.baseStepId).toBe('straddle')
    expect(rebuilt.stepId).toBe('tuck')
    expect(rebuilt.unlocked).toEqual(['foundations', 'lean', 'frog', 'tuck', 'advtuck', 'oneleg', 'straddle'])
  })

  it('does not award verified-unlock badges after an unrelated post-skip session', () => {
    const skipped = skipToStep(state(), 'full')
    const wristWork = session('full', [log('wrist-stretch', 30, { section: 'cooldown' })], {
      workoutName: 'Wrist Armor',
      workoutKind: 'template',
    })
    const result = applySession(skipped, wristWork)

    expect(result.next.achievements['unlock-advtuck']).toBeUndefined()
    expect(result.next.achievements['unlock-straddle']).toBeUndefined()
    expect(result.next.achievements['unlock-full']).toBeUndefined()
  })

  it('still awards the badge once the corresponding unlock is actually verified', () => {
    const skipped = skipToStep(state(), 'tuck')
    const verified = session('tuck', [log('tuck-planche', 20, { form: form() })])
    const result = applySession(skipped, verified)

    expect(result.next.achievements['unlock-advtuck']).toBe(verified.endedAt)
    expect(result.events.achievements).toContain('unlock-advtuck')
  })
})

describe('expanded achievements', () => {
  it('keeps every achievement id unique', () => {
    expect(new Set(ACHIEVEMENTS.map((achievement) => achievement.id)).size).toBe(ACHIEVEMENTS.length)
  })

  it('awards the new early consistency milestone on the third session', () => {
    const first = session('foundations', [log('wrist-rocks', 8)])
    const second = session('foundations', [log('scap-pushup', 8)])
    const third = session('foundations', [log('hollow-hold', 10)])
    const athlete = { ...state(), sessions: [first, second] }
    const result = applySession(athlete, third)

    expect(result.events.achievements).toContain('sessions-3')
    expect(result.next.achievements['sessions-3']).toBe(third.endedAt)
  })

  it('requires a confirmed camera result for the precision badge', () => {
    const highScore = (confirmed: boolean) =>
      session('lean', [
        log('planche-lean', 20, {
          form: {
            rating: 'clean',
            confirmed,
            auto: { issues: [], confidence: 0.92, score: 94 },
          },
        }),
      ])

    expect(applySession(state('lean'), highScore(false)).events.achievements).not.toContain('precision-pass')
    expect(applySession(state('lean'), highScore(true)).events.achievements).toContain('precision-pass')
  })

  it('counts one-leg progress only after both sides have verified time', () => {
    const left = session('oneleg', [log('one-leg-planche', 6, { side: 'left', form: form() })])
    const right = session('oneleg', [log('one-leg-planche', 5, { side: 'right', form: form() })])
    const result = applySession({ ...state('oneleg'), sessions: [left] }, right)

    expect(result.events.achievements).toContain('oneleg-5')
  })

  it('retroactively unlocks new badges from saved history after an update', () => {
    const first = session('foundations', [log('wrist-rocks', 8)], { startedAt: 1_000, endedAt: 2_000 })
    const second = session('foundations', [log('scap-pushup', 8)], { startedAt: 3_000, endedAt: 4_000 })
    const third = session('foundations', [log('hollow-hold', 10)], { startedAt: 5_000, endedAt: 6_000 })
    const reconciled = reconcileAchievements({
      ...state(),
      achievementVersion: ACHIEVEMENT_VERSION - 1,
      sessions: [first, second, third],
      achievements: { 'first-session': 2_000 },
    })

    expect(reconciled.achievementVersion).toBe(ACHIEVEMENT_VERSION)
    expect(reconciled.achievements['first-session']).toBe(2_000)
    expect(reconciled.achievements['sessions-3']).toBe(6_000)
  })

  it('does not replay history again after the current catalog was reconciled', () => {
    const current = state()
    expect(reconcileAchievements(current)).toBe(current)
  })
})

describe('partial camera coverage', () => {
  const lean = POSE_PROFILES['planche-lean']
  const full = { elbows: 10, knees: 10, hipAngles: 10, hipOffsets: 10, leans: 10, shrugs: 10 }

  it('grades every criterion when the whole body was in shot', () => {
    const { judged, unseen } = gradeCoverage(lean, full, 10)
    expect(unseen).toEqual([])
    expect(judged.elbow && judged.knee && judged.line && judged.lean).toBe(true)
  })

  it('drops only the criterion it could not see, keeping the rest', () => {
    const { judged, unseen } = gradeCoverage(lean, { ...full, knees: 2 }, 10)
    expect(unseen).toEqual(['knees'])
    expect(judged.knee).toBe(false)
    // The whole point: an unseen knee must not cost the other verdicts.
    expect(judged.elbow).toBe(true)
    expect(judged.line).toBe(true)
    expect(judged.lean).toBe(true)
  })

  it('reports a total blackout so the caller can refuse', () => {
    const { judged, unseen } = gradeCoverage(
      lean,
      { elbows: 0, knees: 0, hipAngles: 0, hipOffsets: 0, leans: 0, shrugs: 0 },
      10,
    )
    expect(Object.values(judged).some(Boolean)).toBe(false)
    expect(unseen).toContain('elbows')
  })

  it('holds the shrug check to the same coverage bar as every other criterion', () => {
    // An ear glimpsed in 2 of 10 frames is not evidence of a shrug.
    const { judged, unseen } = gradeCoverage(lean, { ...full, shrugs: 2 }, 10)
    expect(judged.shrug).toBe(false)
    expect(unseen).toContain('shoulder-to-ear line')
    // The accusation gate follows the coverage verdict.
    expect(
      materialIssuesForReading({ t: 0, shrugRatio: 0.1 }, lean, judged),
    ).not.toContain('shrug')
    const seen = gradeCoverage(lean, full, 10)
    expect(seen.judged.shrug).toBe(true)
    expect(
      materialIssuesForReading({ t: 0, shrugRatio: 0.1 }, lean, seen.judged),
    ).toContain('shrug')
  })

  it('never lists a criterion the position does not even check', () => {
    // Tuck planche deliberately has bent knees, so knees are not a criterion.
    const { unseen } = gradeCoverage(POSE_PROFILES['tuck-planche'], { ...full, knees: 0 }, 10)
    expect(unseen).not.toContain('knees')
  })

  const withUnseen = (unseen: string[]): FormCheck => ({
    rating: 'clean',
    confirmed: true,
    auto: { issues: [], confidence: 0.9, unseen },
  })

  it('still unlocks when a secondary criterion was out of frame', () => {
    const result = applySession(
      state(),
      session('foundations', [log('ppp-hold', 30, { form: withUnseen(['knees']) })]),
    )
    expect(result.next.stepId).toBe('lean')
  })

  it('refuses to unlock when the elbows themselves were never seen', () => {
    const result = applySession(
      state(),
      session('foundations', [log('ppp-hold', 30, { form: withUnseen(['elbows']) })]),
    )
    expect(result.next.prs['ppp-hold']?.value).toBe(30)
    expect(result.next.stepId).toBe('foundations')
  })

  it('never treats a detected bent-arm planche as progression-quality evidence', () => {
    expect(
      passesProgressionFormCheck(
        {
          rating: 'clean',
          confirmed: true,
          flightConfirmed: true,
          auto: { issues: ['arms'], confidence: 0.9 },
        },
        'tuck-planche',
      ),
    ).toBe(false)
  })

  it('credits the clean portion before a late camera-detected breakdown', () => {
    const lateBreak: FormCheck = {
      rating: 'clean',
      confirmed: true,
      flightConfirmed: true,
      auto: {
        issues: ['arms'],
        heldIssues: [],
        confidence: 0.9,
        cleanSeconds: 8,
        cleanRatio: 2 / 3,
      },
    }
    const set = log('tuck-planche', 12, { form: lateBreak })

    expect(progressionRelevantIssues(lateBreak.auto)).toEqual([])
    expect(passesProgressionFormCheck(lateBreak, 'tuck-planche')).toBe(true)
    expect(progressionCredit(set, 'tuck-planche')).toBe(8)
  })

  it('still blocks a bent arm inside the credited clean window', () => {
    const heldBend: FormCheck = {
      rating: 'clean',
      confirmed: true,
      flightConfirmed: true,
      auto: { issues: ['arms'], heldIssues: ['arms'], confidence: 0.9, cleanSeconds: 8 },
    }

    expect(passesProgressionFormCheck(heldBend, 'tuck-planche')).toBe(false)
  })

  it('treats pre-partial-grading records as fully covered', () => {
    expect(formEvidenceCoversArms({ issues: [], confidence: 0.9 })).toBe(true)
    expect(formEvidenceCoversArms(undefined)).toBe(true)
  })
})

describe('session debrief', () => {
  const base = state()
  const run = (sets: SetLog[], overrides: Partial<Session> = {}) => {
    const s = session('foundations', sets, overrides)
    return debriefSession(base, applySession(base, s).next, s)
  }

  it('always says something about a finished session', () => {
    // An ordinary session with nothing rated used to return no bullets at all,
    // so the finish screen simply showed an empty space.
    expect(run([log('ppp-hold', 18)], { workoutKind: 'auto' }).length).toBeGreaterThan(0)
    expect(run([], { workoutKind: 'auto' }).length).toBeGreaterThan(0)
  })

  it('explains why an unrated hold cannot count toward the unlock', () => {
    const [first] = run([log('ppp-hold', 18)], { workoutKind: 'auto' })
    expect(first.text).toMatch(/nothing was rated/i)
    expect(first.text).toMatch(/18/)
  })

  it('still names the gap after a missed max test', () => {
    const [first] = run([log('ppp-hold', 18)], { workoutKind: 'test' })
    expect(first.text).toMatch(/not an unlock/i)
  })

  it('describes accessory-only work as supporting load', () => {
    const [first] = run([log('hollow-hold', 40, { section: 'core' })], { workoutKind: 'auto' })
    expect(first.text).toMatch(/supporting work/i)
  })

  it('never returns more than three bullets', () => {
    const many = run(
      [
        log('ppp-hold', 30, { form: form('broke'), side: 'left' }),
        log('ppp-hold', 12, { form: form('broke'), side: 'right' }),
        log('ppp-hold', 30, { form: form('broke') }),
      ],
      { workoutKind: 'test' },
    )
    expect(many.length).toBeLessThanOrEqual(3)
  })
})

describe('keypoint dropout repair', () => {
  const kp = (name: string, x: number, y: number, score = 0.9) => ({ name, x, y, score })
  // Three moments a second, the production spacing for ordinary holds.
  const frames = (...scores: (number | null)[]) =>
    scores.map((s, i) => ({
      t: i / 3,
      kps: s === null ? [] : [kp('left_shoulder', 100 + i * 10, 200 + i * 10, s)],
    }))

  it('interpolates a single missing frame from its neighbours', () => {
    const f = frames(0.9, null, 0.9)
    expect(bridgeKeypointGaps(f)).toBe(1)
    const filled = f[1].kps.find((k) => k.name === 'left_shoulder')!
    expect(filled.x).toBe(110)
    expect(filled.y).toBe(210)
    // Reduced score so a bridged point cannot inflate tracking confidence,
    // and marked, so it never counts as observed coverage.
    expect(filled.score).toBeLessThan(0.9)
    expect((filled as { origin?: string }).origin).toBe('interpolated')
  })

  it('never fills a joint across a long gap', () => {
    // Seen at 0s and 60s says nothing about 30s.
    const f = [0, 30, 60].map((t, i) => ({
      t,
      kps: i === 1 ? [] : [kp('left_elbow', i * 50, 0, 0.9)],
    }))
    expect(bridgeKeypointGaps(f)).toBe(0)
    expect(f[1].kps).toHaveLength(0)
    // Nor across the 1.65s spacing of a sparsely sampled minute.
    const sparse = [0, 0.83, 1.65].map((t, i) => ({ t, kps: i === 1 ? [] : [kp('left_elbow', 10, 10, 0.9)] }))
    expect(bridgeKeypointGaps(sparse)).toBe(0)
  })

  it('does not fill a joint that was moving, only one that was holding still', () => {
    const torsoPoints = (x: number) => [kp('left_shoulder', x, 100), kp('left_hip', x + 100, 100)]
    const f = [
      { t: 0, kps: [...torsoPoints(0), kp('left_wrist', 0, 200)] },
      { t: 1 / 3, kps: torsoPoints(0) },
      // The wrist travelled half a torso between neighbours: that is movement.
      { t: 2 / 3, kps: [...torsoPoints(0), kp('left_wrist', 50, 200)] },
    ]
    expect(bridgeKeypointGaps(f)).toBe(0)
  })

  it('refuses to bridge two consecutive misses', () => {
    const f = frames(0.9, null, null, 0.9)
    expect(bridgeKeypointGaps(f)).toBe(0)
    expect(f[1].kps).toHaveLength(0)
    expect(f[2].kps).toHaveLength(0)
  })

  it('never invents a keypoint at the start or end of a clip', () => {
    const f = frames(null, 0.9, 0.9, null)
    expect(bridgeKeypointGaps(f)).toBe(0)
    expect(f[0].kps).toHaveLength(0)
    expect(f[3].kps).toHaveLength(0)
  })

  it('does not bridge from low-confidence neighbours', () => {
    // 0.31 * 0.9 falls under the keypoint floor, so nothing is fabricated.
    const f = frames(0.31, null, 0.31)
    expect(bridgeKeypointGaps(f)).toBe(0)
  })
})

describe('skeleton stabilization', () => {
  const pose = (t: number, offset: number) => ({
    t,
    kps: [
      { name: 'left_shoulder', x: offset, y: 0, score: 0.9 },
      { name: 'left_elbow', x: offset + 35, y: 25, score: 0.9 },
      { name: 'left_wrist', x: offset + 70, y: 50, score: 0.9 },
      { name: 'left_hip', x: offset, y: 100, score: 0.9 },
    ],
  })

  it('repairs a one-frame skeleton teleport before form is measured', () => {
    const frames = [pose(0, 0), pose(0.3, 300), pose(0.6, 0)]
    expect(stabilizeKeypointSpikes(frames)).toEqual({ jointsRepaired: 4, framesTouched: 1 })
    expect(frames[1].kps.map((point) => point.x)).toEqual([0, 35, 70, 0])
    expect(frames[1].kps.every((point) => point.score! < 0.9)).toBe(true)
  })

  it('does not flatten real movement that continues into the next sample', () => {
    const frames = [pose(0, 0), pose(0.3, 0), pose(0.6, 80), pose(0.9, 80)]
    expect(stabilizeKeypointSpikes(frames)).toEqual({ jointsRepaired: 0, framesTouched: 0 })
    expect(frames[2].kps[0].x).toBe(80)
  })

  it('interpolates nearby replay samples but leaves detector gaps blank', () => {
    const short = { width: 200, height: 100, frames: [pose(0, 0), pose(1, 100)] }
    expect(poseKeypointsAtTime(short, 0.5, 1.1)[0].x).toBe(50)

    const gap = { width: 200, height: 100, frames: [pose(0, 0), pose(2, 100)] }
    expect(poseKeypointsAtTime(gap, 1)).toEqual([])
  })

  it('replays only the stable visible side that the judge actually graded', () => {
    const left = pose(0, 0).kps
    const right = left.map((point) => ({ ...point, name: point.name!.replace('left_', 'right_') }))
    const track = {
      width: 200,
      height: 100,
      gradedSide: 'right' as const,
      frames: [{ t: 0, kps: [...left, ...right] }],
    }

    expect(replayKeypointsAtTime(track, 0).map((point) => point.name)).toEqual([
      'right_shoulder',
      'right_elbow',
      'right_wrist',
      'right_hip',
    ])
    // The underlying track remains complete for diagnostics and exports.
    expect(track.frames[0].kps).toHaveLength(8)
  })
})

describe('rotation-robust tracking', () => {
  // A 640x480 frame rotated 90° clockwise becomes 480x640 on the canvas.
  // Un-rotating has to land keypoints back on the exact original pixel, or
  // hip height and forward lean — the two measures defined in screen axes —
  // silently invert.
  const W = 640
  const H = 480

  it('maps a 90° keypoint back to its original position', () => {
    // Source (100, 50) draws to canvas (H - 50, 100) = (430, 100).
    const [back] = unrotateKeypoints([{ x: 430, y: 100 }], 90, W, H)
    expect(back).toEqual({ x: 100, y: 50 })
  })

  it('maps a 270° keypoint back to its original position', () => {
    // Source (100, 50) draws to canvas (50, W - 100) = (50, 540).
    const [back] = unrotateKeypoints([{ x: 50, y: 540 }], 270, W, H)
    expect(back).toEqual({ x: 100, y: 50 })
  })

  it('leaves unrotated frames untouched and preserves keypoint fields', () => {
    const kps = [{ x: 12, y: 34, score: 0.8, name: 'left_hip' }]
    expect(unrotateKeypoints(kps, 0, W, H)).toEqual(kps)
    expect(unrotateKeypoints(kps, 90, W, H)[0].name).toBe('left_hip')
  })

  it('keeps a horizontal body horizontal after the round trip', () => {
    // Shoulder and hip level in the original frame must stay level once a
    // rotated detection is mapped back — this is what hip-offset reads.
    const shoulder = { x: 300, y: 200 }
    const hip = { x: 200, y: 200 }
    const toCanvas = (p: { x: number; y: number }) => ({ x: H - p.y, y: p.x })
    const [s, h] = unrotateKeypoints([toCanvas(shoulder), toCanvas(hip)], 90, W, H)
    expect(s.y).toBe(h.y)
    expect(s.x).toBeGreaterThan(h.x)
  })
})

describe('camera evaluator primitives', () => {
  it('uses a true lockout target at every straight-arm planche level', () => {
    const graded = Object.entries(POSE_PROFILES).filter(([, profile]) => !profile.noChecks)
    expect(graded.map(([id]) => id)).toEqual(
      expect.arrayContaining([
        'planche-lean',
        'tuck-planche',
        'adv-tuck-planche',
        'one-leg-planche',
        'straddle-planche',
        'full-planche',
      ]),
    )
    // Every position either asks for locked arms or — the 90° holds — for a
    // bent-arm angle. Nothing asks for "nearly straight".
    for (const [id, profile] of graded) {
      expect(profile.minElbowDeg === 180 || profile.elbowTargetDeg !== undefined, id).toBe(true)
      expect(profile.minElbowDeg !== undefined && profile.elbowTargetDeg !== undefined, id).toBe(false)
    }

    // The accusation threshold is set from measured estimator error, not from
    // how tidy the number looks: a bend this side of it is inside what a
    // monocular side view can resolve, so naming it would be inventing a fault.
    const elbowOnly = { elbow: true, knee: false, hipAngle: false, line: false, lean: false, shrug: false }
    for (const [id, profile] of graded) {
      if (profile.minElbowDeg === undefined) continue
      // A side-on support hold reads its elbows to a few degrees; every other
      // posture has the wider bar its own photographs measured.
      const bar = 180 - elbowSlack(profile)
      if (!coarseElbow(profile)) expect(bar, id).toBe(172)
      else expect(bar, id).toBeLessThanOrEqual(156)
      expect(materialIssuesForReading({ t: 0, elbowDeg: bar + 1 }, profile, elbowOnly), id).not.toContain('arms')
      expect(materialIssuesForReading({ t: 0, elbowDeg: bar - 1 }, profile, elbowOnly), id).toContain('arms')
    }
  })

  it('reads a hyperextended lockout as locked, not as an equal-sized bend', () => {
    // The failure this pins down was symmetric and it cost credit both ways: an
    // unsigned angle cannot tell 6° of flexion from 6° of hyperextension, so a
    // locked-out arm was accused of softening whenever landmark noise fell on
    // the wrong side, and a genuinely soft arm was excused whenever it fell on
    // the other. Sign it and both disappear.
    const point = (x: number, y: number) => ({ x, y, score: 0.9 })
    const shoulder = point(0, 0)
    const wrist = point(0, 100)
    const hip = point(100, 0)

    for (const offset of [1, 2, 4, 8, 14]) {
      const flexed = plancheArmAngle(shoulder, point(offset, 50), wrist, hip, 100)!
      const locked = plancheArmAngle(shoulder, point(-offset, 50), wrist, hip, 100)!
      expect(signedElbowBend(shoulder, point(offset, 50), wrist, hip, 100)).toBeGreaterThan(0)
      expect(signedElbowBend(shoulder, point(-offset, 50), wrist, hip, 100)).toBeLessThan(0)
      expect(locked).toBe(180)
      expect(flexed).toBeLessThan(180)
    }
  })

  it('distinguishes the required side view from a front or strong three-quarter view', () => {
    const point = (name: string, x: number, y: number) => ({ name, x, y, score: 0.9 })
    const pose = (width: number, roll = 0) => [
      point('left_shoulder', 0, 0),
      point('right_shoulder', width, roll),
      point('left_hip', 100, 0),
      point('right_hip', 100 + width, roll),
    ]

    expect(apparentBodyWidthRatio(pose(12))).toBeLessThan(MAX_SIDE_VIEW_RATIO)
    expect(apparentBodyWidthRatio(pose(55))).toBeGreaterThan(MAX_SIDE_VIEW_RATIO)
    // Euclidean bilateral width keeps the gate useful when the phone is rolled.
    expect(apparentBodyWidthRatio(pose(40, 40))).toBeGreaterThan(MAX_SIDE_VIEW_RATIO)
  })

  it('grades the visibly extended leg in one-leg work and never mistakes a lone tuck for it', () => {
    // Reaches from the measured segment proportions (thigh 0.82, shank 0.81),
    // not flattering ones: a loose 70° tuck really reads 0.93 of a torso and a
    // tight 40° one 0.56 — an earlier fixture used 0.3, which is a reach no
    // tucked leg the pose model reports can produce, and it hid a gate that
    // let every real tuck through to be accused of bent knees.
    const looseTuck = { knee: 70, hipAngle: 80, extension: 0.93 }
    const tightTuck = { knee: 40, hipAngle: 70, extension: 0.56 }
    const extended = { knee: 174, hipAngle: 171, extension: 1.6 }
    const bentButExtended = { knee: 150, hipAngle: 171, extension: 1.5 }

    expect(selectSideViewLeg([looseTuck, extended], true)).toBe(extended)
    expect(selectSideViewLeg([looseTuck], true)).toBeUndefined()
    expect(selectSideViewLeg([tightTuck], true)).toBeUndefined()
    // A leg bent enough to flag still reads far longer than any tuck, so the
    // gate never hides the fault it exists to catch.
    expect(selectSideViewLeg([looseTuck, bentButExtended], true)).toBe(bentButExtended)
    expect(selectSideViewLeg([looseTuck, extended], false)).toBe(looseTuck)
  })

  it('tightens level and hip-opening standards as the lever lengthens', () => {
    const tuck = POSE_PROFILES['tuck-planche']
    const advanced = POSE_PROFILES['adv-tuck-planche']
    const oneLeg = POSE_PROFILES['one-leg-planche']
    const straddle = POSE_PROFILES['straddle-planche']
    const full = POSE_PROFILES['full-planche']

    expect(tuck.levelTolerance).toBeGreaterThan(advanced.levelTolerance!)
    expect(advanced.levelTolerance).toBeGreaterThan(oneLeg.levelTolerance!)
    expect(oneLeg.levelTolerance).toBeGreaterThan(straddle.levelTolerance!)
    expect(straddle.levelTolerance).toBeGreaterThan(full.levelTolerance!)
    expect(advanced.minHipAngleDeg).toBe(82)
    expect(oneLeg.minHipAngleDeg).toBeGreaterThan(advanced.minHipAngleDeg!)
    expect(full.minHipAngleDeg).toBeGreaterThan(straddle.minHipAngleDeg!)
    expect(oneLeg.minKneeDeg).toBe(180)

    // The standard tightens with the lever, but the *accusation* keeps a fixed
    // margin on top of it for the camera's own blind spot — see
    // MATERIAL_TOLERANCE.lineRatio for why hip height, alone among these
    // criteria, cannot be measured better than the phone was propped.
    const lineOnly = { elbow: false, knee: false, hipAngle: false, line: true, lean: false, shrug: false }
    const margin = MATERIAL_TOLERANCE.lineRatio
    for (const profile of [tuck, advanced, oneLeg, straddle, full]) {
      const tolerance = profile.levelTolerance!
      expect(
        materialIssuesForReading({ t: 0, hipOffset: tolerance + margin - 0.01 }, profile, lineOnly),
      ).not.toContain('pike')
      expect(
        materialIssuesForReading({ t: 0, hipOffset: tolerance + margin + 0.01 }, profile, lineOnly),
      ).toContain('pike')
      expect(
        materialIssuesForReading({ t: 0, hipOffset: -tolerance - margin - 0.01 }, profile, lineOnly),
      ).toContain('sag')
    }
  })

  it('samples short and long holds densely without growing without bound', () => {
    expect(chooseSampleCount(5)).toBe(18)
    expect(chooseSampleCount(10)).toBe(30)
    expect(chooseSampleCount(20)).toBe(60)
    // Three a second up to the cap, so a minute's hold is not sampled sparsely
    // enough for a short breakdown to fall between moments.
    expect(chooseSampleCount(40)).toBe(120)
    expect(chooseSampleCount(60)).toBe(120)
    expect(chooseSampleCount(40, 12)).toBe(12)
  })

  it('uses the lower quartile so a few straight frames cannot hide a bent hold', () => {
    expect(sustainedMinimum([150, 150, 150, 150, 150, 150, 175, 175])).toBe(150)
  })

  it('uses the typical angle for the verdict so a minority of bad elbow detections cannot win', () => {
    expect(sustainedTypical([120, 125, 170, 171, 172, 173, 174, 175])).toBe(171.5)
  })

  it('rejects elbow angles built from impossible segment proportions', () => {
    const point = (x: number, y: number) => ({ x, y, score: 0.9 })
    expect(reliableJointAngle(point(0, 0), point(50, 0), point(100, 0), 100)).toBe(180)
    expect(reliableJointAngle(point(0, 0), point(50, 0), point(50, 50), 100)).toBe(90)
    expect(reliableJointAngle(point(0, 0), point(5, 0), point(100, 0), 100)).toBeUndefined()
  })

  it('distinguishes a small elbow bend from lockout hyperextension', () => {
    const point = (x: number, y: number) => ({ x, y, score: 0.9 })
    const shoulder = point(0, 0)
    const wrist = point(0, 100)
    const hip = point(100, 0)
    const bent = plancheArmAngle(shoulder, point(3, 50), wrist, hip, 100)!
    const hyperextended = plancheArmAngle(shoulder, point(-3, 50), wrist, hip, 100)

    expect(bent).toBeGreaterThan(170)
    expect(bent).toBeLessThan(175)
    expect(hyperextended).toBe(180)
  })

  it('names only faults that persist across enough samples and real time', () => {
    expect(
      sustainedMaterialIssues([
        { t: 0, issues: ['arms'] },
        { t: 0.3, issues: [] },
        { t: 0.6, issues: ['knees'] },
        { t: 1, issues: ['arms'] },
        { t: 1.3, issues: ['arms'] },
        { t: 1.6, issues: ['arms'] },
        { t: 1.9, issues: ['arms'] },
      ]),
    ).toEqual(['arms'])
  })

  it('removes a far wrist stacked on the visible hand but keeps genuinely separate hands', () => {
    const point = (name: string, x: number, y: number) => ({ name, x, y, score: 0.9 })
    const base = [
      point('left_shoulder', 0, 0),
      point('left_hip', 0, 100),
      point('left_wrist', 80, 50),
    ]
    const stacked = [{ kps: [...base, point('right_wrist', 83, 52)] }]
    expect(suppressBilateralCollisions(stacked, 'left')).toEqual({
      jointsIgnored: 1,
      framesTouched: 1,
    })
    expect(stacked[0].kps.some((k) => k.name === 'right_wrist')).toBe(false)
    expect(stacked[0].kps.some((k) => k.name === 'left_wrist')).toBe(true)

    const separate = [{ kps: [...base, point('right_wrist', 110, 50)] }]
    expect(suppressBilateralCollisions(separate, 'left').jointsIgnored).toBe(0)
    expect(separate[0].kps.some((k) => k.name === 'right_wrist')).toBe(true)
  })

  it('prefers broadly compatible WebM before falling back to MP4', () => {
    const supported = new Set(['video/webm', 'video/mp4'])
    expect(selectRecorderMime((mime) => supported.has(mime))).toBe('video/webm')
  })

  it('ignores one or two noisy samples but caps clean time at a sustained breakdown', () => {
    expect(
      sustainedCleanSeconds(
        [
          { t: 2, bad: false },
          { t: 4, bad: true },
          { t: 6, bad: false },
          { t: 8, bad: true },
          { t: 10, bad: true },
          { t: 12, bad: true },
        ],
        14,
      ),
    ).toBe(8)
    expect(sustainedCleanSeconds([{ t: 6, bad: true }], 12)).toBe(12)
    expect(
      sustainedCleanSeconds(
        [
          { t: 6, bad: true },
          { t: 8, bad: true },
        ],
        12,
      ),
    ).toBe(12)
  })

  it('keeps the breakdown tolerance stable when samples become denser', () => {
    expect(
      sustainedCleanSeconds(
        [
          { t: 2, bad: true },
          { t: 2.25, bad: true },
          { t: 2.5, bad: true },
        ],
        5,
      ),
    ).toBe(5)
    expect(
      sustainedCleanSeconds(
        [
          { t: 2, bad: true },
          { t: 2.25, bad: true },
          { t: 2.5, bad: true },
          { t: 2.75, bad: true },
        ],
        5,
      ),
    ).toBe(2)
  })

  it('refuses a touch-and-drop and ends clean time after sustained missing evidence', () => {
    expect(hasVerifiableHoldDuration(0)).toBe(false)
    expect(hasVerifiableHoldDuration(0.9)).toBe(false)
    expect(hasVerifiableHoldDuration(1)).toBe(true)

    expect(
      sustainedObservableCleanSeconds(
        [
          { t: 0, bad: false },
          { t: 0.25, bad: false },
          { t: 0.5, bad: null },
          { t: 0.75, bad: null },
          { t: 1, bad: null },
          { t: 1.25, bad: null },
        ],
        2,
      ),
    ).toBe(0.5)
  })

  it('still forgives an isolated unobservable camera sample', () => {
    expect(
      sustainedObservableCleanSeconds(
        [
          { t: 0, bad: false },
          { t: 0.5, bad: null },
          { t: 1, bad: false },
          { t: 1.5, bad: false },
        ],
        2,
      ),
    ).toBe(2)
  })

  it('removes an isolated detector jump without flattening real movement', () => {
    const readings = [
      { t: 0, elbowDeg: 171, hipOffset: 0.02 },
      { t: 1, elbowDeg: 170, hipOffset: 0.04 },
      { t: 2, elbowDeg: 112, hipOffset: 0.06 },
      { t: 3, elbowDeg: 169, hipOffset: 0.08 },
      { t: 4, elbowDeg: 168, hipOffset: 0.1 },
    ]
    const ignored = suppressIsolatedMetricSpikes(readings)
    expect(ignored).toEqual({ metricsIgnored: 1, framesTouched: 1 })
    expect(readings[2].elbowDeg).toBeUndefined()
    expect(readings[2].hipOffset).toBe(0.06)
  })

  it('drops an abrupt timer-edge dismount but keeps a gradual late form loss', () => {
    const held = Array.from({ length: 7 }, (_, index) => ({
      t: index,
      elbowDeg: 168,
      kneeDeg: 164,
      hipAngleDeg: 160,
      hipOffset: 0,
      leanRatio: 0.5,
    }))
    const withDismount = [
      ...held,
      { t: 7.5, elbowDeg: 166, kneeDeg: 52, hipAngleDeg: 64, hipOffset: -0.5, leanRatio: 0.05 },
    ]
    expect(trimTerminalDismountFrames(withDismount, 7.5)).toEqual(held)

    const gradual = Array.from({ length: 8 }, (_, index) => ({
      t: index,
      elbowDeg: 174 - index,
      kneeDeg: 170 - index * 2,
      hipAngleDeg: 165 - index * 2,
      hipOffset: -index * 0.02,
      leanRatio: 0.55 - index * 0.02,
    }))
    expect(trimTerminalDismountFrames(gradual, 7)).toHaveLength(gradual.length)
  })
})

describe('form scoring', () => {
  it('gives no deduction inside the FIG 5° free band and none below zero', () => {
    expect(bandedScore(0)).toBe(100)
    expect(bandedScore(5)).toBe(100)
    expect(bandedScore(20)).toBe(70)
    expect(bandedScore(45)).toBe(30)
    expect(bandedScore(200)).toBe(0)
  })

  const tuck = POSE_PROFILES['tuck-planche']
  const allJudged = { elbow: true, knee: true, hipAngle: true, line: true, lean: true, shrug: true }

  it('uses the same measurement deadband for red flags as the numeric score', () => {
    const full = POSE_PROFILES['full-planche']
    expect(
      materialIssuesForReading(
        {
          t: 0,
          elbowDeg: 177.1,
          kneeDeg: 173.1,
          hipAngleDeg: 170.1,
          hipOffset: 0.159,
          leanRatio: 0.391,
          shrugRatio: 0.271,
        },
        full,
        allJudged,
      ),
    ).toEqual([])
    expect(
      materialIssuesForReading(
        {
          t: 0,
          elbowDeg: 160,
          kneeDeg: 150,
          hipAngleDeg: 140,
          hipOffset: 0.4,
          leanRatio: 0.2,
          shrugRatio: 0.2,
        },
        full,
        allJudged,
      ),
    ).toEqual(expect.arrayContaining(['arms', 'knees', 'closed', 'pike', 'lean', 'shrug']))
  })

  it('scores a clean hold at 100 across every judged criterion', () => {
    const scored = computeFormScore({
      profile: tuck,
      judged: allJudged,
      elbowDeg: 178,
      hipOffset: 0.05,
      leanRatio: 0.4,
      shrugRatio: 0.45,
      drift: 0.01,
      cleanRatio: 1,
    })
    expect(scored?.score).toBe(100)
    expect(scored?.subscores.every((s) => s.score === 100)).toBe(true)
  })

  it('calls the screen-relative line score hip height, not the separate hip-opening angle', () => {
    const scored = computeFormScore({
      profile: POSE_PROFILES['full-planche'],
      judged: allJudged,
      hipAngleDeg: 150,
      hipOffset: 0,
    })!
    expect(scored.subscores.find((s) => s.key === 'line')?.label).toBe('Hip height')
    expect(scored.subscores.find((s) => s.key === 'hipAngle')?.label).toBe('Hip opening')
  })

  it('drops the headline score when the elbows bend materially', () => {
    const clean = computeFormScore({
      profile: tuck,
      judged: allJudged,
      elbowDeg: 178,
      cleanRatio: 1,
    })!
    const bent = computeFormScore({
      profile: tuck,
      judged: allJudged,
      elbowDeg: 140,
      cleanRatio: 1,
    })!
    expect(bent.score).toBeLessThan(clean.score)
    expect(bent.subscores.find((s) => s.key === 'elbow')?.score).toBeLessThan(70)
  })

  it('excludes criteria the camera did not judge instead of guessing them', () => {
    const scored = computeFormScore({
      profile: tuck,
      judged: { ...allJudged, elbow: false },
      elbowDeg: 120,
      hipOffset: 0,
      cleanRatio: 1,
    })!
    expect(scored.subscores.some((s) => s.key === 'elbow')).toBe(false)
  })

  it('refuses to score when nothing was judged', () => {
    expect(
      computeFormScore({
        profile: tuck,
        judged: { elbow: false, knee: false, hipAngle: false, line: false, lean: false, shrug: false },
      }),
    ).toBeNull()
  })

  it('prioritises bent arms over every cosmetic fault in the fix-first cue', () => {
    expect(pickFixFirst(['knees', 'twist', 'arms'])?.issue).toBe('arms')
    expect(pickFixFirst([])).toBeNull()
  })
})

describe('readiness rails', () => {
  it('starts a new athlete with a baseline instead of claiming 99 rest days', () => {
    const plan = buildPlan(state(), Date.now())

    expect(plan.dayType).toBe('build')
    expect(plan.dayReason).toContain('Baseline session')
    expect(plan.dayReason).not.toContain('99')
    expect(plan.warmup).toBe('standard')
    expect(plan.decisions.map((decision) => decision.text).join(' ')).not.toContain('days off')
  })

  it('never shows the never-trained sentinel as a day count', () => {
    // An athlete who trains only light sessions has real history but has never
    // hit the loaded-strain bar, so daysSinceLoaded stays at its sentinel. It
    // used to be printed verbatim: "No hard training in 99 days" two days
    // after they last trained.
    const now = Date.now()
    const light = (daysAgo: number) =>
      session('foundations', [log('wrist-circles', 10, { kind: 'reps', section: 'warmup' })], {
        startedAt: now - daysAgo * DAY,
        workoutName: 'Training Day',
      })
    const sessions = [light(8), light(6), light(4), light(2)]
    const sig = readSignals({ ...state(), sessions }, now)
    expect(sig.hasLoadedSession).toBe(false)
    expect(sig.restDays).toBe(2)

    const plan = buildPlan({ ...state(), sessions }, now)
    const everything = [plan.dayReason, ...plan.decisions.map((d) => d.text)].join(' ')
    expect(everything).not.toContain('99')
    expect(plan.dayReason).toContain('hard-training load')

    // A genuinely loaded history still reports real numbers.
    const loaded = [
      session(
        'foundations',
        Array.from({ length: 5 }, () => log('ppp-hold', 30, { form: form() })),
        { startedAt: now - 3 * DAY, workoutName: 'Training Day', rpe: 8 },
      ),
    ]
    const loadedSig = readSignals({ ...state(), sessions: loaded }, now)
    expect(loadedSig.hasLoadedSession).toBe(true)
    expect(loadedSig.daysSinceLoaded).toBe(3)
  })

  it('keeps return-from-break warm-up advice when a real prior session exists', () => {
    const now = Date.now()
    const previous = session(
      'foundations',
      [
        log('wrist-rocks', 8, { kind: 'reps', section: 'warmup' }),
        log('ppp-hold', 12),
      ],
      { startedAt: now - 5 * DAY },
    )
    const plan = buildPlan({ ...state(), sessions: [previous] }, now)

    expect(plan.warmup).toBe('extended')
    expect(plan.decisions.map((decision) => decision.text).join(' ')).toContain('last logged workout was 5 days ago')
  })

  it('distinguishes hard skill work, completed lifts and hard sport when describing recovery', () => {
    const monday = +new Date(2026, 10, 30, 10)
    const friday = monday - 3 * DAY
    const wednesday = monday - 5 * DAY
    const previous = session('foundations', [log('ppp-hold', 20, { at: wednesday })], { startedAt: wednesday })
    const gym = defaultGym(['floor'], 'kg', wednesday)
    gym.sessions = [{ id: 'lift', locationId: 'home', name: 'Lower body', startedAt: friday, endedAt: friday + 60_000,
      exercises: [{ exerciseId: 'goblet-squat', sets: [
        { reps: 10, kg: 16, at: friday }, { reps: 5, warmup: true, at: monday }, { reps: 0, at: monday }, { reps: 10, at: monday + DAY },
      ] }] }]
    const athlete = { ...state(), startedAt: wednesday, sessions: [previous], gym }
    const plan = buildPlan(athlete, monday)
    expect(plan.signals.restDays).toBe(3)
    expect(plan.signals.skillRestDays).toBe(5)
    expect(plan.dayReason).toContain('last hard skill session was 5 days ago')
    expect(plan.dayReason).toContain('gym workout was 3 days ago')

    const sunday = monday - DAY
    const game = { kind: 'game' as const, legs: true, rpe: 8, minutes: 60 }
    gym.prefs = { ...defaultPrefs(wednesday), sportSchedule: [{ ...game, weekday: 0, hour: 10 }] }
    const scheduled = buildPlan(athlete, monday)
    expect(scheduled.dayType).toBe('build')
    expect(scheduled.dayReason).toMatch(/schedule shows.*yesterday/)
    expect(scheduled.signals.restDays).toBe(3)
    gym.activities = [{ ...game, id: 'game', at: sunday, updatedAt: sunday }]
    const played = buildPlan(athlete, monday)
    expect(played.signals.restDays).toBe(1)
    expect(played.signals.daysSinceLoaded).toBe(5)
    expect(played.dayReason).toMatch(/You logged.*yesterday/)
  })

  it('treats a timer target as missed when athlete and camera agree the clean time fell short', () => {
    const now = Date.now()
    const logged = session(
      'foundations',
      [log('ppp-hold', 12, { target: 10, form: form('slipped', true, ['sag'], 0.9, 8, 8 / 12) })],
      { startedAt: now - 3 * DAY },
    )
    expect(readSignals({ ...state(), sessions: [logged] }, now).mainHitRate).toBe(0)
  })

  it('targets accessories at a recurring camera-detected limiter', () => {
    const now = Date.now()
    const pike = form('slipped', true, ['pike'])
    const history = session(
      'advtuck',
      [
        log('adv-tuck-planche', 10, { form: pike }),
        log('adv-tuck-planche', 9, { form: pike }),
        log('adv-tuck-planche', 8, { form: pike }),
      ],
      { startedAt: now - 3 * DAY },
    )
    const athlete = { ...state('advtuck'), sessions: [history] }
    const plan = buildPlan(athlete, now)
    const workout = todaysSession(athlete, plan)

    expect(plan.limiter?.label).toBe('Body-line strength')
    expect(plan.accessoryEmphasis).toBe('core')
    expect(workout.blocks.some((block) => block.exerciseId === 'arch-hold')).toBe(true)
  })

  it('uses many reviewed clips as consensus instead of extra chances for a false limiter', () => {
    const now = Date.now()
    const occasionalPike = [0, 1].map(() =>
      log('adv-tuck-planche', 10, { form: form('slipped', true, ['pike']) }),
    )
    const clean = Array.from({ length: 6 }, () =>
      log('adv-tuck-planche', 10, { form: form('clean', true, []) }),
    )
    const history = session('advtuck', [...occasionalPike, ...clean], {
      startedAt: now - DAY,
    })
    expect(readSignals({ ...state('advtuck'), sessions: [history] }, now).topFormIssue).toBeNull()

    const consensus = session(
      'advtuck',
      [
        ...Array.from({ length: 4 }, () =>
          log('adv-tuck-planche', 10, { form: form('slipped', true, ['pike']) }),
        ),
        ...Array.from({ length: 4 }, () =>
          log('adv-tuck-planche', 10, { form: form('clean', true, []) }),
        ),
      ],
      { startedAt: now - DAY },
    )
    expect(readSignals({ ...state('advtuck'), sessions: [consensus] }, now).topFormIssue).toEqual({
      issue: 'pike',
      count: 4,
      of: 8,
    })
  })

  it('switches to technique work when filmed holds repeatedly break down early', () => {
    const now = Date.now()
    const earlyBreak = form('slipped', true, [], 0.9, 6, 0.6)
    const history = session(
      'tuck',
      [
        log('tuck-planche', 10, { form: earlyBreak }),
        log('tuck-planche', 10, { form: earlyBreak }),
        log('tuck-planche', 10, { form: earlyBreak }),
      ],
      { startedAt: now - 3 * DAY },
    )
    const plan = buildPlan({ ...state('tuck'), sessions: [history] }, now)

    expect(plan.strategy).toBe('technique')
    expect(plan.limiter?.label).toBe('Hold durability')
    expect(plan.suggestMaxTest).toBe(false)
  })

  it('removes loaded upper-body work after a pain check-in', () => {
    const checkIn: CheckIn = { joints: 'pain', energy: 'ok', at: Date.now() }
    const plan = buildPlan(state('tuck'), Date.now(), checkIn)
    expect(plan.loadPermission).toBe('none')
    expect(todaysSession(state('tuck'), plan)).toEqual(painSafeRecoveryWorkout())
    // Asserted by category rather than by an id whitelist: the contract is
    // "nothing that loads the complaining tissue", and a whitelist has to be
    // remembered every time safe content is added, which is exactly when it
    // gets rubber-stamped instead of checked.
    const loaded = ['planche', 'push', 'scapula', 'wrist']
    for (const block of todaysSession(state('tuck'), plan).blocks) {
      expect(loaded).not.toContain(EXERCISE_BY_ID[block.exerciseId]?.category)
    }
  })

  it('leaves out the movements that load the region the athlete named', () => {
    // The failure this prevents: a sore lower back being prescribed arch
    // holds, leg lifts and hollow holds — the three things it should not do.
    const back = painSafeRecoveryWorkout(['lower-back'])
    const ids = back.blocks.map((b) => b.exerciseId)
    expect(ids).not.toContain('arch-hold')
    expect(ids).not.toContain('leg-lifts')
    expect(ids).not.toContain('hollow-hold')
    expect(back.blocks.length).toBeGreaterThan(0)
    expect(back.focus).toMatch(/lower back/i)

    // A wrist complaint keeps the core work but drops the hands-down mobility.
    const wrist = painSafeRecoveryWorkout(['wrist'])
    expect(wrist.blocks.map((b) => b.exerciseId)).not.toContain('cat-cow')
    expect(wrist.blocks.map((b) => b.exerciseId)).toContain('hollow-hold')
    for (const region of ['hip', 'knee', 'ankle', 'lower-back'] as const) {
      const recovery = painSafeRecoveryWorkout([region])
      expect(recovery.blocks.map((b) => b.exerciseId)).toEqual(['supported-shoulder-roll'])
      expect(recovery.focus).toContain('Rest today')
      expect(painSafeRecoveryWorkout([region, 'shoulder']).blocks.map((b) => b.exerciseId)).toEqual(['supported-rest'])
    }
    expect(painSafeRecoveryWorkout(['other']).blocks.every((b) => b.section === 'cooldown')).toBe(true)

    // Every region combination still yields a usable session, never an empty
    // screen — an athlete handed nothing stops reporting pain at all.
    for (const region of BODY_REGIONS) {
      expect(painSafeRecoveryWorkout([region]).blocks.length).toBeGreaterThan(0)
    }
    expect(painSafeRecoveryWorkout([...BODY_REGIONS]).blocks.length).toBeGreaterThan(0)
  })

  it('stops straight-arm loading for an elbow niggle, not just reduces it', () => {
    // Every other niggle scales the session back. An elbow is the one that
    // should stop it: the tissue is a tendon, and it is the exact tissue a
    // planche loads hardest.
    const now = Date.now()
    const elbow: CheckIn = { joints: 'niggle', energy: 'ok', at: now, regions: ['elbow'] }
    const wrist: CheckIn = { joints: 'niggle', energy: 'ok', at: now, regions: ['wrist'] }
    expect(buildPlan(state('tuck'), now, elbow).loadPermission).toBe('none')
    expect(buildPlan(state('tuck'), now, wrist).loadPermission).toBe('reduced')
    expect(buildPlan(state('tuck'), now, elbow).suggestMaxTest).toBe(false)
  })
})

describe('stage-specific planche lean programming', () => {
  function generatedWorkout(
    stepId: AppState['stepId'],
    dayType: 'build' | 'technique' = 'build',
    sessionMinutes = 60,
    sessions: Session[] = [],
  ) {
    const base = state(stepId)
    const athlete = {
      ...base, sessions,
      settings: { ...base.settings, sessionMinutes },
    }
    const plan = {
      ...buildPlan(athlete, Date.now()),
      dayType,
      loadPermission: 'normal' as const,
      warmup: 'standard' as const,
      volumeFactor: 1,
      queueUnlockAttempt: false,
    }
    return todaysSession(athlete, plan)
  }

  it('keeps a primer plus meaningful lean strength work at Tuck', () => {
    const leans = generatedWorkout('tuck').blocks.filter(
      (block) => block.exerciseId === 'planche-lean',
    )

    expect(leans).toEqual([
      expect.objectContaining({ section: 'warmup', sets: 1, target: { kind: 'hold', sec: 8 } }),
      expect.objectContaining({ section: 'strength', sets: 3, target: { kind: 'hold', sec: 12 } }),
    ])
  })

  it.each([
    // [lean answer at placement, working target, primer]
    [8, 5, 3], // "Up to 12s": the fixed 8s primer was this athlete's whole max
    [18, 11, 6],
    [32, 12, 6],
  ] as const)(
    'primes the lean step with less than its working sets (answered %ss)',
    (answered, workingSec, primerSec) => {
      const athlete: AppState = {
        ...state('lean'),
        assessment: { at: 0, answers: { 'planche-lean': answered }, placedStepId: 'lean', confidence: 'good', gapIds: [] },
      }
      const plan = {
        ...buildPlan(athlete, Date.now()),
        dayType: 'build' as const,
        loadPermission: 'normal' as const,
        warmup: 'standard' as const,
        volumeFactor: 1,
        queueUnlockAttempt: false,
      }
      const leans = todaysSession(athlete, plan).blocks.filter((block) => block.exerciseId === 'planche-lean')
      const primer = leans.find((block) => block.section === 'warmup')
      const working = leans.find((block) => block.section === 'main' && block.role === 'skill')
      expect(working?.target).toEqual({ kind: 'hold', sec: workingSec })
      expect(primer?.target).toEqual({ kind: 'hold', sec: primerSec })
    },
  )

  it('does not trade a lean set for frog stand practice, only for a maximal attempt', () => {
    // A bridge costs a key-hold set because next-shape attempts are maximal
    // straight-arm efforts. The frog stand is a bent-arm balance drill, so at
    // the lean step it took a quarter of a beginner's lean practice for nothing.
    const leanAthlete: AppState = {
      ...state('lean'),
      assessment: { at: 0, answers: { 'planche-lean': 8 }, placedStepId: 'lean', confidence: 'good', gapIds: [] },
    }
    const planFor = (athlete: AppState) => ({
      ...buildPlan(athlete, Date.now()),
      dayType: 'build' as const,
      loadPermission: 'normal' as const,
      warmup: 'standard' as const,
      volumeFactor: 1,
      setsDelta: 0,
      queueUnlockAttempt: false,
    })
    const blocks = todaysSession(leanAthlete, planFor(leanAthlete)).blocks
    expect(blocks.some((b) => b.role === 'bridge' && b.exerciseId === 'frog-stand')).toBe(true)
    const lean = blocks.find((b) => b.section === 'main' && b.role === 'skill')
    expect(lean?.target).toEqual({ kind: 'hold', sec: 5 })
    expect(lean?.sets).toBe(mainHoldSets(5, 0, 1, false))
  })

  it.each([undefined, 0, 15] as const)(
    'aims frog stand practice at its early-promotion hold, whatever was answered (%s)',
    (answered) => {
      // Practice is held as long as balance lasts; the target is the bar it is
      // attempting, not a fraction of the last attempt.
      const answers: Record<string, number> = { 'planche-lean': 18 }
      if (answered !== undefined) answers['frog-stand'] = answered
      const athlete: AppState = {
        ...state('lean'),
        assessment: { at: 0, answers, placedStepId: 'lean', confidence: 'good', gapIds: [] },
      }
      const plan = {
        ...buildPlan(athlete, Date.now()),
        dayType: 'build' as const,
        loadPermission: 'normal' as const,
        warmup: 'standard' as const,
        volumeFactor: 1,
        queueUnlockAttempt: false,
        queueRetest: false,
      }
      const frog = todaysSession(athlete, plan).blocks.find((block) => block.role === 'bridge')
      expect(frog?.exerciseId).toBe('frog-stand')
      expect(frog?.target).toEqual({ kind: 'hold', sec: STEP_BY_ID.frog.startSec })
    },
  )

  it('prioritises the Tuck lean over generic accessories in a standard session', () => {
    const leans = generatedWorkout('tuck', 'build', 30).blocks.filter(
      (block) => block.exerciseId === 'planche-lean',
    )

    expect(leans.some((block) => block.section === 'strength')).toBe(true)
  })

  it.each(['advtuck', 'oneleg', 'straddle', 'full'] as const)(
    'keeps lean strength work after the main holds at %s, not only a primer',
    (stepId) => {
      // Changed on the athlete's request (2026-11-01): accessory leans belong
      // at every level, including the long-lever steps, after the main work.
      const leans = generatedWorkout(stepId).blocks.filter(
        (block) => block.exerciseId === 'planche-lean',
      )

      expect(leans).toEqual([
        expect.objectContaining({ section: 'warmup', sets: 1, target: { kind: 'hold', sec: 8 } }),
        expect.objectContaining({ section: 'strength', role: 'straight-arm', sets: 3, target: { kind: 'hold', sec: 10 } }),
      ])
      if (stepId !== 'advtuck') expect(leans[0].note).toContain('Primer only')
    },
  )

  it('keeps the main hold and straight-arm work with one scalable press for a new Foundations athlete', () => {
    const { blocks } = generatedWorkout('foundations')
    expect(blocks.find((b) => b.role === 'skill')?.exerciseId).toBe('ppp-hold')
    const presses = blocks.filter((b) => b.role === 'press' || b.role === 'pressing')
    expect(presses).toEqual([expect.objectContaining({ exerciseId: 'knee-pushup', sets: 2, target: { kind: 'reps', reps: 5 } })])
    expect(blocks.some((b) => b.role === 'straight-arm')).toBe(true)
  })

  it.each(['foundations', 'lean', 'frog', 'tuck', 'advtuck', 'oneleg', 'straddle', 'full'] as const)(
    'builds a complete session at %s: key hold, its push-up version, pressing and straight-arm work',
    (stepId) => {
      const at = Date.now() - 3 * DAY
      const history = stepId === 'foundations' ? [session(stepId, [
        log('pushup', 16, { at, kind: 'reps', section: 'strength' }),
      ], { startedAt: at, workoutKind: 'auto' })] : []
      const workout = generatedWorkout(stepId, 'build', 60, history)
      const roles = workout.blocks.map((block) => block.role)
      const key = workout.blocks.find((block) => block.role === 'skill')!
      const press = workout.blocks.find((block) => block.role === 'press')!

      expect(key.exerciseId).toBe(STEP_BY_ID[stepId].keyExerciseId)
      expect(press).toBeDefined()
      expect(press.target.kind).toBe('reps')
      expect(roles).toContain('pressing')
      expect(roles).toContain('straight-arm')
      // Order: the skill comes first, the strength work after it.
      expect(roles.indexOf('skill')).toBeLessThan(roles.indexOf('press'))
      expect(roles.indexOf('press')).toBeLessThan(roles.indexOf('pressing'))
      // Never the same exercise as both the press and the pressing accessory.
      const pressing = workout.blocks.find((block) => block.role === 'pressing')!
      expect(pressing.exerciseId).not.toBe(press.exerciseId)
    },
  )

  it('keeps lean work on a Tuck technique day, at a light dose that stays out of progression', () => {
    // Technique days once dropped leans and pressing entirely — and the coach
    // makes every day one while the camera keeps flagging a fault, so those
    // athletes lost their straight-arm work for as long as the fault lasted.
    const workout = generatedWorkout('tuck', 'technique')
    const leans = workout.blocks.filter((block) => block.exerciseId === 'planche-lean')

    expect(leans).toEqual([
      expect.objectContaining({ section: 'warmup', sets: 1, target: { kind: 'hold', sec: 8 } }),
      expect.objectContaining({ section: 'strength', sets: 2, target: { kind: 'hold', sec: 8 }, light: true }),
    ])
    const press = workout.blocks.find((block) => block.role === 'press')!
    expect(press.light).toBe(true)
    expect(press.sets).toBe(2)
    // One press on a light day, and never a maximal planche push-up.
    expect(workout.blocks.filter((block) => block.role === 'pressing')).toHaveLength(0)
    expect(press.exerciseId).not.toMatch(/planche-pushup$/)
  })
})

describe('recognizable coach session archetypes', () => {
  const strategyIds = ['balanced', 'volume', 'intensity', 'density', 'technique'] as const

  function workoutFor(strategy: (typeof strategyIds)[number], sessionMinutes = 60) {
    const athlete = {
      ...state('tuck'),
      settings: { ...state('tuck').settings, sessionMinutes, warmup: true },
    }
    const def = STRATEGY_BY_ID[strategy]
    const plan = {
      ...buildPlan(athlete, Date.now()),
      dayType: strategy === 'technique' ? ('technique' as const) : ('build' as const),
      strategy,
      strategyReason: `Testing ${def.name}.`,
      setsDelta: def.setsDelta,
      targetFactor: def.targetFactor,
      restMainSec: Math.round(150 * def.restFactor),
      restAccessorySec: strategy === 'density' ? 45 : 75,
      loadPermission: 'normal' as const,
      warmup: 'standard' as const,
      volumeFactor: 1,
      queueUnlockAttempt: false,
      accessoryEmphasis: 'none' as const,
      limiter: null,
    }
    return todaysSession(athlete, plan)
  }

  it('gives every strategy a distinct support-work identity without changing the key skill', () => {
    const workouts = strategyIds.map((strategy) => workoutFor(strategy))
    // A technique day keeps the same patterns at a light dose — its identity
    // is the dose, so the signature carries it.
    const signatures = workouts.map((workout) =>
      workout.blocks
        .filter((block) => block.section !== 'warmup' && block.section !== 'cooldown')
        .map((block) => `${block.exerciseId}${block.light ? ':light' : ''}`)
        .join('|'),
    )

    expect(new Set(signatures).size).toBe(strategyIds.length)
    for (const [index, workout] of workouts.entries()) {
      expect(workout.blocks).toContainEqual(
        expect.objectContaining({ exerciseId: 'tuck-planche', section: 'main' }),
      )
      expect(workout.name).toContain(STRATEGY_BY_ID[strategyIds[index]].name)
      expect(workout.focus).toContain(STRATEGY_BY_ID[strategyIds[index]].blurb)
    }
  })

  it('makes volume visibly larger, intensity fresher and density genuinely compact', () => {
    const volume = workoutFor('volume')
    const timedVolume = workoutFor('volume', 30)
    const intensity = workoutFor('intensity')
    const density = workoutFor('density', 30)
    const main = (workout: Workout) =>
      workout.blocks.find(
        (block) => block.exerciseId === 'tuck-planche' && block.section === 'main',
      )!
    const volumeTarget = main(volume).target
    const intensityTarget = main(intensity).target

    expect(main(volume).sets).toBeGreaterThan(main(intensity).sets)
    // A time budget gives up only the reach toward a minute of practice; the
    // volume day keeps its own extra sets, and stays larger than a balanced
    // day in the same thirty minutes.
    expect(main(timedVolume).sets).toBeGreaterThanOrEqual(main(volume).sets - (main(volume).reach ?? 0))
    expect(main(timedVolume).sets).toBeGreaterThan(main(workoutFor('balanced', 30)).sets)
    expect(timedVolume.minutes).toBeLessThanOrEqual(30)
    expect(volumeTarget.kind).toBe('hold')
    expect(intensityTarget.kind).toBe('hold')
    if (volumeTarget.kind === 'hold' && intensityTarget.kind === 'hold') {
      expect(volumeTarget.sec).toBeLessThan(intensityTarget.sec)
    }
    expect(density.minutes).toBeLessThanOrEqual(30)
    expect(density.blocks.some((block) => block.exerciseId === 'hollow-rocks')).toBe(true)
  })
})

describe('coach learning', () => {
  it('shapes the first recommended session of the day with the strategy it chose', () => {
    const yesterday = Date.now() - DAY
    const history = session(
      'tuck',
      [log('tuck-planche', 8, { form: { rating: 'clean', confirmed: true } })],
      {
        startedAt: yesterday,
        endedAt: yesterday + 30 * 60_000,
        workoutName: 'Training Day',
        // An ordinary coached day. The helper's default kind is a max test,
        // which is (correctly) maximal effort however short — and would make
        // today a skill day for an unrelated reason.
        workoutKind: 'auto',
        strategy: 'balanced',
      },
    )
    const athlete: AppState = {
      ...state('tuck'),
      sessions: [history],
      settings: { ...state('tuck').settings, sessionMinutes: 90, warmup: false },
    }

    const plan = buildPlan(athlete)
    const recommended = todaysSession(athlete)
    const recommendedMain = recommended.blocks.find(
      (block) => block.section === 'main' && block.exerciseId === 'tuck-planche',
    )!
    const balanced = todaysSession(athlete, {
      ...plan,
      strategy: 'balanced',
      setsDelta: 0,
      targetFactor: 1,
    })
    const balancedMain = balanced.blocks.find(
      (block) => block.section === 'main' && block.exerciseId === 'tuck-planche',
    )!

    expect(plan.strategy).toBe('volume')
    expect(recommended.strategy).toBe('volume')
    expect(recommendedMain.sets).toBeGreaterThan(balancedMain.sets)
    expect(recommendedMain.target).toMatchObject({ kind: 'hold' })
    expect(balancedMain.target).toMatchObject({ kind: 'hold' })
    if (recommendedMain.target.kind === 'hold' && balancedMain.target.kind === 'hold') {
      expect(recommendedMain.target.sec).toBeLessThanOrEqual(balancedMain.target.sec)
    }
  })

  it('shows tried-but-not-yet-measurable coach work instead of calling it untested', () => {
    expect(formatStrategyEvidence({ attempts: 0, n: 0, secPerWeek: 0 })).toBe('not tried yet')
    expect(formatStrategyEvidence({ attempts: 1, n: 0, secPerWeek: 0 })).toContain('waiting for a later session')
    expect(formatStrategyEvidence({ attempts: 2, n: 1, secPerWeek: 0.7 })).toContain('1/2 results measured')
  })

  it('learns from an athlete who never films, without weakening the unlock bar', () => {
    // The bug this pins: learning used the *unlock* evidence chain, so an
    // athlete who trains honestly but does not film and flight-confirm every
    // set produced no evidence at all and every strategy read "not tested
    // yet" forever, however long they trained.
    const t = Date.now() - 20 * DAY
    const unfilmed = (value: number, day: number, strategy?: Session['strategy']) =>
      // Held to the limit: a hold logged at its own target with no reason
      // reads as stopped at the call, which measures nothing.
      session('tuck', [log('tuck-planche', value, { endReason: 'effort', form: { rating: 'clean', confirmed: true } })], {
        startedAt: t + day * DAY,
        workoutName: 'Training Day',
        ...(strategy ? { strategy } : {}),
      })
    const sessions = [
      unfilmed(8, 0),
      unfilmed(8, 2),
      unfilmed(9, 4, 'volume'),
      unfilmed(12, 6),
      unfilmed(13, 8),
    ]
    const learned = armStats({ ...state('tuck'), sessions })
    const volume = learned.find((arm) => arm.id === 'volume')!
    expect(volume.attempts).toBe(1)
    expect(volume.n).toBe(1)
    expect(volume.rawMean).toBeGreaterThan(0)

    // The unlock bar is untouched: none of those sets carries camera evidence
    // or flight confirmation, so none of them may unlock anything.
    expect(qualifyingProgress({ sessions }, 'tuck').value).toBe(0)
  })

  it('will not learn from a hold the athlete said fell apart, or from Quick Log', () => {
    const broke = session(
      'tuck',
      [log('tuck-planche', 30, { form: { rating: 'broke', confirmed: true } })],
      { workoutName: 'Training Day' },
    )
    expect(sessionLearningValue(broke, 'tuck')).toBe(0)

    const quick = session('tuck', [log('tuck-planche', 30, { form: form() })], {
      workoutName: 'Quick Log',
    })
    expect(sessionLearningValue(quick, 'tuck')).toBe(0)
  })

  it('credits an agreed camera-verified window rather than the stopwatch when filmed', () => {
    const filmed = session(
      'tuck',
      [log('tuck-planche', 20, { form: form('slipped', true, ['sag'], 0.9, 12, 0.6) })],
      { workoutName: 'Training Day' },
    )
    expect(sessionLearningValue(filmed, 'tuck')).toBe(12)
    // Warm-ups and accessories are not the key hold, whatever their length.
    const warmup = session(
      'tuck',
      [log('tuck-planche', 30, { section: 'warmup', form: form() })],
      { workoutName: 'Training Day' },
    )
    expect(sessionLearningValue(warmup, 'tuck')).toBe(0)
  })

  it('does not let a disputed camera guess lower coach performance or working targets', () => {
    // Mirrors the exported-data failure: the athlete reviewed a hold as clean,
    // while the camera claimed bent arms and only a fraction of a second. The
    // clip remains non-qualifying for progression, but the disagreement must
    // not poison the separate day-to-day coaching path.
    const disputedSet = log('tuck-planche', 10, {
      target: 6,
      form: form('clean', true, ['arms'], 0.9, 0.2, 0.02),
    })
    const trained = session('tuck', [disputedSet], {
      workoutName: 'Training Day',
      startedAt: Date.now() - DAY,
    })
    const athlete = { ...state('tuck'), sessions: [trained] }

    expect(trustedCameraEvidence(disputedSet)).toBe(false)
    expect(progressionCredit(disputedSet, 'tuck-planche')).toBe(0)
    expect(trainingSetValue(disputedSet)).toBe(10)
    expect(sessionLearningValue(trained, 'tuck')).toBe(10)
    expect(readSignals(athlete).mainHitRate).toBe(1)
    expect(adaptiveTarget(athlete, 'tuck')).toBe(6)
  })

  it('carries the previous step\'s ranking into a fresh step as an order, not a claim', () => {
    // Unlocking resets every arm to zero evidence. Without this the coach
    // re-explored in listed order, spending its first sessions at a new step
    // rediscovering what it had just learned at the old one.
    const t = Date.now() - 30 * DAY
    const at = (day: number) => t + day * DAY
    const leanSession = (value: number, day: number, strategy?: Session['strategy']) =>
      session('lean', [log('planche-lean', value, { endReason: 'effort', form: { rating: 'clean', confirmed: true } })], {
        startedAt: at(day),
        workoutName: 'Training Day',
        ...(strategy ? { strategy } : {}),
      })
    // At the previous step, density clearly outperformed technique.
    const sessions = [
      leanSession(10, 0),
      leanSession(10, 2),
      leanSession(11, 4, 'technique'),
      leanSession(11, 6),
      leanSession(12, 8),
      leanSession(13, 10, 'density'),
      leanSession(22, 12),
      leanSession(24, 14),
    ]
    const atNewStep: AppState = { ...state('tuck'), sessions, unlocked: ['foundations', 'lean', 'tuck'] }

    expect(previousTrainedStep(atNewStep)).toBe('lean')
    // Nothing is claimed about the new step: all arms still read untested.
    expect(armStats(atNewStep).every((arm) => arm.attempts === 0 && arm.n === 0)).toBe(true)
    // But the best prior arm is what gets tried first, and it says why.
    const pick = pickStrategy(atNewStep)
    expect(pick.strategy).toBe('density')
    expect(pick.exploring).toBe(true)
    expect(pick.reason).toContain('Planche Lean')

    // With no prior history at all, the original baseline wording stands.
    const brandNew = pickStrategy(state('foundations'))
    expect(brandNew.reason).toContain('Starting with a baseline')
  })

  it('surfaces measured strategy rates from the sample history', () => {
    // The demo history rotates all five strategies over 27 sessions; if the
    // panel shows "not tested yet" for every one of them, learning is broken.
    const stats = armStats(buildSampleState())
    expect(stats.filter((arm) => arm.attempts > 0).length).toBe(5)
    expect(stats.some((arm) => arm.n > 0 && (arm.secPerWeek ?? 0) > 0)).toBe(true)
  })

  it('offers kit advice only when it would change something today', () => {
    const floorAthlete = (patch: Partial<AppState['profile']> = {}): AppState => ({
      ...state('tuck'),
      profile: { ...state('tuck').profile, equipment: ['floor'], ...patch },
    })

    // Silent by default: a standing advert every session is noise.
    expect(equipmentAdvice(floorAthlete())).toEqual([])
    // ...but the moment wrists are the complaint, the fix is named.
    expect(equipmentAdvice(floorAthlete(), 'niggle')[0]?.text).toContain('Parallettes')
    expect(equipmentAdvice(floorAthlete({ injuryNote: 'left wrist sore' }))[0]?.text).toContain('Parallettes')
    // Early steps are floor-friendly, so it stays quiet there.
    expect(
      equipmentAdvice({ ...floorAthlete(), stepId: 'foundations', unlocked: ['foundations'] }, 'niggle'),
    ).toEqual([])

    // Owns them but is still on the floor: point at the setting, not the shop.
    const owner = equipmentAdvice(
      {
        ...state('tuck'),
        profile: { ...state('tuck').profile, equipment: ['floor', 'parallettes'], preferredSurface: 'floor' },
      },
      'niggle',
    )
    expect(owner[0]?.text).toContain('parallettes but your main holds are set to the floor')

    // Straddle work without a band explains what the session is missing.
    const straddle = equipmentAdvice({
      ...state('straddle'),
      profile: { ...state('straddle').profile, equipment: ['floor', 'parallettes'] },
    })
    expect(straddle[0]?.text).toContain('resistance band')
    expect(
      equipmentAdvice({
        ...state('straddle'),
        profile: { ...state('straddle').profile, equipment: ['floor', 'band', 'pullup-bar'] },
      }),
    ).toEqual([])
  })

  it('keeps a single bad camera score from reversing the quality trend', () => {
    const start = Date.now() - 5 * DAY
    expect(
      robustSlopePerWeek([
        { at: start, value: 70 },
        { at: start + DAY, value: 71 },
        { at: start + 2 * DAY, value: 10 },
        { at: start + 3 * DAY, value: 73 },
        { at: start + 4 * DAY, value: 74 },
      ]),
    ).toBeCloseTo(7)
  })

  it('compares follow-up performance with a prior baseline, not the arm session peak', () => {
    const t = Date.now() - 5 * DAY
    const history = [
      session('foundations', [log('ppp-hold', 10, { endReason: 'effort', form: form() })], { startedAt: t }),
      session('foundations', [log('ppp-hold', 11, { endReason: 'effort', form: form() })], { startedAt: t + DAY }),
      session('foundations', [log('ppp-hold', 20, { endReason: 'effort', form: form() })], {
        startedAt: t + 2 * DAY,
        strategy: 'intensity',
      }),
      session('foundations', [log('ppp-hold', 12, { endReason: 'effort', form: form() })], { startedAt: t + 4 * DAY }),
    ]
    expect(rewardFor(history, history[2])).toBeGreaterThan(0)
  })

  it('discounts seconds the camera watched decay, and pain that follows a strategy', () => {
    const t = Date.now() - 5 * DAY
    const build = (cleanRatio: number, checkIn?: CheckIn) => [
      session('foundations', [log('ppp-hold', 10, { endReason: 'effort', form: form() })], { startedAt: t }),
      session('foundations', [log('ppp-hold', 11, { endReason: 'effort', form: form() })], { startedAt: t + DAY }),
      session(
        'foundations',
        [
          log('ppp-hold', 20, { endReason: 'effort',
            form: form(
              cleanRatio >= 0.8 ? 'clean' : 'slipped',
              true,
              cleanRatio >= 0.8 ? [] : ['arms'],
              0.9,
              20 * cleanRatio,
              cleanRatio,
            ),
          }),
          log('ppp-hold', 19, { endReason: 'effort',
            form: form(
              cleanRatio >= 0.8 ? 'clean' : 'slipped',
              true,
              cleanRatio >= 0.8 ? [] : ['arms'],
              0.9,
              19 * cleanRatio,
              cleanRatio,
            ),
          }),
        ],
        { startedAt: t + 2 * DAY, strategy: 'intensity' },
      ),
      session('foundations', [log('ppp-hold', 12, { endReason: 'effort', form: form() })], {
        startedAt: t + 4 * DAY,
        ...(checkIn ? { checkIn } : {}),
      }),
    ]
    const clean = build(1)
    const sloppy = build(0.85)
    const cleanReward = rewardFor(clean, clean[2])!
    expect(rewardFor(sloppy, sloppy[2])!).toBeLessThan(cleanReward)

    const pained = build(1, { joints: 'pain', energy: 'ok', at: t + 4 * DAY })
    expect(rewardFor(pained, pained[2])!).toBeLessThan(cleanReward)
  })

  it('never lets unconfirmed or athlete-disputed camera guesses change coaching', () => {
    const disputed = log('ppp-hold', 12, {
      form: form('clean', true, ['arms', 'lean'], 0.9, 4, 0.33),
    })
    const unconfirmed = log('ppp-hold', 12, {
      form: form('broke', false, ['arms', 'lean'], 0.9, 4, 0.33),
    })
    expect(trustedCameraEvidence(disputed)).toBe(false)
    expect(trustedCameraEvidence(unconfirmed)).toBe(false)

    const athlete = {
      ...state(),
      sessions: [
        session('foundations', [disputed, unconfirmed, disputed], {
          startedAt: Date.now() - DAY,
        }),
      ],
    }
    const signals = readSignals(athlete)
    expect(signals.cameraSetCount).toBe(0)
    expect(signals.meanCleanRatio).toBeNull()
    expect(signals.topFormIssue).toBeNull()
    expect(buildPlan(athlete).decisions.some((d) => d.text.includes('camera verified only'))).toBe(false)
  })

  it('explains repeated camera disagreement and excludes its trends from the prescription', () => {
    const now = Date.now()
    const disagreed = Array.from({ length: 3 }, () =>
      log('ppp-hold', 12, {
        form: form('clean', true, ['arms'], 0.9, 3, 0.25),
      }),
    )
    const athlete = {
      ...state(),
      sessions: [session('foundations', disagreed, { startedAt: now - DAY })],
    }
    const signals = readSignals(athlete, now)
    const plan = buildPlan(athlete, now)

    expect(signals.cameraReviewedCount).toBe(3)
    expect(signals.cameraAgreementRate).toBe(0)
    expect(signals.meanCleanRatio).toBeNull()
    // Which way they disagree is measured, not assumed: three holds rated
    // Clean that the camera flagged for the elbows.
    expect(signals.cameraDisagreement).toEqual({ cameraStricter: 3, athleteStricter: 0, topCameraIssue: 'arms' })
    const line = plan.decisions.find((decision) => decision.text.includes('matched your own rating'))
    expect(line?.text).toMatch(/elbows bending on holds you rated Clean/)
    expect(line?.text).toMatch(/leaves its readings out of today's plan/)
  })

  it('flags a chronically unseen criterion as a placement problem, not a form fault', () => {
    const now = Date.now()
    const unseenForm = (): FormCheck => ({
      rating: 'clean',
      confirmed: true,
      auto: { issues: [], confidence: 0.8, unseen: ['forward lean'] },
    })
    const history = session(
      'foundations',
      [
        log('ppp-hold', 10, { form: unseenForm() }),
        log('ppp-hold', 10, { form: unseenForm() }),
        log('ppp-hold', 10, { form: unseenForm() }),
      ],
      { startedAt: now - 2 * DAY },
    )
    const athlete = { ...state(), sessions: [history] }
    expect(readSignals(athlete, now).chronicUnseen).toEqual({
      criterion: 'forward lean',
      count: 3,
      of: 3,
    })
    expect(
      buildPlan(athlete, now).decisions.some((d) => d.text.includes('missed your forward lean')),
    ).toBe(true)
  })
})

describe('backup validation and normalization', () => {
  it('rejects unrelated valid JSON before destructive import work', () => {
    expect(() => validateImport({})).toThrow(/Fitness Lab backup/)
  })

  it('carries the new session settings through a normalize round-trip', () => {
    // Settings added later must survive export/import, or an athlete restoring
    // a backup silently reverts to the conservative defaults.
    const saved = {
      ...state(),
      settings: { ...state().settings, phoneWithinReach: true, stopLatencySec: 0.6 },
    }
    const restored = normalizeState(JSON.parse(JSON.stringify(saved)))
    expect(restored.settings.phoneWithinReach).toBe(true)
    expect(restored.settings.stopLatencySec).toBeCloseTo(0.6)
    // An absent field falls back to the safe default rather than undefined.
    const legacy = JSON.parse(JSON.stringify(saved))
    delete legacy.settings.phoneWithinReach
    expect(normalizeState(legacy).settings.phoneWithinReach).toBe(false)
    // And a junk value cannot make the walk-back allowance disappear.
    const junk = JSON.parse(JSON.stringify(saved))
    junk.settings.phoneWithinReach = 'yes please'
    expect(normalizeState(junk).settings.phoneWithinReach).toBe(false)
  })

  it('keeps a measured walk back through a backup, inside its bounds', () => {
    const withWalk = (walkBackSec: unknown) =>
      normalizeState(JSON.parse(JSON.stringify({ ...state(), settings: { ...state().settings, walkBackSec } }))).settings
        .walkBackSec
    expect(withWalk(3.4)).toBeCloseTo(3.4)
    expect(withWalk(0.3)).toBe(2)
    expect(withWalk(40)).toBe(8)
    expect(withWalk('fast')).toBeUndefined()
    expect(normalizeState(JSON.parse(JSON.stringify(state()))).settings.walkBackSec).toBeUndefined()
  })

  it('keeps play-through-silent only when it was switched on', () => {
    const withSilent = (soundThroughSilent: unknown) =>
      normalizeState(JSON.parse(JSON.stringify({ ...state(), settings: { ...state().settings, soundThroughSilent } })))
        .settings.soundThroughSilent
    expect(withSilent(true)).toBe(true)
    expect(withSilent('yes')).toBe(false)
    expect(withSilent(undefined)).toBe(false)
  })

  it('accepts a backup created by the current app version', () => {
    expect(() => validateImport(initialState())).not.toThrow()
  })

  it('sanitizes behavior settings and rebuilds derived progress', () => {
    const raw = {
      ...state(),
      settings: { ...state().settings, theme: 'broken', sound: 'false' },
      sessions: [
        session('foundations', [log('ppp-hold', 30, { form: form() })]),
      ],
      prs: {},
    }
    const normalized = normalizeState(raw)
    expect(normalized.settings.theme).toBe('dark')
    expect(normalized.settings.sound).toBe(true)
    const rebuilt = rebuildDerivedState(normalized)
    expect(rebuilt.prs['ppp-hold']?.value).toBe(30)
    expect(rebuilt.stepId).toBe('lean')
  })

  it('round-trips camera, flight, surface and surface-PR evidence through import', () => {
    const raw = {
      ...state(),
      prs: {
        'tuck-planche': {
          value: 5,
          at: Date.now(),
          bySurface: { parallettes: { value: 5, at: Date.now() } },
        },
      },
      sessions: [
        session('foundations', [
          log('ppp-hold', 12, {
            surface: 'parallettes',
            leadInSec: 2.5,
            form: {
              rating: 'clean' as const,
              confirmed: true,
              flightConfirmed: true,
              auto: {
                issues: [],
                heldIssues: [],
                confidence: 0.8,
                score: 77,
                shrugRatio: 0.3,
                asymmetry: 0.1,
                unseen: ['knees'],
              },
            },
          }),
        ]),
      ],
    }
    const auto = normalizeState(raw).sessions[0].sets[0].form?.auto
    expect(auto?.score).toBe(77)
    expect(auto?.shrugRatio).toBeCloseTo(0.3)
    expect(auto?.asymmetry).toBeCloseTo(0.1)
    expect(auto?.unseen).toEqual(['knees'])
    expect(auto?.heldIssues).toEqual([])
    expect(normalizeState(raw).sessions[0].sets[0]).toMatchObject({
      surface: 'parallettes',
      leadInSec: 2.5,
      form: { flightConfirmed: true },
    })
    expect(normalizeState(raw).prs['tuck-planche']?.bySurface?.parallettes?.value).toBe(5)
  })

  it('grandfathers pre-camera unlocks without changing the selected lower step', () => {
    const legacy = {
      ...state('lean'),
      version: 3,
      baseStepId: 'foundations',
      unlocked: ['foundations', 'lean', 'frog'],
      sessions: [],
    }
    const normalized = normalizeState(legacy)
    expect(normalized.grandfatheredStepId).toBe('frog')

    const rebuilt = rebuildDerivedState(normalized)
    expect(rebuilt.unlocked).toEqual(['foundations', 'lean', 'frog'])
    expect(rebuilt.stepId).toBe('lean')
  })
})

import { describe, expect, it } from 'vitest'
import type { AppState, BodyRegion, FormCheck, Session, SetLog, StepId } from '../types'
import { CURRENT_STATE_VERSION } from '../types'
import { initialState, normalizeState, rebuildDerivedState } from './store'
import { readSignals } from './signals'
import { buildPlan } from './coach'
import { painSafeRecoveryWorkout } from '../data/workouts'
import {
  CAPABILITY_JUMP_PCT,
  readLoadRamp,
  LEVER_FRACTION,
  readCapabilityJump,
  weightedHoldSeconds,
} from './loading'
import { STEP_BY_ID } from '../data/progressions'
import {
  CONFIDENCE_NOTE,
  MIN_FORECAST_POINTS,
  MAX_FORECAST_WEEKS,
  MIN_FORECAST_SPAN_DAYS,
  describeForecast,
  forecastUnlock,
  goalOutlook,
  qualifyingSeries,
} from './forecast'
import {
  FLAT_RATE,
  PLATEAU_LABEL,
  PLATEAU_MIN_DAYS,
  PLATEAU_MIN_SESSIONS,
  diagnosePlateau,
  recentBreakthrough,
} from './plateau'
import {
  ASSESSMENT_ITEMS,
  assessmentProgress,
  emphasisFromGaps,
  nextAssessmentItem,
  placeFromAssessment,
  type AssessmentAnswers,
} from './assessment'
import { diagnose as diagnoseProgress } from './diagnose'
import { synthesizeAthleteState } from './athleteSynth'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 7, 4)

function form(cleanSeconds?: number): FormCheck {
  return {
    rating: 'clean',
    confirmed: true,
    flightConfirmed: true,
    auto: { issues: [], confidence: 0.9, cleanSeconds, cleanRatio: 1 },
  }
}

/**
 * A measured best: held to the limit. Without a reason, a hold logged at its
 * own target reads as one stopped at the call — "at least this much".
 */
function holdSet(exerciseId: string, value: number, at: number, overrides: Partial<SetLog> = {}): SetLog {
  return {
    exerciseId,
    kind: 'hold',
    value,
    target: value,
    endReason: 'effort',
    section: 'main',
    at,
    form: form(),
    ...overrides,
  }
}

/** A history of verified session bests on the step's key hold. */
function historyOf(
  stepId: StepId,
  points: { daysAgo: number; value: number }[],
  overrides: Partial<Session> = {},
): Session[] {
  const key = STEP_BY_ID[stepId].keyExerciseId
  return points.map((p) => {
    const at = NOW - p.daysAgo * DAY
    return {
      id: `s-${p.daysAgo}-${p.value}`,
      startedAt: at,
      endedAt: at + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId,
      sets: [holdSet(key, p.value, at)],
      ...overrides,
    }
  })
}

function stateWith(stepId: StepId, sessions: Session[], patch: Partial<AppState> = {}): AppState {
  const base = initialState()
  return {
    ...base,
    profile: { ...base.profile, birthYear: 1990 }, // Adult coaching scenarios include maximum tests.
    onboarded: true,
    stepId,
    baseStepId: stepId,
    unlocked: [stepId],
    sessions,
    ...patch,
  }
}

// ———————————————————————— Migration into V2 ————————————————————————

describe('v5 and older data surviving the V2 upgrade', () => {
  /** A v5 save: no assessment, no regions, no training age. */
  const legacy = {
    version: 5,
    onboarded: true,
    name: 'Legacy',
    startedAt: NOW - 200 * DAY,
    stepId: 'advtuck',
    baseStepId: 'tuck',
    unlocked: ['foundations', 'lean', 'frog', 'tuck', 'advtuck'],
    sessions: [
      {
        id: 'old-1',
        startedAt: NOW - 30 * DAY,
        endedAt: NOW - 30 * DAY + 60_000,
        workoutName: 'Old session',
        workoutKind: 'auto',
        stepId: 'advtuck',
        sets: [{ exerciseId: 'adv-tuck-planche', kind: 'hold', value: 9, target: 8, section: 'main', at: NOW - 30 * DAY }],
        checkIn: { joints: 'niggle', energy: 'ok', at: NOW - 30 * DAY },
      },
    ],
    prs: { 'adv-tuck-planche': { value: 9, at: NOW - 30 * DAY } },
    achievementVersion: 0,
    achievements: { 'first-session': NOW - 190 * DAY },
    videoLinks: {},
    profile: { equipment: ['floor', 'parallettes'], goalStepId: 'straddle' },
    measurements: [{ at: NOW - 40 * DAY, weightKg: 72 }],
    settings: { theme: 'dark', weeklyGoal: 4 },
  }

  it('keeps every earned step, session, PR and achievement', () => {
    const s = normalizeState(legacy)
    expect(s.version).toBe(CURRENT_STATE_VERSION)
    expect(s.sessions).toHaveLength(1)
    expect(s.stepId).toBe('advtuck')
    expect(s.unlocked).toContain('advtuck')
    expect(s.prs['adv-tuck-planche'].value).toBe(9)
    expect(s.achievements['first-session']).toBeDefined()
    expect(s.measurements[0].weightKg).toBe(72)
    expect(s.settings.weeklyGoal).toBe(4)
  })

  it('anchors the athlete at what they had already earned', () => {
    // The floor only ever moves up, so a replay can never demote them.
    const s = normalizeState(legacy)
    expect(s.grandfatheredStepId).toBe('advtuck')
    const replayed = rebuildDerivedState(s)
    expect(STEP_BY_ID[replayed.stepId].order).toBeGreaterThanOrEqual(STEP_BY_ID.advtuck.order)
  })

  it('treats a check-in with no regions as unknown, never as everything hurting', () => {
    const s = normalizeState(legacy)
    expect(s.sessions[0].checkIn?.joints).toBe('niggle')
    expect(s.sessions[0].checkIn?.regions).toBeUndefined()
    // And the region-aware recovery session must not silently strip anything.
    expect(painSafeRecoveryWorkout(s.sessions[0].checkIn?.regions ?? []).blocks.length).toBeGreaterThan(0)
  })

  it('leaves V2-only fields absent rather than inventing defaults', () => {
    const s = normalizeState(legacy)
    expect(s.assessment).toBeUndefined()
    expect(s.profile.trainingAgeMonths).toBeUndefined()
    // An athlete with no assessment must not be read as "assessed, no gaps".
    const plan = buildPlan(s, NOW)
    expect(plan).toBeTruthy()
  })

  it('rejects hostile values in the new fields instead of trusting them', () => {
    const hostile = normalizeState({
      ...legacy,
      assessment: { at: 'nope', answers: 'not-an-object', placedStepId: 'moon', confidence: 'perfect' },
      sessions: [
        {
          ...legacy.sessions[0],
          // regions as a bare string would be iterated per character.
          checkIn: { joints: 'pain', energy: 'ok', at: NOW, regions: 'elbow', sleep: 'amazing' },
        },
      ],
      profile: { ...legacy.profile, trainingAgeMonths: -50 },
    })
    expect(hostile.assessment).toBeUndefined()
    expect(hostile.sessions[0].checkIn?.regions).toBeUndefined()
    expect(hostile.sessions[0].checkIn?.sleep).toBeUndefined()
    expect(hostile.profile.trainingAgeMonths).toBe(0)
  })

  it('survives a v1 save with almost nothing in it', () => {
    const ancient = normalizeState({ version: 1, onboarded: true, stepId: 'lean' })
    expect(ancient.version).toBe(CURRENT_STATE_VERSION)
    expect(ancient.stepId).toBe('lean')
    expect(ancient.sessions).toEqual([])
    expect(() => buildPlan(ancient, NOW)).not.toThrow()
  })

  it('does not grant a step nobody earned', () => {
    const beginner = normalizeState({ ...legacy, stepId: 'foundations', unlocked: ['foundations'], baseStepId: 'foundations' })
    expect(beginner.grandfatheredStepId).toBe('foundations')
    expect(beginner.unlocked).not.toContain('straddle')
  })
})

// ————————————————————————————— Forecast —————————————————————————————

describe('forecastUnlock reads the current rate, not the beginner month', () => {
  it('does not let a fast first month promise an early unlock after the climb has slowed', () => {
    // 2s → 12s in four weeks (the neural phase), then about 0.25s a week for
    // eight. Over the whole history the pairwise rates promised ~5 weeks to
    // the 20s bar; at the current rate it is closer to six months.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 98, value: 2 },
        { daysAgo: 91, value: 4.5 },
        { daysAgo: 84, value: 7 },
        { daysAgo: 77, value: 9.5 },
        { daysAgo: 70, value: 12 },
        { daysAgo: 56, value: 12.2 },
        { daysAgo: 49, value: 12.4 },
        { daysAgo: 42, value: 12.7 },
        { daysAgo: 35, value: 12.9 },
        { daysAgo: 28, value: 13.1 },
        { daysAgo: 21, value: 13.4 },
        { daysAgo: 14, value: 13.6 },
        { daysAgo: 7, value: 13.8 },
        { daysAgo: 1, value: 14 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('range')
    if (f.kind !== 'range') return
    expect(f.ratePerWeek).toBeLessThan(0.3)
    expect(f.lowWeeks).toBeGreaterThanOrEqual(12)
  })
})

describe('forecastUnlock', () => {
  it('refuses a forecast below the minimum number of measured points', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 40, value: 4 },
        { daysAgo: 20, value: 6 },
        { daysAgo: 5, value: 8 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('insufficient')
    if (f.kind === 'insufficient') {
      expect(f.need).toContain(`${MIN_FORECAST_POINTS}`)
    }
  })

  it('refuses when the evidence is dense but spans too few days', () => {
    // Five sessions inside a week measures cadence, not progress.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 6, value: 4 },
        { daysAgo: 5, value: 5 },
        { daysAgo: 3, value: 6 },
        { daysAgo: 2, value: 7 },
        { daysAgo: 1, value: 8 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('insufficient')
    if (f.kind === 'insufficient') expect(f.need).toContain(`${MIN_FORECAST_SPAN_DAYS}`)
  })

  it('returns a range, not a point estimate, on a steady climb', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 4 },
        { daysAgo: 42, value: 6 },
        { daysAgo: 28, value: 8 },
        { daysAgo: 21, value: 9 },
        { daysAgo: 14, value: 11 },
        { daysAgo: 7, value: 12 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('range')
    if (f.kind !== 'range') return
    expect(f.lowWeeks).toBeGreaterThanOrEqual(1)
    expect(f.highWeeks === null || f.highWeeks >= f.lowWeeks).toBe(true)
    expect(f.ratePerWeek).toBeGreaterThan(0)
    // The whole point: an interval, and one wide enough to be honest.
    expect(describeForecast(f)).toMatch(/weeks/)
    expect(CONFIDENCE_NOTE[f.confidence]).toBeTruthy()
  })

  it('says the bar is already cleared instead of forecasting zero', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 40, value: 12 },
        { daysAgo: 30, value: 15 },
        { daysAgo: 20, value: 18 },
        { daysAgo: 10, value: 21 },
      ]),
    )
    expect(forecastUnlock(state, 'tuck', NOW).kind).toBe('ready')
  })

  it('refuses to project a flat trend rather than inventing a date', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 8 },
        { daysAgo: 42, value: 8 },
        { daysAgo: 28, value: 8 },
        { daysAgo: 14, value: 8 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('not-trending')
    expect(describeForecast(f)).not.toMatch(/\d+\s*weeks/)
  })

  it('refuses to project a declining trend', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 14 },
        { daysAgo: 42, value: 12 },
        { daysAgo: 28, value: 11 },
        { daysAgo: 14, value: 9 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('not-trending')
    if (f.kind === 'not-trending') expect(f.ratePerWeek).toBeLessThan(0)
  })

  it('reports an open-ended upper edge instead of a number past the horizon', () => {
    // A crawl: the slow quartile puts the far edge beyond a year.
    const state = stateWith(
      'full',
      historyOf('full', [
        { daysAgo: 120, value: 1 },
        { daysAgo: 90, value: 1.1 },
        { daysAgo: 60, value: 1.15 },
        { daysAgo: 30, value: 1.3 },
        { daysAgo: 2, value: 1.35 },
      ]),
    )
    const f = forecastUnlock(state, 'full', NOW)
    if (f.kind === 'range') {
      expect(f.highWeeks).toBeNull()
      expect(describeForecast(f)).toContain('+ weeks')
    } else {
      expect(f.kind).toBe('not-trending')
    }
  })

  it('never quotes a range narrower than a week or inverted', () => {
    for (let seed = 0; seed < 40; seed++) {
      const points = Array.from({ length: 6 }, (_, i) => ({
        daysAgo: 60 - i * 10,
        // Deterministic pseudo-noise around a climb.
        value: 3 + i * 1.5 + (((seed * 7 + i * 13) % 9) - 4) * 0.3,
      }))
      const state = stateWith('tuck', historyOf('tuck', points))
      const f = forecastUnlock(state, 'tuck', NOW)
      if (f.kind !== 'range') continue
      expect(f.lowWeeks).toBeGreaterThanOrEqual(1)
      expect(Number.isFinite(f.lowWeeks)).toBe(true)
      if (f.highWeeks !== null) {
        expect(f.highWeeks).toBeGreaterThanOrEqual(f.lowWeeks)
        expect(Number.isInteger(f.highWeeks)).toBe(true)
      }
    }
  })

  it('ignores unverified sets, matching what the unlock actually requires', () => {
    const key = STEP_BY_ID.tuck.keyExerciseId
    const unverified = historyOf('tuck', [
      { daysAgo: 50, value: 5 },
      { daysAgo: 40, value: 7 },
      { daysAgo: 30, value: 9 },
      { daysAgo: 20, value: 11 },
    ]).map((s) => ({
      ...s,
      sets: [holdSet(key, s.sets[0].value, s.startedAt, { form: undefined })],
    }))
    expect(qualifyingSeries(stateWith('tuck', unverified), 'tuck')).toHaveLength(0)
    expect(forecastUnlock(stateWith('tuck', unverified), 'tuck', NOW).kind).toBe('insufficient')
  })
})

describe('forecast robustness against hostile histories', () => {
  const hostileShapes: { name: string; points: { daysAgo: number; value: number }[] }[] = [
    { name: 'all identical timestamps', points: Array.from({ length: 6 }, (_, i) => ({ daysAgo: 10, value: 5 + i })) },
    { name: 'values that never change', points: [40, 30, 20, 10, 2].map((d) => ({ daysAgo: d, value: 7 })) },
    {
      name: 'a single enormous outlier',
      points: [
        { daysAgo: 60, value: 4 },
        { daysAgo: 45, value: 4 },
        { daysAgo: 30, value: 3000 },
        { daysAgo: 15, value: 4 },
        { daysAgo: 2, value: 4 },
      ],
    },
    {
      name: 'sub-second holds',
      points: [60, 45, 30, 15, 2].map((d, i) => ({ daysAgo: d, value: 0.1 + i * 0.01 })),
    },
    {
      name: 'a session stamped in the future',
      points: [
        { daysAgo: 60, value: 4 },
        { daysAgo: 40, value: 6 },
        { daysAgo: 20, value: 8 },
        { daysAgo: -30, value: 10 },
      ],
    },
    {
      name: 'two points on the same day, repeatedly',
      points: [60, 60, 30, 30, 5, 5].map((d, i) => ({ daysAgo: d, value: 4 + i })),
    },
  ]

  it.each(hostileShapes)('never emits a nonsensical forecast: $name', ({ points }) => {
    const state = stateWith('tuck', historyOf('tuck', points))
    const f = forecastUnlock(state, 'tuck', NOW)
    // Whatever it decides, it must be a legal shape with finite numbers and
    // prose an athlete could read.
    expect(['ready', 'range', 'not-trending', 'insufficient']).toContain(f.kind)
    if (f.kind === 'range') {
      expect(Number.isFinite(f.lowWeeks)).toBe(true)
      expect(f.lowWeeks).toBeGreaterThanOrEqual(1)
      expect(f.lowWeeks).toBeLessThanOrEqual(MAX_FORECAST_WEEKS)
      if (f.highWeeks !== null) {
        expect(Number.isFinite(f.highWeeks)).toBe(true)
        expect(f.highWeeks).toBeGreaterThanOrEqual(f.lowWeeks)
      }
      expect(f.basis).not.toMatch(/NaN|Infinity|undefined/)
    }
    if (f.kind === 'insufficient') expect(f.need).not.toMatch(/NaN|Infinity|undefined/)
    if (f.kind === 'not-trending') expect(f.basis).not.toMatch(/NaN|Infinity|undefined/)
    expect(describeForecast(f)).not.toMatch(/NaN|Infinity|undefined/)
  })

  it('stays fast and sane on a very long history', () => {
    const many = Array.from({ length: 600 }, (_, i) => ({ daysAgo: 600 - i, value: 2 + i * 0.02 }))
    const state = stateWith('tuck', historyOf('tuck', many))
    const started = Date.now()
    const f = forecastUnlock(state, 'tuck', NOW)
    // Pairwise rates are O(n^2); 600 points is 180k pairs and must not stall.
    expect(Date.now() - started).toBeLessThan(3000)
    expect(['ready', 'range', 'not-trending']).toContain(f.kind)
  })
})

describe('goalOutlook', () => {
  it('counts the steps but refuses a duration without measured step history', () => {
    const state = stateWith('tuck', [], { profile: { ...initialState().profile, goalStepId: 'straddle' } })
    const o = goalOutlook(state, NOW)
    expect(o.stepsRemaining).toBe(STEP_BY_ID.straddle.order - STEP_BY_ID.tuck.order)
    expect(o.estimate).toBeNull()
    expect(o.note).toMatch(/steps? between you and/i)
  })

  it('estimates from completed steps of comparable difficulty', () => {
    const sessions: Session[] = [
      ...historyOf('tuck', [{ daysAgo: 300, value: 8 }]),
      ...historyOf('advtuck', [{ daysAgo: 200, value: 8 }]),
      ...historyOf('oneleg', [{ daysAgo: 90, value: 5 }]),
    ]
    const state = stateWith('oneleg', sessions, {
      profile: { ...initialState().profile, goalStepId: 'full' },
    })
    const o = goalOutlook(state, NOW)
    expect(o.estimate).not.toBeNull()
    expect(o.estimate!.lowWeeks).toBeGreaterThan(0)
    expect(o.estimate!.highWeeks).toBeGreaterThan(o.estimate!.lowWeeks)
    expect(o.estimate!.measuredFrom).toBe(2)
  })

  it('refuses to extrapolate the quick early steps onto the hard ones', () => {
    // The bug this pins: Foundations, Lean and Frog can each take a fortnight,
    // and multiplying that pace by the four steps to a straddle produced
    // "1-14 weeks", which is not a wide estimate but a wrong one.
    const sessions: Session[] = [
      ...historyOf('foundations', [{ daysAgo: 60, value: 32 }]),
      ...historyOf('lean', [{ daysAgo: 45, value: 32 }]),
      ...historyOf('frog', [{ daysAgo: 30, value: 32 }]),
      ...historyOf('tuck', [{ daysAgo: 14, value: 8 }]),
    ]
    const state = stateWith('tuck', sessions, {
      profile: { ...initialState().profile, goalStepId: 'straddle' },
    })
    const o = goalOutlook(state, NOW)
    expect(o.estimate).toBeNull()
    expect(o.stepsRemaining).toBe(3)
    expect(o.note).not.toMatch(/\d+\s*[–-]\s*\d+\s*weeks/)
  })

  it('handles an athlete already at their chosen goal', () => {
    const state = stateWith('straddle', [], {
      profile: { ...initialState().profile, goalStepId: 'straddle' },
    })
    const o = goalOutlook(state, NOW)
    expect(o.stepsRemaining).toBe(0)
    expect(o.estimate).toBeNull()
  })
})

// ————————————————————————————— Plateau —————————————————————————————

function diagnose(state: AppState) {
  return diagnosePlateau(state, readSignals(state, NOW), NOW)
}

describe('diagnosePlateau', () => {
  it('says nothing before there is a block of training to judge', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 10, value: 8 },
        { daysAgo: 6, value: 8 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    expect(diagnose(state)).toBeNull()
  })

  it('requires the evidence to span a real period, not a dense week', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 8, value: 8 },
        { daysAgo: 6, value: 8 },
        { daysAgo: 4, value: 8 },
        { daysAgo: 2, value: 8 },
      ]),
    )
    // Four points but only six days apart — under PLATEAU_MIN_DAYS.
    expect(PLATEAU_MIN_SESSIONS).toBe(4)
    expect(diagnose(state)).toBeNull()
  })

  it('stays silent while the athlete is progressing', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 4 },
        { daysAgo: 42, value: 6 },
        { daysAgo: 28, value: 8 },
        { daysAgo: 14, value: 10 },
        { daysAgo: 3, value: 12 },
      ]),
    )
    expect(diagnose(state)).toBeNull()
  })

  it('calls a flat block a stall and gives it a cause and a prescription', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 8 },
        { daysAgo: 42, value: 8 },
        { daysAgo: 28, value: 8 },
        { daysAgo: 14, value: 8 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    const v = diagnose(state)
    expect(v).not.toBeNull()
    expect(v!.status).toBe('stalled')
    expect(v!.evidence.length).toBeGreaterThan(20)
    expect(v!.intervention.length).toBeGreaterThan(20)
    expect(PLATEAU_LABEL[v!.cause]).toBeTruthy()
  })

  it('blames the measurement, not the athlete, when the numbers are too noisy', () => {
    // Swing wider than the trend itself: median 8s, MAD 3s (±37%), net slope
    // slightly negative. Neither "you stalled" nor "you improved" is knowable.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 8 },
        { daysAgo: 45, value: 14 },
        { daysAgo: 35, value: 5 },
        { daysAgo: 24, value: 13 },
        { daysAgo: 12, value: 5 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    const v = diagnose(state)
    expect(v?.cause).toBe('measurement-noise')
    expect(v?.suggestMaxTest).toBe(true)
    // Critically: it must not tell a noisy athlete to train harder.
    expect(v?.intervention).not.toMatch(/more (sets|volume|sessions)/i)
  })

  it('prescribes rest, not effort, when the athlete is buried in load', () => {
    const sessions = historyOf(
      'tuck',
      [
        { daysAgo: 40, value: 8 },
        { daysAgo: 30, value: 8 },
        { daysAgo: 20, value: 8 },
        { daysAgo: 10, value: 8 },
        { daysAgo: 2, value: 8 },
      ],
      { rpe: 9.5 },
    )
    // Pile on enough recent work that the acute:chronic read is elevated.
    const heavy: Session[] = Array.from({ length: 8 }, (_, i) => {
      const at = NOW - (i + 1) * DAY
      return {
        id: `heavy-${i}`,
        startedAt: at,
        endedAt: at + 60_000,
        workoutName: 'Session',
        workoutKind: 'auto' as const,
        stepId: 'tuck' as StepId,
        rpe: 9.5,
        sets: Array.from({ length: 6 }, () => holdSet('tuck-planche', 10, at, { form: undefined })),
      }
    })
    const state = stateWith('tuck', [...sessions, ...heavy], {})
    const v = diagnose(state)
    expect(v).not.toBeNull()
    expect(['under-recovered', 'measurement-noise']).toContain(v!.cause)
    if (v!.cause === 'under-recovered') {
      expect(v!.suggestDeload).toBe(true)
      expect(v!.intervention).toMatch(/easy week|recovery/i)
    }
  })

  it('tells an athlete training twice a month that frequency is the problem', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 84, value: 8 },
        { daysAgo: 60, value: 8 },
        { daysAgo: 40, value: 8 },
        { daysAgo: 18, value: 8 },
      ]),
    )
    const v = diagnose(state)
    expect(v?.cause).toBe('under-stimulated')
    // Must not be told to deload when they have barely trained.
    expect(v?.suggestDeload).toBeUndefined()
  })

  it('never returns a verdict without both evidence and an intervention', () => {
    const shapes = [
      [8, 8, 8, 8, 8],
      [12, 11, 10, 9, 8],
      [6, 9, 6, 9, 6],
      [3, 3.1, 3, 3.2, 3.1],
    ]
    for (const values of shapes) {
      const state = stateWith(
        'tuck',
        historyOf(
          'tuck',
          values.map((value, i) => ({ daysAgo: 60 - i * 14, value })),
        ),
      )
      const v = diagnose(state)
      if (!v) continue
      expect(v.evidence.trim().length).toBeGreaterThan(0)
      expect(v.intervention.trim().length).toBeGreaterThan(0)
      expect(v.weeksFlat).toBeGreaterThanOrEqual(1)
      expect(Number.isFinite(v.weeksFlat)).toBe(true)
      // No sentinel or placeholder ever reaches the athlete.
      expect(v.evidence).not.toMatch(/\b99\b|NaN|undefined|null/)
      expect(v.intervention).not.toMatch(/\b99\b|NaN|undefined|null/)
    }
  })

  it('uses a flat-rate threshold that does not fire on real progress', () => {
    expect(FLAT_RATE).toBeGreaterThan(0)
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 8 },
        { daysAgo: 42, value: 8.5 },
        { daysAgo: 28, value: 9 },
        { daysAgo: 14, value: 9.6 },
        { daysAgo: 3, value: 10.2 },
      ]),
    )
    // ~0.25s/week — slow, but real. Not a plateau.
    expect(diagnose(state)).toBeNull()
  })

  it('requires the documented minimum span', () => {
    expect(PLATEAU_MIN_DAYS).toBeGreaterThanOrEqual(21)
  })
})

describe('a fast, steady climb is progress, not noise', () => {
  // 6 → 17.5s in five sessions: the beginner's early climb. Its spread around
  // the median is ±25%, which the old variability measure read as noise —
  // freezing targets and withholding the unlock attempt it had earned.
  const climb = () =>
    stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 14, value: 6 },
        { daysAgo: 11, value: 9 },
        { daysAgo: 8, value: 12 },
        { daysAgo: 5, value: 15 },
        { daysAgo: 2, value: 17.5 },
      ]),
    )

  it('is not flagged as noisy', () => {
    const sig = readSignals(climb(), NOW)
    expect(sig.noisy).toBe(false)
    expect(sig.variability!).toBeLessThan(0.05)
    expect(sig.trendPerWeek!).toBeGreaterThan(5)
  })

  it('earns the unlock attempt it is within reach of', () => {
    const plan = buildPlan(climb(), NOW)
    expect(plan.dayType).toBe('push')
    expect(plan.queueUnlockAttempt).toBe(true)
  })

  it('still calls a flat history with the same swing noisy', () => {
    // Same values, no order: the swing is the whole story here.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 14, value: 15 },
        { daysAgo: 11, value: 6 },
        { daysAgo: 8, value: 17.5 },
        { daysAgo: 5, value: 9 },
        { daysAgo: 2, value: 12 },
      ]),
    )
    const sig = readSignals(state, NOW)
    expect(sig.noisy).toBe(true)
    expect(buildPlan(state, NOW).queueUnlockAttempt).toBe(false)
  })
})

describe('training frequency is measured over the weeks actually trained', () => {
  it('does not tell a new athlete on schedule that they train less than planned', () => {
    // Two weeks in, three sessions a week, goal of three. Divided by a flat
    // four weeks this read as 1.5 a week.
    const sessions = historyOf(
      'tuck',
      [13, 11, 9, 6, 4, 2].map((daysAgo, i) => ({ daysAgo, value: 8 + i * 0.5 })),
    )
    const state = stateWith('tuck', sessions, { settings: { ...initialState().settings, weeklyGoal: 3 } })
    expect(readSignals(state, NOW).sessionsPerWeek).toBeGreaterThanOrEqual(2.9)
    expect(diagnoseProgress(state, NOW).causes.map((c) => c.id)).not.toContain('frequency')
  })

  it('does not blame a plateau on frequency when the history has only just reached three weeks', () => {
    // Five flat sessions across 22 days is about 1.6 a week, not 1.25.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [22, 16, 11, 6, 1].map((daysAgo) => ({ daysAgo, value: 8 }))),
    )
    const sig = readSignals(state, NOW)
    expect(sig.sessionsPerWeek).toBeGreaterThan(1.5)
    const verdict = diagnosePlateau(state, sig, NOW)
    expect(verdict).not.toBeNull()
    expect(verdict!.cause).not.toBe('under-stimulated')
  })

  it('still counts a sparse long history as sparse', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [84, 60, 40, 18, 4].map((daysAgo) => ({ daysAgo, value: 8 }))),
    )
    expect(readSignals(state, NOW).sessionsPerWeek).toBeCloseTo(0.5, 5)
  })
})

describe('the Progress screen reads the same verdict the coach acts on', () => {
  it('says it is too early on thin verified history, and claims no rate', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 6, value: 8 },
        { daysAgo: 3, value: 9 },
        { daysAgo: 1, value: 10 },
      ]),
    )
    const d = diagnoseProgress(state, NOW)
    expect(d.status).toBe('insufficient')
    expect(d.gainPerWeek).toBeNull()
    expect(d.plateau).toBeNull()
  })

  it('reports a rate when steady history supports one', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 4 },
        { daysAgo: 42, value: 6 },
        { daysAgo: 28, value: 8 },
        { daysAgo: 14, value: 10 },
        { daysAgo: 3, value: 12 },
      ]),
    )
    const d = diagnoseProgress(state, NOW)
    expect(d.status).toBe('progressing')
    expect(d.gainPerWeek).toBeGreaterThan(FLAT_RATE)
  })

  it('withholds the rate when the swing is wider than the trend', () => {
    // Rising on a least-squares line (~1s/week) but swinging about ±36%: the
    // old card called this "progressing at 1.1s per week".
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 36, value: 6 },
        { daysAgo: 29, value: 14 },
        { daysAgo: 22, value: 7 },
        { daysAgo: 15, value: 15 },
        { daysAgo: 8, value: 8 },
        { daysAgo: 1, value: 16 },
      ]),
    )
    const sig = readSignals(state, NOW)
    expect(sig.noisy).toBe(true)
    expect(sig.trendPerWeek!).toBeGreaterThan(FLAT_RATE)
    const d = diagnoseProgress(state, NOW)
    expect(d.status).toBe('noisy')
    expect(d.gainPerWeek).toBeNull()
  })

  it('calls a stall exactly as the plan does', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 56, value: 8 },
        { daysAgo: 42, value: 8 },
        { daysAgo: 28, value: 8 },
        { daysAgo: 14, value: 8 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    const plan = buildPlan(state, NOW)
    const d = diagnoseProgress(state, NOW, plan.plateau)
    expect(plan.plateau).not.toBeNull()
    expect(d.status).toBe('stalled')
    expect(d.plateau).toBe(plan.plateau)
    expect(d.gainPerWeek).toBeNull()
    // Computed independently, it still agrees with the plan.
    expect(diagnoseProgress(state, NOW).plateau).toEqual(plan.plateau)
  })

  it('never says "too early" while Home quotes a range from the same log, or the reverse', () => {
    // Home's forecast and this card used different evidence gates and
    // different rates; a beginner three weeks in read "11+ weeks" on one
    // screen and "too early to call" on the other.
    let ranges = 0
    let refusals = 0
    for (const weeks of [1, 2, 3, 4, 6, 10]) {
      for (const seed of [1, 2, 3, 4, 5]) {
        const state = synthesizeAthleteState({ weeks, seed, startSec: 3 + seed, filmedRate: 0.7, now: NOW })
        const f = forecastUnlock(state, state.stepId, NOW)
        const d = diagnoseProgress(state, NOW)
        if (f.kind === 'range') {
          ranges++
          expect(d.status, `weeks=${weeks} seed=${seed}`).not.toBe('insufficient')
          if (d.status === 'progressing') expect(d.gainPerWeek).toBe(f.ratePerWeek)
        }
        if (f.kind === 'insufficient') {
          refusals++
          expect(['insufficient', 'stalled', 'regressing'], `weeks=${weeks} seed=${seed}`).toContain(d.status)
        }
      }
    }
    // Both sides of the agreement were actually exercised.
    expect(ranges).toBeGreaterThan(3)
    expect(refusals).toBeGreaterThan(3)
  })

  it('tells an athlete who films every set why none pass, rather than to film one', () => {
    // Every main set filmed and rated Clean, every one flagged for the elbows:
    // nothing qualifies, and "film a set to start the record" was the advice.
    const flagged = (at: number) =>
      holdSet('tuck-planche', 7, at, {
        target: 5,
        form: {
          rating: 'clean',
          confirmed: true,
          auto: { issues: ['arms'], heldIssues: ['arms'], confidence: 0.9, cleanRatio: 1, cleanSeconds: 7 },
        },
      })
    const sessions = historyOf('tuck', [24, 20, 16, 12, 8, 4].map((daysAgo) => ({ daysAgo, value: 7 }))).map((s) => ({
      ...s,
      sets: [flagged(s.startedAt), flagged(s.startedAt + 60_000)],
    }))
    const d = diagnoseProgress(stateWith('tuck', sessions), NOW)
    expect(d.status).toBe('insufficient')
    expect(d.summary).toMatch(/You film your sets/)
    expect(d.summary).toMatch(/elbows not fully locked \(12 of 12 filmed sets\)/)
    expect(d.summary).not.toMatch(/Film a set from the side/)
  })

  it('keeps the bodyweight card away from athletes still growing', () => {
    const rising = [28, 21, 14, 7, 1].map((daysAgo, i) => ({ at: NOW - daysAgo * DAY, weightKg: 60 + i }))
    const history = historyOf('tuck', [24, 20, 16, 12, 8, 4].map((daysAgo, i) => ({ daysAgo, value: 8 + i * 0.6 })))
    const withAge = (birthYear: number) =>
      stateWith('tuck', history, { measurements: rising, profile: { ...initialState().profile, birthYear } })
    const year = new Date(NOW).getFullYear()
    expect(diagnoseProgress(withAge(year - 14), NOW).causes.map((c) => c.id)).not.toContain('weight')
    expect(diagnoseProgress(withAge(year - 30), NOW).causes.map((c) => c.id)).toContain('weight')
  })

  it('does not list the plateau cause a second time as a habit', () => {
    // Weekly RPE 9.5 sessions on a flat hold, the last one yesterday: the
    // plateau names recovery, so "training hard on short rest" is its job.
    const sessions: Session[] = [49, 42, 35, 28, 21, 14, 7, 1].map((daysAgo) => {
      const at = NOW - daysAgo * DAY
      return {
        id: `hard-${daysAgo}`,
        startedAt: at,
        endedAt: at + 30 * 60_000,
        workoutName: 'Session',
        workoutKind: 'auto' as const,
        stepId: 'tuck' as StepId,
        rpe: 9.5,
        sets: Array.from({ length: 6 }, (_, i) => holdSet('tuck-planche', 8, at + i * 60_000)),
      }
    })
    const state = stateWith('tuck', sessions)
    const d = diagnoseProgress(state, NOW)
    expect(d.plateau?.cause).toBe('under-recovered')
    expect(d.causes.map((c) => c.id)).not.toContain('recovery')
    expect(d.causes.map((c) => c.id)).not.toContain('overload')
  })
})

describe('recentBreakthrough', () => {
  it('recognises a real jump so the app is not only ever bad news', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 80, value: 6 },
        { daysAgo: 70, value: 6 },
        { daysAgo: 60, value: 6.5 },
        { daysAgo: 20, value: 9 },
        { daysAgo: 10, value: 10 },
        { daysAgo: 3, value: 11 },
      ]),
    )
    const b = recentBreakthrough(state, 'tuck', NOW)
    expect(b).not.toBeNull()
    expect(b!.gainSec).toBeGreaterThan(0)
  })

  it('does not celebrate noise', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 80, value: 8 },
        { daysAgo: 60, value: 8.2 },
        { daysAgo: 20, value: 8.1 },
        { daysAgo: 10, value: 8.3 },
        { daysAgo: 3, value: 8.2 },
      ]),
    )
    expect(recentBreakthrough(state, 'tuck', NOW)).toBeNull()
  })
})

// ————————————————————————— Tissue and pain rails —————————————————————————

describe('capability jump and load ramp', () => {
  it('holds volume after a big verified jump rather than rewarding it', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 60, value: 6 },
        { daysAgo: 45, value: 6.5 },
        { daysAgo: 30, value: 6 },
        { daysAgo: 20, value: 6.5 },
        { daysAgo: 5, value: 11 },
      ]),
    )
    const jump = readCapabilityJump(state, 'tuck', NOW)
    expect(jump).not.toBeNull()
    expect(jump!.gainPct).toBeGreaterThanOrEqual(CAPABILITY_JUMP_PCT)

    const plan = buildPlan(state, NOW)
    expect(plan.capabilityJump).not.toBeNull()
    expect(plan.volumeFactor).toBeLessThanOrEqual(0.85)
    // The claim it makes must be the defensible one about neural gains, not
    // the popular "tendons lag muscle by two months" overstatement.
    const text = plan.decisions.map((d) => d.text).join(' ')
    expect(text).toMatch(/nervous system|tissue/i)
  })

  it('does not fire on ordinary week-to-week progress', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 60, value: 8 },
        { daysAgo: 45, value: 8.5 },
        { daysAgo: 30, value: 9 },
        { daysAgo: 15, value: 9.5 },
        { daysAgo: 4, value: 10 },
      ]),
    )
    expect(readCapabilityJump(state, 'tuck', NOW)).toBeNull()
  })

  it('weights hold volume by how hard the position is', () => {
    // 30s of planche lean is not 30s of advanced tuck, and summing them
    // unweighted makes an athlete look like they trained less as they improve.
    const lean = weightedHoldSeconds({
      ...historyOf('lean', [{ daysAgo: 1, value: 30 }])[0],
    })
    const advTuck = weightedHoldSeconds({
      ...historyOf('advtuck', [{ daysAgo: 1, value: 10 }])[0],
    })
    expect(lean).toBeCloseTo(30 * LEVER_FRACTION['planche-lean'], 5)
    expect(advTuck).toBeCloseTo(10 * LEVER_FRACTION['adv-tuck-planche'], 5)
    // A third of the stopwatch time, but comparable real load.
    expect(advTuck / lean).toBeGreaterThan(0.5)
  })

  it('orders the lever table the same way the road does', () => {
    const ladder = ['ppp-hold', 'planche-lean', 'tuck-planche', 'adv-tuck-planche', 'straddle-planche', 'full-planche']
    for (let i = 1; i < ladder.length; i++) {
      expect(LEVER_FRACTION[ladder[i]]).toBeGreaterThan(LEVER_FRACTION[ladder[i - 1]])
    }
    expect(LEVER_FRACTION['full-planche']).toBe(1)
  })
})

/**
 * Every case below was a mutation that survived an independent review — the
 * suite passed against deliberately broken code. They are grouped together
 * because they share a cause: the assertions around these rails checked the
 * *wording* rather than the decision, so removing the decision changed nothing
 * a test could see.
 */
describe('rails that a mutation test proved were unpinned', () => {
  const at = (d: number) => NOW - d * DAY

  /** Check-ins old enough that `checkInFresh` is false — only the persistent rail can fire. */
  function staleComplaint(region: BodyRegion, joints: 'niggle' | 'pain' = 'niggle'): AppState {
    const sessions: Session[] = [26, 20, 14, 9].map((daysAgo, i) => ({
      id: `sc-${i}`,
      startedAt: at(daysAgo),
      endedAt: at(daysAgo) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      sets: [holdSet('tuck-planche', 8, at(daysAgo))],
      checkIn: { joints, energy: 'ok' as const, at: at(daysAgo), regions: [region] },
    }))
    return stateWith('tuck', sessions)
  }

  it('stops loaded work for a recurring elbow even when no check-in is recent', () => {
    // The previous test for this passed through the *fresh niggle* elbow rail
    // because its newest check-in was three days old. With a nine-day-old
    // check-in only the persistent rail can act — and it must.
    const plan = buildPlan(staleComplaint('elbow'), NOW)
    expect(plan.signals.daysSinceCheckIn).toBeGreaterThan(7)
    expect(plan.loadPermission).toBe('none')
    expect(plan.dayType).toBe('recovery')
    expect(plan.suggestMaxTest).toBe(false)
  })

  it('backs the dose off for a recurring non-elbow complaint', () => {
    const plan = buildPlan(staleComplaint('shoulder'), NOW)
    expect(plan.volumeFactor).toBeLessThanOrEqual(0.7)
    expect(plan.loadPermission).toBe('reduced')
    expect(plan.queueUnlockAttempt).toBe(false)
  })

  it('withholds a max test that every other condition would have granted', () => {
    // The earlier version of this test passed for the wrong reason: with only
    // four sessions, suggestMaxTest was already false because the coach needs
    // eight before offering a first one. Removing the rail changed nothing.
    // This fixture satisfies every precondition — enough sessions, rested, not
    // noisy — so the complaint rail is the only thing that can say no.
    // Ten days since the last session: rested, but inside the long-gap window.
    // (Sixteen days used to read as "rested"; it is now a gap the coach asks
    // about, and a gap withholds a max test on its own — which would make the
    // control below pass for the wrong reason.)
    const base: Session[] = Array.from({ length: 10 }, (_, i) => ({
      id: `mt-${i}`,
      startedAt: at(64 - i * 6),
      endedAt: at(64 - i * 6) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      sets: [holdSet('tuck-planche', 8 + (i % 2) * 0.3, at(64 - i * 6))],
      ...(i >= 6
        ? { checkIn: { joints: 'niggle' as const, energy: 'ok' as const, at: at(64 - i * 6), regions: ['shoulder' as BodyRegion] } }
        : {}),
    }))
    const withComplaint = stateWith('tuck', base)
    const sig = readSignals(withComplaint, NOW)
    // Preconditions the rail has to overrule.
    expect(sig.restDays).toBeGreaterThanOrEqual(2)
    expect(sig.totalSessions).toBeGreaterThanOrEqual(8)
    expect(sig.persistentComplaint?.region).toBe('shoulder')
    expect(buildPlan(withComplaint, NOW).suggestMaxTest).toBe(false)

    // Same history without the complaint: the max test is genuinely on offer,
    // which is what makes the assertion above mean something.
    const clean = stateWith('tuck', base.map((s) => { const c = { ...s }; delete c.checkIn; return c }))
    expect(buildPlan(clean, NOW).suggestMaxTest).toBe(true)
  })

  it('will not send a plateaued athlete to a max test with no rest behind it', () => {
    // A max test on a day with no rest measures fatigue. The plateau used to
    // force the suggestion past the freshness check that guards it.
    // Trained often enough that the stall is not simply "not enough exposure"
    // (which asks for frequency, not a test), flat, and with nothing else
    // wrong — the cause the plateau cannot name, which is exactly when it
    // wants a re-test.
    const flat = (lastDaysAgo: number) =>
      stateWith(
        'tuck',
        historyOf(
          'tuck',
          [...Array.from({ length: 14 }, (_, i) => 60 - i * 4), lastDaysAgo].map((d) => ({
            daysAgo: d,
            value: 8,
          })),
        ),
      )
    const rested = flat(4)
    // A plateau with no visible cause no longer queues a test on its own
    // (2026-10 audit: an unknown is not fixed by a maximal attempt)...
    expect(buildPlan(rested, NOW).plateau?.cause).toBe('unclear')
    expect(buildPlan(rested, NOW).plateau?.suggestMaxTest).toBeFalsy()
    // ...but a rested athlete who is due one is still offered it.
    expect(readSignals(rested, NOW).restDays).toBeGreaterThanOrEqual(2)
    expect(buildPlan(rested, NOW).suggestMaxTest).toBe(true)

    // Same history, trained today: the freshness gate has to override it.
    const tired = flat(0)
    expect(readSignals(tired, NOW).restDays).toBeLessThan(2)
    expect(buildPlan(tired, NOW).suggestMaxTest).toBe(false)
  })

  it('never offers a max test or a target rise to tissue that is complaining', () => {
    // The combination an independent review actually produced: "the current
    // dose is more than it is tolerating" alongside "nudging the target up 5%"
    // and "a max test today would calibrate every target".
    for (const region of ['shoulder', 'wrist', 'lower-back'] as BodyRegion[]) {
      const plan = buildPlan(staleComplaint(region), NOW)
      expect(plan.suggestMaxTest).toBe(false)
      expect(plan.targetFactor).toBeLessThanOrEqual(1)
      expect(plan.dayType).not.toBe('push')
      const text = plan.decisions.map((d) => d.text).join(' ')
      expect(text).not.toMatch(/one max clean hold|hit nearly every set/i)
    }
  })

  it('keeps the clinician referral in the pain-day message itself', () => {
    // The old assertion matched the *persistent complaint* text, so deleting
    // the referral from the pain-day line changed nothing a test could see.
    const plan = buildPlan(stateWith('tuck', []), NOW, {
      joints: 'pain',
      energy: 'ok',
      at: NOW,
    })
    const painLine = plan.decisions.find((d) => /Joint pain reported/i.test(d.text))
    expect(painLine).toBeDefined()
    expect(painLine!.text).toMatch(/clinician/i)
  })

  it('never suggests a max test on a fresh pain day', () => {
    const plan = buildPlan(stateWith('tuck', []), NOW, { joints: 'pain', energy: 'ok', at: NOW })
    expect(plan.suggestMaxTest).toBe(false)
    expect(plan.queueUnlockAttempt).toBe(false)
  })

  it('does not warn about a fast ramp when the athlete barely trains', () => {
    // The fixture has to actually reach readLoadRamp, or the test passes for
    // the wrong reason: five completed weeks with a small session each (a real
    // baseline), then one much bigger week — but under two sessions a week
    // overall, so the plateau is simultaneously saying "too little exposure".
    // Removing the frequency guard reproduces that contradiction.
    // One session in each of four earlier complete weeks (baseline ~39
    // weighted seconds each, over readLoadRamp's 30 floor), then a much
    // bigger one in the most recent complete week.
    const sessions: Session[] = [
      { d: 36, sets: 6 },
      { d: 29, sets: 6 },
      { d: 22, sets: 6 },
      { d: 15, sets: 6 },
      { d: 5, sets: 20 },
    ].map((s, i) => ({
      id: `lr-${i}`,
      startedAt: at(s.d),
      endedAt: at(s.d) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      sets: Array.from({ length: s.sets }, () => holdSet('tuck-planche', 12, at(s.d))),
    }))
    const state = stateWith('tuck', sessions)
    const ramp = readLoadRamp(state, NOW)
    // Precondition: without the guard this athlete *would* be warned.
    expect(ramp?.rampingFast).toBe(true)
    const plan = buildPlan(state, NOW)
    expect(plan.signals.sessionsPerWeek).toBeLessThan(2)
    expect(plan.decisions.map((d) => d.text).join(' ')).not.toMatch(/trimmed to bring it back/i)
  })

  it('needs two credible completed steps before quoting a goal duration', () => {
    // One comparable duration used to be enough once the early-step filter
    // was in place, so relaxing the guard to `< 1` went unnoticed.
    const sessions: Session[] = [
      ...historyOf('tuck', [{ daysAgo: 200, value: 8 }]),
      ...historyOf('advtuck', [{ daysAgo: 120, value: 8 }]),
    ]
    const state = stateWith('advtuck', sessions, {
      profile: { ...initialState().profile, goalStepId: 'straddle' },
    })
    expect(goalOutlook(state, NOW).estimate).toBeNull()
  })

  it('refuses a goal duration built from steps cleared in days', () => {
    // An athlete placed high logs one session per step on the way up. Those
    // are not durations, and they produced "1-2 weeks" to a full planche.
    const sessions: Session[] = [
      ...historyOf('tuck', [{ daysAgo: 30, value: 8 }]),
      ...historyOf('advtuck', [{ daysAgo: 28, value: 8 }]),
      ...historyOf('oneleg', [{ daysAgo: 26, value: 5 }]),
      ...historyOf('straddle', [{ daysAgo: 24, value: 4 }]),
    ]
    const state = stateWith('straddle', sessions, {
      profile: { ...initialState().profile, goalStepId: 'full' },
    })
    const o = goalOutlook(state, NOW)
    expect(o.estimate).toBeNull()
    expect(o.note).not.toMatch(/\d+\s*[–-]\s*\d+\s*weeks/)
    expect(o.note).not.toMatch(/typically 0 weeks/)
  })

  it('tells a slowly-climbing athlete they are climbing, not flat', () => {
    // The module computed "climbing, but years at this rate" while the screen
    // said "the trend is flat" — the app contradicting its own measurement.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 199, value: 5.0 },
        { daysAgo: 150, value: 5.1 },
        { daysAgo: 100, value: 5.15 },
        { daysAgo: 50, value: 5.25 },
        { daysAgo: 2, value: 5.3 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('not-trending')
    if (f.kind !== 'not-trending') return
    expect(f.ratePerWeek).toBeGreaterThan(0)
    expect(describeForecast(f)).not.toMatch(/flat/i)
    expect(describeForecast(f)).toMatch(/climbing/i)
    // And the same series read as falling must not claim "climbing".
    const falling = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 60, value: 14 },
        { daysAgo: 42, value: 12 },
        { daysAgo: 28, value: 11 },
        { daysAgo: 14, value: 9 },
        { daysAgo: 3, value: 8 },
      ]),
    )
    expect(describeForecast(forecastUnlock(falling, 'tuck', NOW))).toMatch(/downward/i)
  })

  it('never puts a full planche within single-digit weeks', () => {
    // Genuine two-week steps at Tuck and above still projected "2-3 weeks to a
    // full planche". Narrower than the original bug, same claim.
    const sessions: Session[] = [
      ...historyOf('tuck', [{ daysAgo: 75, value: 8 }]),
      ...historyOf('advtuck', [{ daysAgo: 60, value: 8 }]),
      ...historyOf('oneleg', [{ daysAgo: 45, value: 5 }]),
      ...historyOf('straddle', [{ daysAgo: 30, value: 4 }]),
    ]
    const state = stateWith('straddle', sessions, {
      profile: { ...initialState().profile, goalStepId: 'full' },
    })
    const o = goalOutlook(state, NOW)
    if (o.estimate) {
      expect(o.estimate.lowWeeks).toBeGreaterThanOrEqual(10)
      expect(o.estimate.highWeeks).toBeGreaterThan(o.estimate.lowWeeks)
    }
  })

  it('refuses a number rather than forecasting twenty-one years', () => {
    // A barely-positive rate put the *near* edge 1095 weeks out, printed
    // beside a basis line that rounded the same rate to "+0.0s a week".
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 199, value: 5.0 },
        { daysAgo: 150, value: 5.1 },
        { daysAgo: 100, value: 5.15 },
        { daysAgo: 50, value: 5.25 },
        { daysAgo: 2, value: 5.3 },
      ]),
    )
    const f = forecastUnlock(state, 'tuck', NOW)
    expect(f.kind).toBe('not-trending')
    expect(describeForecast(f)).not.toMatch(/\d{3,}/)
    if (f.kind === 'not-trending') expect(f.basis).toMatch(/years at this rate/i)
  })

  it('never quotes a near edge beyond the stated horizon', () => {
    for (let i = 0; i < 60; i++) {
      const drift = 0.02 + i * 0.03
      const state = stateWith(
        'tuck',
        historyOf(
          'tuck',
          [180, 140, 100, 60, 3].map((daysAgo, k) => ({ daysAgo, value: 4 + k * drift })),
        ),
      )
      const f = forecastUnlock(state, 'tuck', NOW)
      if (f.kind !== 'range') continue
      expect(f.lowWeeks).toBeLessThanOrEqual(MAX_FORECAST_WEEKS)
    }
  })

  it('rejects an imported set naming an exercise that does not exist', () => {
    const s = normalizeState({
      version: 6,
      onboarded: true,
      sessions: [
        {
          id: 'x',
          startedAt: NOW,
          endedAt: NOW,
          workoutName: 'S',
          workoutKind: 'auto',
          stepId: 'tuck',
          sets: [
            { exerciseId: 'not-a-real-exercise', kind: 'hold', value: 999, target: 1, section: 'main', at: NOW },
            { exerciseId: 'tuck-planche', kind: 'hold', value: 8, target: 8, section: 'main', at: NOW },
          ],
        },
      ],
    })
    expect(s.sessions[0].sets).toHaveLength(1)
    expect(s.sessions[0].sets[0].exerciseId).toBe('tuck-planche')
  })

  it('keeps the deload copy free of the claim the evidence does not support', () => {
    // "Adaptation lands during recovery" survived in the plateau module after
    // being removed from the coach — the changelog told athletes otherwise.
    const sessions: Session[] = Array.from({ length: 10 }, (_, i) => ({
      id: `ur-${i}`,
      startedAt: at(60 - i * 6),
      endedAt: at(60 - i * 6) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      rpe: 9.5,
      sets: Array.from({ length: 6 }, () => holdSet('tuck-planche', 8, at(60 - i * 6))),
    }))
    const state = stateWith('tuck', sessions)
    const verdict = diagnosePlateau(state, readSignals(state, NOW), NOW)
    const allCopy = [
      verdict?.intervention ?? '',
      ...buildPlan(state, NOW).decisions.map((d) => d.text),
      buildPlan(state, NOW).limiter?.prescription ?? '',
    ].join(' ')
    expect(allCopy).not.toMatch(/lands during recovery|strength lands/i)
    expect(allCopy).not.toMatch(/slowest tissue/i)
  })
})

describe('hard limits actually permit the reductions the rails ask for', () => {
  // Regression guard: LIMITS.volume was briefly clamped to [1, 1], which
  // silently made every volume reduction a no-op — deload days, pain days and
  // the tissue rails all still returned a full-volume session while the copy
  // said they had backed off. Nothing else in the suite noticed, because every
  // other assertion was about the *text*, not the number.
  it('lets a deload day actually cut volume', () => {
    const at = (d: number) => NOW - d * DAY
    const sessions: Session[] = Array.from({ length: 14 }, (_, i) => ({
      id: `d-${i}`,
      startedAt: at(60 - i * 4),
      endedAt: at(60 - i * 4) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      rpe: 8,
      sets: [holdSet('tuck-planche', 9, at(60 - i * 4))],
    }))
    const plan = buildPlan(stateWith('tuck', sessions), NOW)
    // Whatever day it lands on, a plan that says it is reducing volume must
    // return a factor that can actually be below 1.
    expect(plan.volumeFactor).toBeLessThanOrEqual(1)
    const painPlan = buildPlan(stateWith('tuck', sessions), NOW, {
      joints: 'pain',
      energy: 'tired',
      at: NOW,
      regions: ['wrist'],
    })
    expect(painPlan.volumeFactor).toBeLessThan(1)
    expect(painPlan.loadPermission).toBe('none')
  })
})

describe('pressing evidence is what was measured, not what was prescribed', () => {
  // Flat key holds, with a PPPU block every session. The rep screen starts at
  // the target, so an athlete who does what they are asked logs it exactly.
  const withPressing = (reps: (i: number) => { value: number; target: number }) =>
    stateWith(
      'tuck',
      historyOf('tuck', [36, 31, 27, 22, 17, 13, 8, 3].map((daysAgo) => ({ daysAgo, value: 8 }))).map((s, i) => ({
        ...s,
        sets: [
          ...s.sets,
          ...Array.from({ length: 3 }, () => ({
            exerciseId: 'pppu',
            kind: 'reps' as const,
            ...reps(i),
            section: 'strength' as const,
            at: s.startedAt,
          })),
        ],
      })),
    )

  it('reads a run of exact target hits as unknown, not as a flat pressing trend', () => {
    const state = withPressing(() => ({ value: 6, target: 6 }))
    const sig = readSignals(state, NOW)
    expect(sig.accessoryTrend).toBeNull()
    expect(sig.pressingLags).toBe(false)
    const plan = buildPlan(state, NOW)
    expect(plan.plateau?.cause).not.toBe('strength-ceiling')
    expect(plan.accessoryEmphasis).not.toBe('pressing')
  })

  it('still reads pressing that genuinely stalled past its target', () => {
    // Sets taken beyond the target are measurements, and these are flat.
    const state = withPressing(() => ({ value: 9, target: 6 }))
    const sig = readSignals(state, NOW)
    expect(sig.accessoryTrend).toBe('flat')
    expect(sig.pressingLags).toBe(true)
  })

  it('does not call a hold flat that has not been held yet', () => {
    // Pressing climbing past its target, then the step unlocks: the new key
    // hold has no history at all. "Pressing is improving while the key hold
    // is flat" was shown the day after an unlock, and moved the session's
    // extra work onto balance drills on no evidence about the hold.
    const climbing = withPressing((i) => ({ value: 7 + i, target: 6 }))
    expect(readSignals(climbing, NOW).accessoryTrend).toBe('up')
    const justUnlocked = { ...climbing, stepId: 'advtuck' as const, unlocked: ['tuck' as const, 'advtuck' as const] }
    const sig = readSignals(justUnlocked, NOW)
    expect(sig.trendPerWeek).toBeNull()
    const plan = buildPlan(justUnlocked, NOW)
    expect(plan.accessoryEmphasis).not.toBe('balance')
    expect(plan.limiter?.label).not.toBe('Skill transfer')
    // The same climb against a measured, flat hold still reads as transfer.
    expect(buildPlan(climbing, NOW).accessoryEmphasis).toBe('balance')
  })
})

describe('a warm-up is skipped only where one belonged', () => {
  it('does not count a core session or a Quick Log as skipping it', () => {
    const planche = historyOf(
      'tuck',
      [20, 17, 13, 10, 6].map((daysAgo) => ({ daysAgo, value: 8 })),
    ).map((s) => ({
      ...s,
      sets: [{ ...holdSet('wrist-circles', 0, s.startedAt), kind: 'reps' as const, value: 10, target: 10, section: 'warmup' as const }, ...s.sets],
    }))
    const at = (d: number) => NOW - d * DAY
    const core: Session = {
      id: 'core',
      startedAt: at(3),
      endedAt: at(3) + 60_000,
      workoutName: 'Core & Compression',
      workoutKind: 'template',
      stepId: 'tuck',
      sets: [holdSet('hollow-hold', 30, at(3), { target: 30 })],
    }
    const quick: Session = {
      id: 'quick',
      startedAt: at(1),
      endedAt: at(1) + 60_000,
      workoutName: 'Quick Log',
      workoutKind: 'auto',
      stepId: 'tuck',
      sets: [holdSet('tuck-planche', 8, at(1))],
    }
    const state = stateWith('tuck', [...planche, core, quick])
    const sig = readSignals(state, NOW)
    expect(sig.skippedLastWarmup).toBe(false)
    expect(sig.warmupRate).toBe(1)
    const plan = buildPlan(state, NOW)
    expect(plan.decisions.some((d) => /warm-ups have been getting skipped/i.test(d.text))).toBe(false)
  })

  it('still notices a Foundations athlete going straight into their key hold', () => {
    // The pseudo planche plank is a scapula exercise, not a planche one.
    const state = stateWith('foundations', historyOf('foundations', [9, 6, 3].map((daysAgo) => ({ daysAgo, value: 20 }))))
    const sig = readSignals(state, NOW)
    expect(sig.skippedLastWarmup).toBe(true)
    expect(sig.warmupRate).toBe(0)
  })

  it('counts the Wrist Prep routine as warmed up — it opens with the wrist work', () => {
    const at = NOW - 2 * DAY
    const wristPrep: Session = {
      id: 'wp',
      startedAt: at,
      endedAt: at + 60_000,
      workoutName: 'Wrist Prep',
      workoutKind: 'template',
      stepId: 'foundations',
      sets: [
        { ...holdSet('wrist-rocks', 0, at), kind: 'reps', value: 10, target: 10, section: 'main' },
        holdSet('ppp-hold', 15, at + 60_000, { target: 15 }),
      ],
    }
    const sig = readSignals(stateWith('foundations', [wristPrep]), NOW)
    expect(sig.skippedLastWarmup).toBe(false)
  })
})

describe('a plateau is not called on a fresh best', () => {
  it('stays silent when the best was set last week, whatever the dip since', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 35, value: 10 },
        { daysAgo: 28, value: 10.1 },
        { daysAgo: 21, value: 9.9 },
        { daysAgo: 14, value: 10 },
        { daysAgo: 7, value: 10.6 },
        { daysAgo: 2, value: 9.6 },
      ]),
    )
    const sig = readSignals(state, NOW)
    // Flat enough, and long enough, to reach the cause logic otherwise.
    expect(sig.trendPerWeek!).toBeLessThanOrEqual(FLAT_RATE)
    expect(diagnosePlateau(state, sig, NOW)).toBeNull()
  })

  it('tells an athlete with nothing logged where today comes from, not that all is steady', () => {
    const plan = buildPlan(stateWith('tuck', []), NOW)
    expect(plan.decisions).toHaveLength(1)
    expect(plan.decisions[0].kind).toBe('info')
    expect(plan.decisions[0].text).toMatch(/nothing logged yet/i)
  })
})

describe('lines written before the rails do not outlive them', () => {
  // Six even weeks, no warm-up sets logged, no easy week: a deload is
  // scheduled and the skipped-warm-up note fires before any rail has run.
  const evenWeeks = (lastSets?: (at: number) => SetLog[]) => {
    const sessions = historyOf(
      'tuck',
      [41, 38, 34, 31, 27, 24, 20, 17, 13, 10, 6, 3].map((daysAgo) => ({ daysAgo, value: 8 })),
      { rpe: 7 },
    )
    if (lastSets) {
      const last = sessions[sessions.length - 1]
      sessions[sessions.length - 1] = { ...last, sets: lastSets(last.startedAt) }
    }
    return stateWith('tuck', sessions)
  }

  it('drops the easy-week and loaded-session lines when an elbow turns the day into rest', () => {
    const baseline = buildPlan(evenWeeks(), NOW)
    // Preconditions: without the elbow, both lines are in the plan.
    expect(baseline.decisions.map((d) => d.source)).toContain('deload')
    expect(baseline.decisions.map((d) => d.source)).toContain('loaded-session')

    const plan = buildPlan(evenWeeks(), NOW, { joints: 'niggle', energy: 'ok', at: NOW, regions: ['elbow'] })
    expect(plan.dayType).toBe('recovery')
    expect(plan.loadPermission).toBe('none')
    const sources = plan.decisions.map((d) => d.source)
    expect(sources).not.toContain('deload')
    expect(sources).not.toContain('loaded-session')
  })

  it('does not quote a hit-rate cut that the easy week has already overtaken', () => {
    // The last session fell short on every main set.
    const state = evenWeeks((at) =>
      Array.from({ length: 4 }, (_, i) => holdSet('tuck-planche', 5, at + i * 60_000, { target: 8 })),
    )
    const plan = buildPlan(state, NOW)
    expect(plan.dayType).toBe('deload')
    const fellShort = plan.decisions.find((d) => /fell short/i.test(d.text))
    expect(fellShort).toBeDefined()
    expect(fellShort!.text).not.toMatch(/\d+%/)
  })
})

describe('the plateau line on a scheduled easy week', () => {
  // Twelve flat sessions, two a week for six weeks at an even load: no easy
  // week in the log (so one is scheduled) and a plateau with no visible cause.
  const flatSixWeeks = () =>
    stateWith(
      'tuck',
      historyOf(
        'tuck',
        [41, 38, 34, 31, 27, 24, 20, 17, 13, 10, 6, 3].map((daysAgo) => ({ daysAgo, value: 8 })),
        { rpe: 7 },
      ),
    )

  it('reaches the case it is about', () => {
    const plan = buildPlan(flatSixWeeks(), NOW)
    expect(plan.dayType).toBe('deload')
    expect(plan.plateau?.cause).toBe('unclear')
    expect(plan.plateau?.suggestDeload).toBeUndefined()
  })

  it('does not say "keep training normally" beside a deliberately light week', () => {
    const plan = buildPlan(flatSixWeeks(), NOW)
    const line = plan.decisions.find((d) => d.source === 'plateau')!.text
    expect(line).not.toMatch(/keep training normally/i)
    expect(line).toMatch(/scheduled easy week/i)
  })

  it('states the duration once', () => {
    const plan = buildPlan(flatSixWeeks(), NOW)
    const line = plan.decisions.find((d) => d.source === 'plateau')!.text
    expect(line.match(/flat for about/gi)?.length).toBe(1)
  })
})

describe('the coach never argues with itself', () => {
  it('does not tell an infrequent athlete both to train more and to trim', () => {
    // A rarely-training athlete has a tiny baseline, so one ordinary session
    // clears the ramp threshold — while the plateau diagnosis is telling them
    // the problem is too little exposure. Both in one plan is incoherent.
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 84, value: 8 },
        { daysAgo: 60, value: 8 },
        { daysAgo: 40, value: 8 },
        { daysAgo: 9, value: 8 },
      ]),
    )
    const plan = buildPlan(state, NOW)
    const text = plan.decisions.map((d) => d.text).join(' ')
    const saysMore = /too little exposure|below the frequency|sessions a week will move/i.test(
      `${text} ${plan.plateau?.intervention ?? ''}`,
    )
    const saysTrim = /trimmed to bring it back/i.test(text)
    expect(saysMore && saysTrim).toBe(false)
  })

  it('does not tell an athlete to train more on a day it forbade loaded work', () => {
    // Seen in the running app: a recurring elbow produced "loaded work is off
    // until it settles" and, two lines later, the plateau's "two or three
    // sessions a week will move this number". One plan, two opposite answers.
    const at = (d: number) => NOW - d * DAY
    const sessions: Session[] = [0, 1, 2, 3].map((i) => ({
      id: `pc-${i}`,
      startedAt: at(60 - i * 18),
      endedAt: at(60 - i * 18) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      sets: [holdSet('tuck-planche', 8, at(60 - i * 18))],
      checkIn: { joints: 'niggle' as const, energy: 'ok' as const, at: at(60 - i * 18), regions: ['elbow' as BodyRegion] },
    }))
    const plan = buildPlan(stateWith('tuck', sessions), NOW)
    expect(plan.loadPermission).toBe('none')
    expect(plan.plateau).not.toBeNull()
    const text = `${plan.dayReason} ${plan.decisions.map((d) => d.text).join(' ')}`
    expect(text).toMatch(/off today|off until it settles/i)
    // The plateau line must defer rather than prescribe more training.
    expect(text).not.toMatch(/sessions a week[^.]*move this number/i)
    expect(text).toMatch(/not today|comes first/i)
  })

  it('drops advice to add loaded work on a day loaded work is forbidden', () => {
    // "Adding pressing volume" printed beside "no loaded pressing today"
    // describes a workout the athlete will never be handed.
    const at = (d: number) => NOW - d * DAY
    const sessions: Session[] = Array.from({ length: 10 }, (_, i) => ({
      id: `pl-${i}`,
      startedAt: at(70 - i * 7),
      endedAt: at(70 - i * 7) + 60_000,
      workoutName: 'Session',
      workoutKind: 'auto' as const,
      stepId: 'tuck' as StepId,
      rpe: 8,
      sets: [
        holdSet('tuck-planche', 8, at(70 - i * 7)),
        { exerciseId: 'pppu', kind: 'reps' as const, value: 6, target: 6, section: 'strength' as const, at: at(70 - i * 7) },
      ],
      ...(i >= 6
        ? { checkIn: { joints: 'niggle' as const, energy: 'ok' as const, at: at(70 - i * 7), regions: ['elbow' as BodyRegion] } }
        : {}),
    }))
    const plan = buildPlan(stateWith('tuck', sessions), NOW)
    expect(plan.loadPermission).toBe('none')
    const text = plan.decisions.map((d) => d.text).join(' ')
    expect(text).not.toMatch(/adding pressing volume|skill work is up today/i)
    expect(plan.decisions.some((d) => d.source === 'load-advice')).toBe(false)
    // The limiter chip is about training quality; today it is the complaint.
    expect(plan.limiter).toBeNull()
    // And it never leaves the athlete with an empty coach card.
    expect(plan.decisions.length).toBeGreaterThan(0)
  })

  it('tags the plateau line so a screen showing the card does not repeat it', () => {
    const state = stateWith(
      'tuck',
      historyOf('tuck', [
        { daysAgo: 70, value: 8 },
        { daysAgo: 50, value: 8 },
        { daysAgo: 30, value: 8 },
        { daysAgo: 4, value: 8 },
      ]),
    )
    const plan = buildPlan(state, NOW)
    expect(plan.plateau).not.toBeNull()
    expect(plan.decisions.filter((d) => d.source === 'plateau')).toHaveLength(1)
  })

  it('does not hold volume for a jump on a day it has already stood work down', () => {
    // Pain and deload days already prescribe less than any tissue rail would.
    const jumpy = historyOf('tuck', [
      { daysAgo: 60, value: 6 },
      { daysAgo: 45, value: 6 },
      { daysAgo: 30, value: 6.5 },
      { daysAgo: 4, value: 11 },
    ])
    const state = stateWith('tuck', jumpy)
    const painPlan = buildPlan(state, NOW, { joints: 'pain', energy: 'ok', at: NOW, regions: ['elbow'] })
    expect(painPlan.loadPermission).toBe('none')
    const text = painPlan.decisions.map((d) => d.text).join(' ')
    expect(text).not.toMatch(/Volume is being held rather than raised/i)
  })

  it('keeps every decision free of sentinels and placeholders', () => {
    const shapes: number[][] = [
      [8, 8, 8, 8, 8],
      [3, 5, 7, 9, 12],
      [12, 10, 9, 7, 5],
    ]
    for (const values of shapes) {
      const state = stateWith(
        'tuck',
        historyOf(
          'tuck',
          values.map((value, i) => ({ daysAgo: 70 - i * 14, value })),
        ),
      )
      for (const plan of [buildPlan(state, NOW), buildPlan(state, NOW, { joints: 'good', energy: 'fresh', at: NOW })]) {
        for (const d of plan.decisions) {
          expect(d.text).not.toMatch(/\bNaN\b|\bundefined\b|\bnull\b|\[object|\b99 days\b/)
          expect(d.text.trim().length).toBeGreaterThan(10)
        }
        expect(plan.dayReason).not.toMatch(/\bNaN\b|\bundefined\b|\[object/)
      }
    }
  })
})

describe('persistent complaint rail', () => {
  function withCheckIns(checkIns: { daysAgo: number; joints: 'good' | 'niggle' | 'pain'; regions?: BodyRegion[] }[]) {
    const sessions: Session[] = checkIns.map((c, i) => {
      const at = NOW - c.daysAgo * DAY
      return {
        id: `ci-${i}`,
        startedAt: at,
        endedAt: at + 60_000,
        workoutName: 'Session',
        workoutKind: 'auto' as const,
        stepId: 'tuck' as StepId,
        sets: [holdSet('tuck-planche', 8, at)],
        checkIn: { joints: c.joints, energy: 'ok' as const, at, ...(c.regions ? { regions: c.regions } : {}) },
      }
    })
    return stateWith('tuck', sessions)
  }

  it('notices the same region flagged again and again', () => {
    const state = withCheckIns([
      { daysAgo: 20, joints: 'niggle', regions: ['elbow'] },
      { daysAgo: 14, joints: 'niggle', regions: ['elbow'] },
      { daysAgo: 8, joints: 'niggle', regions: ['elbow'] },
      { daysAgo: 3, joints: 'niggle', regions: ['elbow'] },
    ])
    const sig = readSignals(state, NOW)
    expect(sig.persistentComplaint).not.toBeNull()
    expect(sig.persistentComplaint!.region).toBe('elbow')
    // An elbow that keeps recurring stops loaded work outright.
    const plan = buildPlan(state, NOW)
    expect(plan.loadPermission).toBe('none')
    expect(plan.decisions.map((d) => d.text).join(' ')).toMatch(/next morning|week on week|not settling|clinician/i)
  })

  it('escalates when the same region turns from niggle into pain', () => {
    const state = withCheckIns([
      { daysAgo: 24, joints: 'niggle', regions: ['wrist'] },
      { daysAgo: 18, joints: 'niggle', regions: ['wrist'] },
      { daysAgo: 10, joints: 'pain', regions: ['wrist'] },
      { daysAgo: 3, joints: 'pain', regions: ['wrist'] },
    ])
    const sig = readSignals(state, NOW)
    expect(sig.persistentComplaint?.worsening).toBe(true)
    const plan = buildPlan(state, NOW)
    expect(plan.loadPermission).toBe('none')
    expect(plan.decisions.map((d) => d.text).join(' ')).toMatch(/clinician/i)
  })

  it('stays quiet for an isolated sore day', () => {
    const state = withCheckIns([
      { daysAgo: 20, joints: 'good' },
      { daysAgo: 14, joints: 'good' },
      { daysAgo: 8, joints: 'niggle', regions: ['wrist'] },
      { daysAgo: 3, joints: 'good' },
    ])
    expect(readSignals(state, NOW).persistentComplaint).toBeNull()
  })

  it('never invents a complaint from check-ins with no region recorded', () => {
    // Legacy check-ins predate regions entirely; they must not be read as
    // "everything hurts" nor crash the rail.
    const state = withCheckIns([
      { daysAgo: 20, joints: 'niggle' },
      { daysAgo: 14, joints: 'niggle' },
      { daysAgo: 8, joints: 'pain' },
      { daysAgo: 3, joints: 'niggle' },
    ])
    expect(readSignals(state, NOW).persistentComplaint).toBeNull()
  })
})

// ————————————————————————————— Assessment —————————————————————————————

describe('assessment ladder', () => {
  it('asks the first question with no answers', () => {
    expect(nextAssessmentItem({})).not.toBeNull()
  })

  it('stops asking about harder holds once one comes back zero', () => {
    const answers: AssessmentAnswers = {
      wrist: 2,
      pushups: 12,
      hollow: 35,
      'ppp-hold': 32,
      'planche-lean': 18,
    }
    // Lean answered below its 30s bar but above start: the ladder keeps going
    // only while rungs are non-zero.
    const withZero: AssessmentAnswers = { ...answers, 'planche-lean': 0 }
    let cursor = withZero
    const asked: string[] = []
    for (let i = 0; i < 20; i++) {
      const item = nextAssessmentItem(cursor)
      if (!item) break
      asked.push(item.id)
      cursor = { ...cursor, [item.id]: item.options[0].value }
    }
    expect(asked).not.toContain('full-planche')
    expect(asked).not.toContain('straddle-planche')
    expect(asked).not.toContain('tuck-planche')
  })

  it('always terminates, for every combination of first-option answers', () => {
    let answers: AssessmentAnswers = {}
    let guard = 0
    while (guard++ < 50) {
      const item = nextAssessmentItem(answers)
      if (!item) break
      answers = { ...answers, [item.id]: item.options[item.options.length - 1].value }
    }
    expect(guard).toBeLessThan(50)
    expect(nextAssessmentItem(answers)).toBeNull()
  })

  it('reports progress that never exceeds its own total', () => {
    let answers: AssessmentAnswers = {}
    for (let i = 0; i < 20; i++) {
      const p = assessmentProgress(answers)
      expect(p.answered).toBeLessThanOrEqual(p.likelyTotal)
      const item = nextAssessmentItem(answers)
      if (!item) break
      answers = { ...answers, [item.id]: item.options[1]?.value ?? item.options[0].value }
    }
  })
})

describe('placeFromAssessment', () => {
  it('places a complete beginner at Foundations', () => {
    const p = placeFromAssessment({ wrist: 2, pushups: 3, hollow: 8, 'ppp-hold': 0 })
    expect(p.stepId).toBe('foundations')
  })

  it('places someone who owns the pseudo plank onto the lean', () => {
    const p = placeFromAssessment({
      wrist: 2,
      pushups: 12,
      hollow: 35,
      'ppp-hold': 32,
      'planche-lean': 0,
    })
    expect(p.stepId).toBe('lean')
  })

  it('places a 20s tuck planche at Advanced Tuck even with no advanced tuck time', () => {
    const p = placeFromAssessment({
      wrist: 2,
      pushups: 22,
      hollow: 50,
      'ppp-hold': 32,
      'planche-lean': 32,
      'frog-stand': 32,
      'tuck-planche': 22,
      'adv-tuck-planche': 0,
    })
    expect(p.stepId).toBe('advtuck')
  })

  it('does not strand a strong athlete at the frog stand they never learned', () => {
    // The classic false negative: real tuck planche, no hand balance.
    const p = placeFromAssessment({
      wrist: 2,
      pushups: 22,
      hollow: 50,
      'ppp-hold': 32,
      'planche-lean': 32,
      'frog-stand': 0,
      'tuck-planche': 8,
    })
    expect(p.stepId).toBe('tuck')
    expect(p.gaps.map((g) => g.id)).toContain('balance')
  })

  it('flags a contradiction rather than silently trusting it', () => {
    const p = placeFromAssessment({
      wrist: 2,
      pushups: 3,
      hollow: 8,
      'ppp-hold': 32,
      'planche-lean': 32,
      'frog-stand': 32,
      'tuck-planche': 22,
      'adv-tuck-planche': 22,
    })
    expect(p.inconsistencies.length).toBeGreaterThan(0)
    expect(p.confidence).toBe('low')
    expect(p.gaps.map((g) => g.id)).toContain('pressing')
  })

  it('raises wrist pain as a caveat and a gap', () => {
    const p = placeFromAssessment({ wrist: 0, pushups: 12, hollow: 35, 'ppp-hold': 20 })
    expect(p.gaps.map((g) => g.id)).toContain('wrist')
    expect(p.caveats.join(' ')).toMatch(/wrist/i)
  })

  it('warns a strong novice about connective tissue instead of just placing them', () => {
    const p = placeFromAssessment({
      wrist: 2,
      pushups: 22,
      hollow: 50,
      'ppp-hold': 32,
      'planche-lean': 32,
      'frog-stand': 32,
      'tuck-planche': 16,
      experience: 3,
    })
    expect(p.gaps.map((g) => g.id)).toContain('straight-arm-novice')
    expect(p.caveats.join(' ')).toMatch(/tendon|volume/i)
  })

  it('never returns a step outside the road, for any answer combination', () => {
    const values = [0, 3, 8, 16, 22, 32]
    for (const a of values) {
      for (const b of values) {
        for (const c of values) {
          const p = placeFromAssessment({
            wrist: 2,
            pushups: 12,
            hollow: 35,
            'ppp-hold': a,
            'planche-lean': b,
            'frog-stand': 18,
            'tuck-planche': c,
          })
          expect(STEP_BY_ID[p.stepId]).toBeTruthy()
          expect(p.reason.length).toBeGreaterThan(10)
          expect(p.reason).not.toMatch(/undefined|NaN|\[object/)
        }
      }
    }
  })

  it('degrades to Foundations rather than throwing on empty answers', () => {
    const p = placeFromAssessment({})
    expect(p.stepId).toBe('foundations')
    expect(p.confidence).toBe('low')
  })

  it('picks one accessory emphasis, never a list', () => {
    expect(emphasisFromGaps([])).toBe('none')
    const many = placeFromAssessment({
      wrist: 1,
      pushups: 3,
      hollow: 8,
      'ppp-hold': 32,
      'planche-lean': 32,
      'frog-stand': 0,
      'tuck-planche': 16,
    })
    expect(["pressing", "core", "balance", "none"]).toContain(emphasisFromGaps(many.gaps.map((g) => g.id)))
  })

  it('has a standard on every measured item so answers mean the same thing', () => {
    for (const item of ASSESSMENT_ITEMS) {
      expect(item.options.length).toBeGreaterThanOrEqual(2)
      expect(item.question.trim().endsWith('?')).toBe(true)
      // Measured items ascend, so "higher answer" always means "more ability"
      // and the ladder comparisons stay monotone. Multiple-choice items are
      // ordered best-first for reading, which is a different contract.
      const values = item.options.map((o) => o.value)
      const sorted = [...values].sort((x, y) => x - y)
      expect(item.unit === 'choice' ? [...sorted].reverse() : sorted).toEqual(values)
    }
  })
})

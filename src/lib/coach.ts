import type {
  AppState,
  BodyRegion,
  CheckIn,
  EquipmentId,
  Session,
  SkillId,
  StepId,
  StrategyId,
  SymptomEvent,
  TrainingSurface,
} from '../types'
import { STEP_BY_ID, stepAfter } from '../data/progressions'
import { SKILLS } from '../data/skills'
import { activeSkills } from './skills'
import { EXERCISE_BY_ID as EXERCISE_BY_ID_COACH } from '../data/exercises'
import { defaultSurface } from '../data/equipment'
import { diagnosePlateau, type PlateauVerdict } from './plateau'
import { adaptiveTarget, workingTarget } from './workingTarget'
import { settled, toldHold } from './bridge'
import { emphasisFromGaps } from './assessment'
import { conservative } from './gym/draft'
import { sportName } from './plan/sport'
import { dayKey, fmtHold } from './time'
import {
  MAX_WEEKLY_LOAD_RAMP,
  readCapabilityJump,
  readDifficultyDrift,
  readLoadRamp,
  type CapabilityJump,
} from './loading'
import {
  painReportedIn,
  readinessTimeline,
  readSignals,
  observedRestSec,
  median,
  strainOf,
  trustedCameraEvidence,
  LOADED_STRAIN,
  LONG_GAP_DAYS,
  type ReadinessAnswer,
  type Signals,
} from './signals'
import {
  barMet,
  capacityReading,
  comparableSupportSet,
  cleanOrUnrated,
  humanRating,
  isBarAttempt,
  isQualifyingSet,
  isReviewOnly,
  requiresFlightConfirmation as requiresFlight,
  qualifyingProgress,
  qualifyingSessionValue,
  learningSeries,
  measuredLevel,
  recentSideCapacity,
  sessionLearningPoint,
  sessionLearningValue,
  sessionSurface,
  stoppedAtTarget,
  verifiedCleanSeconds,
  type LearningScope,
} from './progression'

/**
 * The coach is an on-device optimizer, not a chatbot.
 *
 * It treats "how should today's session be shaped?" as a multi-armed bandit.
 * Each arm is a training strategy; the reward is how fast you actually moved
 * toward your next unlock in the two weeks after using it. It picks with
 * UCB1, so under-tested strategies get explored and the winner gets exploited.
 * Everything is derived from your logged sessions — nothing is stored, so
 * deleting or importing history recomputes the coach honestly.
 */

export interface StrategyDef {
  id: StrategyId
  name: string
  blurb: string
  /** Shaping applied to the main isometric block. */
  setsDelta: number
  targetFactor: number
  restFactor: number
}

export const STRATEGIES: StrategyDef[] = [
  {
    id: 'balanced',
    name: 'Balanced',
    blurb: 'Moderate sets at your working target — the reliable default.',
    setsDelta: 0,
    targetFactor: 1,
    restFactor: 1,
  },
  {
    // Not "builds tendon capacity": the tendon-loading evidence points at
    // intensity, not accumulated easy time, so that claim had it backwards.
    id: 'volume',
    name: 'High volume',
    blurb: 'More sets at a slightly easier hold — more practice of the position at a dose you can repeat.',
    setsDelta: 2,
    targetFactor: 0.85,
    restFactor: 1,
  },
  {
    id: 'intensity',
    name: 'High intensity',
    blurb: 'Fewer, harder holds close to your limit. Sharpens max strength.',
    setsDelta: -1,
    targetFactor: 1.25,
    restFactor: 1.2,
  },
  {
    id: 'density',
    name: 'Short rests',
    blurb: 'Same work, less recovery between sets. Trains fatigue resistance.',
    setsDelta: 1,
    targetFactor: 0.9,
    restFactor: 0.65,
  },
  {
    id: 'technique',
    name: 'Technique',
    // "Cheap on joints" was a claim; an easy hold is a smaller dose, which is
    // all that can honestly be said — a novice's easy tuck can still be hard.
    blurb: 'Easier targets and careful positions — a smaller dose per set, spent practising the shape.',
    setsDelta: 1,
    targetFactor: 0.7,
    restFactor: 0.85,
  },
]

export const STRATEGY_BY_ID: Record<StrategyId, StrategyDef> = Object.fromEntries(
  STRATEGIES.map((s) => [s.id, s]),
) as Record<StrategyId, StrategyDef>

const DAY = 86_400_000
/** How long a session can plausibly be credited for the next result. */
const ATTRIBUTION_DAYS = 10
/** How far back a strategy session's baseline may reach. */
const PRIOR_WINDOW_DAYS = 28
/** Exploration weight, scaled to the reward range. */
const UCB_C = 0.06

/** The lead on the coach's own score below which it calls two approaches neck and neck. */
export const DECIDED_LEAD_SEC_PER_WEEK = 0.5

/** The gain a rate is printed as one from; at or under it a screen says "no measurable gain". */
const SHOWN_AS_GAIN = 0.05

/** Why no approach is marked as leading. */
export type NoLeaderReason = 'unmeasured' | 'alone' | 'level' | 'split' | 'flat'

/**
 * The approach that is genuinely ahead — or why none is.
 *
 * "Leading" once went to whichever measured approach sorted first. With five
 * approaches on one result each and the coach's scores level, that was simply
 * the first in the list, badged beside the smallest observed gain of the five.
 * A leader has to be clear of the next on the coach's score (the same bar
 * `pickStrategy` uses), have a gain that was actually observed, and show a
 * bigger one than every other approach — so the badge cannot sit beside a
 * number that contradicts it.
 */
export function strategyStanding(
  arms: readonly Pick<ArmStats, 'id' | 'n' | 'mean' | 'secPerWeek'>[],
  unlockSec: number,
): { leader: StrategyId } | { leader: null; why: NoLeaderReason } {
  const measured = arms.filter((arm) => arm.n > 0).sort((a, b) => b.mean - a.mean)
  if (measured.length === 0) return { leader: null, why: 'unmeasured' }
  if (measured.length === 1) return { leader: null, why: 'alone' }
  const [first, next] = measured
  if ((first.mean - next.mean) * unlockSec < DECIDED_LEAD_SEC_PER_WEEK) return { leader: null, why: 'level' }
  // Compared as printed, to a tenth of a second: two approaches showing the
  // same figure are not told apart by a badge.
  const shown = (arm: (typeof measured)[number]) => (arm.secPerWeek === null ? null : Math.round(arm.secPerWeek * 10) / 10)
  const others = measured.slice(1)
  const firstShown = shown(first)
  if (firstShown === null || first.secPerWeek! <= SHOWN_AS_GAIN) {
    return { leader: null, why: others.some((arm) => (arm.secPerWeek ?? 0) > SHOWN_AS_GAIN) ? 'split' : 'flat' }
  }
  if (others.some((arm) => (shown(arm) ?? -Infinity) >= firstShown)) return { leader: null, why: 'split' }
  return { leader: first.id }
}

export interface ArmStats {
  id: StrategyId
  /** Sessions in which this strategy was actually attempted on this step. */
  attempts: number
  /** Attempts with an evaluated outcome (a comparable session followed in time). */
  n: number
  /**
   * Selection utility, shrunk toward the overall average — see armStats. A
   * unitless score that includes effort and complaint penalties and an unlock
   * bonus. It ranks; it is not a rate and must never be shown as seconds.
   */
  mean: number
  /** Unshrunk utility average. */
  rawMean: number
  /**
   * Observed change in the key hold around these sessions, seconds per week,
   * measured from timestamped observations — or null when none could be
   * measured. This is what the athlete sees. It is an observation, not an
   * estimate of what the strategy caused.
   */
  secPerWeek: number | null
}

/**
 * Strength of the pull toward the overall average. With k = 2, a strategy
 * needs a couple of measured sessions before its own result dominates.
 */
const SHRINKAGE_K = 2

export interface CoachPick {
  strategy: StrategyId
  reason: string
  exploring: boolean
}

/**
 * Reward for one strategy session: change from a robust pre-session baseline
 * to the next one or two comparable sessions. The strategy session's own best
 * is deliberately excluded: intensity days prescribe higher targets than
 * technique days, so comparing each arm to itself created regression-to-mean
 * bias rather than learning.
 */
/**
 * The comparable observations around one strategy session.
 *
 * Comparable means the same step and the same surface: a floor session
 * followed by a parallette session is a change of task, not a result, and
 * pooling them was enough to manufacture gains from two flat series. A
 * session that mixed surfaces on its key hold has no single task to compare
 * and is left unevaluated.
 *
 * And measured, from the weeks around it. A session whose best hold stopped
 * at its call logged the prescription, so the gain behind a run of them
 * surfaced at the next re-test — credited in full to whichever strategy came
 * just before it, against a reading from a month earlier: a simulated athlete
 * was kept on technique, at 0.7× targets, for nine sessions on the strength
 * of one re-test. An athlete who always stops at the call leaves strategies
 * unevaluated, which is what their log can support.
 */
function comparableWindow(
  sessions: Session[],
  session: Session,
): { prior: { at: number; value: number }[]; follow: { at: number; value: number }[] } | null {
  const surface = sessionSurface(session, session.stepId)
  if (surface === 'mixed') return null
  const scope: LearningScope = { surface }
  const point = (candidate: Session) => sessionLearningPoint(candidate, session.stepId, scope)
  if (point(session).value <= 0) return null
  const measured = (candidate: Session) => {
    const p = point(candidate)
    return p.value > 0 && p.floorAt === null
  }
  const prior = sessions
    .filter(
      (s) =>
        s.startedAt < session.startedAt &&
        s.startedAt >= session.startedAt - PRIOR_WINDOW_DAYS * DAY &&
        s.stepId === session.stepId &&
        measured(s),
    )
    .slice(-3)
    .map((s) => ({ at: s.startedAt, value: point(s).value }))
  const follow = sessions
    .filter(
      (s) =>
        s.startedAt > session.startedAt &&
        s.startedAt <= session.startedAt + ATTRIBUTION_DAYS * DAY &&
        s.stepId === session.stepId &&
        measured(s),
    )
    .slice(0, 2)
    .map((s) => ({ at: s.startedAt, value: point(s).value }))
  return { prior, follow }
}

/**
 * Observed key-hold change around one strategy session, in seconds per week.
 *
 * The utility below mixed two different things into the number athletes saw:
 * its time base divided a change measured across ~10 days by the ~6 days from
 * the session to the last follow-up (a true +1.0s/week read as +1.75), and it
 * multiplied effort and complaint penalties by the unlock bar, so a perfectly
 * flat history displayed "−0.6s/week". This measures only the hold: the median
 * of the comparable sessions before against the median of those after, divided
 * by the time between those two medians. Null when nothing comparable exists.
 */
export function observedRateFor(sessions: Session[], session: Session): number | null {
  const window = comparableWindow(sessions, session)
  if (!window || window.prior.length < 2 || window.follow.length === 0) return null
  const before = median(window.prior.map((p) => p.value))
  const after = median(window.follow.map((p) => p.value))
  const beforeAt = median(window.prior.map((p) => p.at))
  const afterAt = median(window.follow.map((p) => p.at))
  if (before === null || after === null || beforeAt === null || afterAt === null) return null
  const weeks = (afterAt - beforeAt) / (7 * DAY)
  if (weeks <= 0) return null
  return (after - before) / weeks
}

/**
 * Joint complaints reported in a session's attribution window — from any
 * source, on any kind of day.
 *
 * The complaint search used to run over the *follow-up key-hold sessions*
 * only, so pain reported on a recovery day — the most likely day to report it,
 * and one with no key hold by design — simply disappeared from the strategy's
 * record. A temporal association, not proof the strategy caused it; still a
 * cost the optimizer should see.
 */
function complaintsAfter(sessions: Session[], session: Session, symptoms: SymptomEvent[]): CheckIn['joints'][] {
  const from = session.startedAt
  const to = session.startedAt + ATTRIBUTION_DAYS * DAY
  // A later correction still withdraws an accidental report from this historical window.
  return readinessTimeline({ sessions, symptoms }, Infinity)
    .filter((report) => report.at > from && report.at <= to && report.joints !== 'good')
    .map((report) => report.joints)
}

export function rewardFor(sessions: Session[], session: Session, symptoms: SymptomEvent[] = []): number | null {
  const step = STEP_BY_ID[session.stepId]
  if (!step) return null
  // Measured on learning value, not unlock credit — see sessionLearningValue.
  const window = comparableWindow(sessions, session)
  if (!window) return null
  const before = median(window.prior.map((p) => p.value))
  const after = median(window.follow.map((p) => p.value))
  const follow = window.follow
  if (window.prior.length < 2 || before === null || after === null || follow.length === 0) return null

  // The utility's own time base, kept as it was: it ranks strategies and is
  // never displayed. The displayed rate is observedRateFor.
  const days = Math.max(1, (follow[follow.length - 1].at - session.startedAt) / DAY)
  let reward = ((after - before) / days) * 7 / step.unlockSec

  // Clearing the bar is the whole point — weight it.
  if (before < step.unlockSec && after >= step.unlockSec) reward += 0.15
  // Grinding at RPE 9+ and going nowhere is a cost, not a neutral outcome.
  if ((session.rpe ?? 0) >= 9 && after <= before) reward -= 0.03

  // Seconds gained while the camera watched the position decay are borrowed,
  // not earned. Positive rewards are scaled by the filmed clean share of the
  // strategy session itself; unfilmed sessions keep full credit — a missing
  // camera is not evidence of bad form.
  const filmedRatios = session.sets
    .filter((x) => x.section === 'main' && trustedCameraEvidence(x))
    .map((x) => x.form?.auto?.cleanRatio)
    .filter((r): r is number => r !== undefined)
  const filmedClean = median(filmedRatios)
  if (reward > 0 && filmedClean !== null && filmedRatios.length >= 2) {
    reward *= 0.6 + 0.4 * Math.min(1, filmedClean)
  }

  // A strategy that precedes joint complaints is expensive whatever the
  // stopwatch says — the worst report in the window gets a vote, wherever and
  // on whatever kind of day it was made.
  const complaints = complaintsAfter(sessions, session, symptoms)
  if (complaints.length) reward -= complaints.includes('pain') ? 0.1 : 0.04

  return Math.max(-0.2, Math.min(0.6, reward))
}

/** Steps where the wrist position of the main hold starts to matter a lot. */
const WRIST_SENSITIVE_STEPS = new Set<StepId>(['tuck', 'advtuck', 'oneleg', 'straddle', 'full'])

/**
 * Coaching that comes from the kit in the athlete's profile.
 *
 * The generated session already substitutes exercises for missing equipment,
 * but it did so silently — an athlete on the floor never learned that the
 * pressing block they were given was the fallback, or that the one purchase
 * that reliably buys seconds on a tuck planche is a pair of parallettes.
 *
 * Deliberately evidence-gated rather than a standing advert: kit advice only
 * appears when it would change today, so it cannot become the line that gets
 * scrolled past every session. Exported for tests — advice that fires at the
 * wrong moment is worse than none.
 */
export function equipmentAdvice(state: AppState, joints?: CheckIn['joints']): CoachDecision[] {
  const out: CoachDecision[] = []
  const has = (id: EquipmentId) => state.profile.equipment.includes(id)
  const wristSensitive = WRIST_SENSITIVE_STEPS.has(state.stepId)
  const wristNote = /wrist/i.test(state.profile.injuryNote ?? '')
  const jointsUnhappy = joints === 'niggle' || joints === 'pain'

  if (!has('parallettes') && wristSensitive && (wristNote || jointsUnhappy)) {
    out.push({
      text: 'Floor holds put your wrists in deep extension at this stage. Parallettes or push-up handles change that angle, and many athletes find them easier on the wrists — but a grip change does not explain or clear wrist pain. If a hold hurts, stop it; on the floor, keep the lean shallower.',
      kind: 'warn',
    })
  } else if (
    has('parallettes') &&
    wristSensitive &&
    defaultSurface(state.profile.equipment, state.profile.preferredSurface) === 'floor' &&
    (wristNote || jointsUnhappy)
  ) {
    out.push({
      text: 'You own parallettes but your main holds are set to the floor. A parallette grip changes the wrist angle, which some people find more comfortable — switch it in the set screen if you want to try. Parallette records are tracked separately, so nothing earned on the floor is disturbed. It is not a reason to keep loading a wrist that hurts.',
      kind: 'info',
    })
  }

  // Band work is what makes the straddle rehearsable before it is holdable.
  if (state.stepId === 'straddle' && !(has('band') && has('pullup-bar'))) {
    out.push({
      text: has('band')
        ? 'Band-assisted straddle work needs somewhere overhead to anchor the band — add a pull-up bar to your equipment and the plan will start using it.'
        : 'At this step a resistance band looped under the hips (never the knees) lets you rehearse the real straddle shape long before you can hold it. Your sessions are running unassisted until one is in your equipment profile.',
      kind: 'info',
    })
  }

  return out
}

/** Per-strategy performance, derived fresh from history. */
export function armStats(state: AppState, forStep: StepId = state.stepId): ArmStats[] {
  const sessions = [...state.sessions].sort((a, b) => a.startedAt - b.startedAt)
  const acc: Record<StrategyId, { attempts: number; n: number; total: number; rates: number[] }> = {
    balanced: { attempts: 0, n: 0, total: 0, rates: [] },
    volume: { attempts: 0, n: 0, total: 0, rates: [] },
    intensity: { attempts: 0, n: 0, total: 0, rates: [] },
    density: { attempts: 0, n: 0, total: 0, rates: [] },
    technique: { attempts: 0, n: 0, total: 0, rates: [] },
  }
  const symptoms = state.symptoms ?? []
  for (const s of sessions) {
    if (!s.strategy || !acc[s.strategy] || s.stepId !== forStep) continue
    if (sessionLearningValue(s, forStep) <= 0) continue
    acc[s.strategy].attempts += 1
    const r = rewardFor(sessions, s, symptoms)
    if (r === null) continue
    acc[s.strategy].n += 1
    acc[s.strategy].total += r
    const observed = observedRateFor(sessions, s)
    if (observed !== null) acc[s.strategy].rates.push(observed)
  }

  // Isometric results are noisy, so a strategy with one lucky session must not
  // outrank one with five solid ones. Each arm's average is pulled toward the
  // overall average in proportion to how little evidence supports it
  // (empirical-Bayes shrinkage); evidence earns influence.
  const totalN = STRATEGIES.reduce((t, d) => t + acc[d.id].n, 0)
  const grandTotal = STRATEGIES.reduce((t, d) => t + acc[d.id].total, 0)
  const grandMean = totalN > 0 ? grandTotal / totalN : 0

  return STRATEGIES.map((def) => {
    const a = acc[def.id]
    const rawMean = a.n > 0 ? a.total / a.n : 0
    const mean = a.n > 0 ? (a.total + SHRINKAGE_K * grandMean) / (a.n + SHRINKAGE_K) : 0
    return { id: def.id, attempts: a.attempts, n: a.n, mean, rawMean, secPerWeek: median(a.rates) }
  })
}

/** The most recent step, before this one, the athlete logged strategy work at. */
export function previousTrainedStep(state: AppState): StepId | null {
  const earlier = [...state.sessions]
    .sort((a, b) => b.startedAt - a.startedAt)
    .find((s) => s.strategy && s.stepId !== state.stepId && sessionLearningValue(s, s.stepId) > 0)
  return earlier?.stepId ?? null
}

/**
 * UCB1 selection: untested strategies are tried first, then the arm with the
 * best optimistic estimate wins.
 *
 * Which untested arm goes first is where the previous step gets a say. Every
 * unlock resets all five arms to zero evidence, so the coach spent its first
 * sessions at a new step re-discovering things it had just finished learning —
 * at exactly the moment the athlete is most motivated. The previous step's
 * ranking is carried over as an *ordering* only: it decides what to try first,
 * never what to claim. The measured rates still start empty, because a tuck
 * planche is not an advanced tuck and pretending otherwise would be inventing
 * evidence.
 */
export function pickStrategy(state: AppState): CoachPick {
  const stats = armStats(state)
  const totalN = stats.reduce((t, s) => t + s.attempts, 0)

  const untested = stats.filter((s) => s.attempts === 0)
  if (untested.length) {
    const priorStep = previousTrainedStep(state)
    const priorRanking = priorStep
      ? armStats(state, priorStep)
          .filter((arm) => arm.n > 0)
          .sort((a, b) => b.mean - a.mean)
          .map((arm) => arm.id)
      : []
    const rank = (id: StrategyId) => {
      const at = priorRanking.indexOf(id)
      return at < 0 ? Number.MAX_SAFE_INTEGER : at
    }
    const next = [...untested].sort((a, b) => rank(a.id) - rank(b.id))[0]
    const carried = priorRanking[0] === next.id && priorStep !== null
    return {
      strategy: next.id,
      reason:
        totalN === 0 && carried
          ? `Starting with ${STRATEGY_BY_ID[next.id].name.toLowerCase()}, which had your best measured result at ${STEP_BY_ID[priorStep!].name} — this step has to prove it again from scratch.`
          : totalN === 0
            ? 'Starting with a baseline so it can measure everything else against it.'
            : `Trying ${STRATEGY_BY_ID[next.id].name.toLowerCase()} — it hasn't been tested on you yet.`,
      exploring: true,
    }
  }

  let best = stats[0]
  let bestScore = -Infinity
  for (const s of stats) {
    const score = s.mean + UCB_C * Math.sqrt(Math.log(totalN + 1) / Math.max(1, s.attempts))
    if (score > bestScore) {
      bestScore = score
      best = s
    }
  }
  const ranked = [...stats].sort((a, b) => b.mean - a.mean)
  const exploring = best.id !== ranked[0].id
  const name = STRATEGY_BY_ID[best.id].name

  /**
   * Whether the leader is actually ahead of the field, or merely first.
   *
   * A gain shows up in the sessions on either side of the one that caused it,
   * so neighbouring strategies collect near-identical credit and the ranking
   * can be decided by a rounding error. Ordering still has to pick something —
   * but claiming "your fastest gains" off a lead of two hundredths of a second
   * a week is the coach asserting something it does not know. Below half a
   * second a week the two are the same answer as far as an athlete is
   * concerned, so it says that instead.
   */
  const unlockSec = STEP_BY_ID[state.stepId]?.unlockSec ?? 20
  const runnerUp = ranked.find((arm) => arm.id !== best.id)
  const leadSecPerWeek = runnerUp ? (best.mean - runnerUp.mean) * unlockSec : Infinity
  const decided = leadSecPerWeek >= DECIDED_LEAD_SEC_PER_WEEK
  const evaluated = stats.reduce((t, s) => t + s.n, 0)

  return {
    strategy: best.id,
    // Every branch describes what was actually measured. "Holding up best while
    // your numbers are flat" was once printed when nothing had been measured at
    // all — every approach tried once, none with a later session to compare —
    // which is a claim of superiority made from zero evaluated outcomes.
    reason:
      evaluated === 0
        ? stoppedAtCalls(state)
          ? `Every approach has been tried, but none has a measured session after it yet: a hold that ends at or just past its target call says “at least this much”, not how far you could go, so this log cannot say which approach suits you. ${name} today.`
          : `Every approach has been tried, but none has a later comparable session to measure it against yet. Staying on ${name.toLowerCase()} until results come in.`
        : best.n === 0
          ? `${name} has been tried but not measured yet — it gets another turn before the coach leans on any one approach.`
          : exploring
            ? `Re-testing ${name.toLowerCase()} to keep its read on you current.`
            : best.secPerWeek === null || best.secPerWeek <= 0.05
              ? `${name} is holding up best while your numbers are flat — keeping the stimulus steady.`
              : decided
                ? `${name} has the best measured result so far: ${formatRate(best.secPerWeek)} observed in the sessions after it. That is an observation from your log, not proof it caused the gain.`
                : `${name} and ${STRATEGY_BY_ID[runnerUp!.id].name.toLowerCase()} are running neck and neck (${formatRate(
                    best.secPerWeek,
                  )} observed). Staying on ${name.toLowerCase()} while the difference is still inside the noise.`,
    exploring,
  }
}

/** Whether the current step's recent key holds were mostly stopped at their calls. */
function stoppedAtCalls(state: AppState): boolean {
  const surface = defaultSurface(state.profile.equipment, state.profile.preferredSurface)
  const recent = learningSeries(state, state.stepId, surface).points.slice(-6)
  return recent.length > 0 && recent.filter((p) => p.cappedAt !== undefined).length * 2 > recent.length
}

export function formatRate(secPerWeek: number | null): string {
  if (secPerWeek === null) return 'not measurable yet'
  if (secPerWeek < -0.05) return `${secPerWeek.toFixed(1)}s/week`
  if (secPerWeek <= 0.05) return 'no measurable gain'
  return `+${secPerWeek.toFixed(1)}s/week`
}

/** Athlete-facing evidence state for one strategy in the Progress panel. */
export function formatStrategyEvidence(arm: Pick<ArmStats, 'attempts' | 'n' | 'secPerWeek'>): string {
  if (arm.n > 0) {
    return `${formatRate(arm.secPerWeek)} observed · ${arm.n}/${arm.attempts} result${arm.attempts === 1 ? '' : 's'} measured`
  }
  if (arm.attempts > 0) {
    return `tried ${arm.attempts}× · waiting for a later session`
  }
  return 'not tried yet'
}

/** How much current-step evidence the coach has attempted and evaluated. */
export function coachConfidence(
  state: AppState,
): { attempted: number; tried: number; evaluated: number; tested: number } {
  const stats = armStats(state)
  return {
    attempted: stats.reduce((t, s) => t + s.attempts, 0),
    tried: stats.filter((s) => s.attempts > 0).length,
    evaluated: stats.reduce((t, s) => t + s.n, 0),
    tested: stats.filter((s) => s.n > 0).length,
  }
}

// ————————————————————————————— The planner —————————————————————————————

export type DayType = 'push' | 'build' | 'technique' | 'deload' | 'recovery'
export type WarmupLevel = 'short' | 'standard' | 'extended'

export interface CoachDecision {
  text: string
  kind: 'info' | 'good' | 'warn'
  /**
   * Where the line came from.
   *
   * `plateau` lets a screen that already renders the full diagnosis card drop
   * the duplicate bullet. `load-advice` marks lines that prescribe *more*
   * loaded work — they are removed outright on a day the rails have forbidden
   * it, because "add pressing volume" beside "no loaded pressing today" is the
   * plan contradicting itself. `loaded-session` lines only make sense when
   * loaded work happens ("slightly less volume", a warm-up "before loading")
   * and go the same way. `deload`
   * is the scheduled-easy-week note, dropped if a rail turned the day into
   * something else.
   */
  source?: 'plateau' | 'load-advice' | 'loaded-session' | 'deload'
}

export interface CoachLimiter {
  label: string
  evidence: string
  prescription: string
}

export interface CoachPlan {
  /** The skill this plan is for: the skill of the state it was built from. */
  skill: SkillId
  dayType: DayType
  trainingSurface: TrainingSurface
  dayReason: string
  strategy: StrategyId
  strategyReason: string
  setsDelta: number
  targetFactor: number
  /** Working hold on today's plan after its readiness and capacity limits. */
  workingHoldSec: number
  restMainSec: number
  restAccessorySec: number
  warmup: WarmupLevel
  queueUnlockAttempt: boolean
  suggestMaxTest: boolean
  /**
   * The re-test happens inside today's session: one max clean hold at the
   * bar, first in the main work. Set whenever a max test is due and nothing
   * else maximal is queued.
   */
  queueRetest: boolean
  accessoryEmphasis: 'pressing' | 'scapula' | 'balance' | 'core' | 'lockout' | 'none'
  /** Best-supported current bottleneck, if enough history exists to name one. */
  limiter: CoachLimiter | null
  /**
   * Named stall and its diagnosed cause, when the log supports one. Null is
   * the common and good case — it means the athlete is progressing, or that
   * there is not yet enough training to judge either way.
   */
  plateau: PlateauVerdict | null
  /**
   * A recent large gain in capability. Present means volume is deliberately
   * being held rather than added — see the tissue rails in buildPlan.
   */
  capabilityJump: CapabilityJump | null
  volumeFactor: number
  /** Whether loaded upper-body planche work is appropriate today. */
  loadPermission: 'normal' | 'reduced' | 'none'
  /**
   * Whether a maximal effort — a max test or a queued unlock attempt — is
   * appropriate today. Separate from load permission because ordinary work
   * can be fine on a day a maximal attempt is not (low energy, a complaint
   * that keeps recurring, a concern nobody has updated). Every route that
   * starts a test or queues an attempt reads this; none may recreate one.
   */
  challengeAllowed: boolean
  /**
   * After a long logging gap, what the athlete said it was. 'unknown' means
   * not asked or skipped — and stays unknown rather than becoming "rest".
   */
  gap: 'none' | 'trained-elsewhere' | 'break' | 'unknown'
  /**
   * Set on the first loaded session after a long logging gap: nothing maximal,
   * no push day, a factor of at most 1, and a base target no higher than
   * `baseCapSec` (the base last trained at; null when there is none or the
   * athlete kept training elsewhere). The app's own cautious rule.
   */
  gapReturn: { days: number; baseCapSec: number | null } | null
  /**
   * The latest joint report when it was a complaint nobody has updated since.
   * A stale concern is asked about rather than silently forgotten.
   */
  openConcern: ReadinessAnswer | null
  askCheckIn: boolean
  decisions: CoachDecision[]
  signals: Signals
  /**
   * The athlete picked today's session inside their straight-arm rest rule
   * (`PlanContext.insideRest`), and the day was built lighter for it. Absent
   * on every other day.
   */
  insideRest?: { hours: number; ruleHours: number }
}

/** What a request tells the plan beyond the log. */
export interface PlanContext {
  /**
   * A session the athlete picked inside their straight-arm rest rule
   * (`WorkoutRequest.insideRest`): the hours since the family's last hard
   * session, and the rule's own hours.
   */
  insideRest?: { hours: number; ruleHours: number }
}

/**
 * What a specific region changes about today, beyond "rest it".
 *
 * Written per region because the useful advice genuinely differs: an elbow
 * needs time and nothing else, and a lower back changes which "safe" core work
 * is actually safe. Empty strings are deliberate for regions with nothing extra
 * worth saying — padding these out would train athletes to skip them.
 *
 * None of these may read as a diagnosis or a clearance. A different grip
 * changes the wrist's angle; it does not establish why the wrist hurts, and it
 * is not permission to keep loading a painful one.
 */
const REGION_PAIN_NOTE: Partial<Record<BodyRegion, string>> = {
  wrist:
    'Wrist pain: do not keep loading it to finish the session. Parallettes or fists change the wrist angle, which some people find more comfortable later — but they do not diagnose the cause and are not a reason to train through pain. If it is still sore the next day, keeps coming back, or there is swelling, get it checked by a qualified clinician.',
  // Hedged to match the ledger: coaches agree on this almost universally, and
  // there is essentially no literature on it — a 2025 review of tendon-loading
  // studies found one touching the distal biceps against six each for Achilles
  // and patellar. The advice is still worth giving; the certainty is not.
  elbow:
    'Elbow pain is the one most planche coaches take most seriously, and it is the one the research has least to say about — the tissue usually blamed is the biceps tendon near its insertion, which is precisely what straight-arm loading stresses. Treat that as experienced opinion rather than established fact, but the cautious reading costs you days and the other reading can cost months. Rest it rather than testing whether it still hurts.',
  shoulder:
    'Shoulder pain: skip overhead and pressing movement entirely today, including the warm-up arm circles. Pain at the front of the shoulder under a lean is worth a clinician rather than a deload.',
  'lower-back':
    'Your lower back is sore. Leave out hollow holds, arch holds and leg lifts today.',
}

/** How a region reads inside a sentence. */
const REGION_NOUN: Record<BodyRegion, string> = {
  wrist: 'wrist',
  elbow: 'elbow',
  shoulder: 'shoulder',
  'lower-back': 'lower back',
  knee: 'knee',
  hip: 'hip',
  ankle: 'ankle',
  other: 'reported area',
}

const REGION_NIGGLE_NOTE: Partial<Record<BodyRegion, string>> = {
  wrist:
    'For the wrist niggle: keep the lean shallower than usual, and if you have parallettes, a more neutral grip may feel better — a change of angle, not a fix. Stop any set that makes it worse, and if it is still there tomorrow, treat it as pain rather than a niggle.',
  shoulder:
    'For the shoulder: keep the lean conservative and stop any set where the position drifts, rather than pushing to the target.',
  'lower-back':
    'For the lower back: keep the hollow and arch work light today and prioritise a level pelvis over a longer hold.',
}

/** How a placement gap reads as a limiter, before any session exists. */
const GAP_LIMITER_LABEL: Record<'pressing' | 'core' | 'balance', string> = {
  pressing: 'Pressing strength',
  core: 'Body line',
  balance: 'Hand balance',
}

const GAP_LIMITER_PRESCRIPTION: Record<'pressing' | 'core' | 'balance', string> = {
  pressing:
    'Pressing volume is up while the holds stay conservative — your straight-arm work is ahead of the engine behind it.',
  core: 'Hollow and arch work gets the extra sets: a flat line is what separates the next step from this one.',
  balance:
    'Low-fatigue balance practice gets priority. It is the cheapest thing on the list in recovery terms and it is often what makes early holds feel impossible.',
}

/** Clause form, so the strategy sentence reads as one thought. */
const PLATEAU_REASON: Record<PlateauVerdict['cause'], string> = {
  'form-limited': 'the position rather than the strength',
  'under-recovered': 'accumulated fatigue',
  'under-stimulated': 'how little exposure the hold has had',
  monotony: 'a stimulus you have fully adapted to',
  'strength-ceiling': 'pressing strength',
  'skill-ceiling': 'balance and position rather than force',
  'measurement-noise': 'measurement spread rather than your training',
  unclear: 'nothing the log can separate',
}

/** Limiter-chip wording for a plateau that named no other bottleneck. */
const PLATEAU_LABEL_SHORT: Record<PlateauVerdict['cause'], string> = {
  'form-limited': 'Position quality',
  'under-recovered': 'Recovery',
  'under-stimulated': 'Training frequency',
  monotony: 'Stimulus variety',
  'strength-ceiling': 'Pressing strength',
  'skill-ceiling': 'Balance and position',
  'measurement-noise': 'Measurement consistency',
  unclear: 'Unresolved plateau',
}

/** Hard limits. Nothing the planner does is allowed outside these. */
const LIMITS = {
  targetFactor: [0.6, 1.3] as const,
  setsDelta: [-2, 3] as const,
  restMain: [60, 240] as const,
  restAccessory: [30, 150] as const,
  volume: [0.5, 1] as const,
}

const clampTo = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v))

/**
 * Rest prescription that learns from what actually works for this athlete:
 * it starts from their setting, applies the strategy's shape, then leans
 * partway toward the rest they genuinely take on productive days.
 */
function smartRest(state: AppState, restFactor: number, sig: Signals): number {
  const step = STEP_BY_ID[state.stepId]
  let rest = state.settings.restMainSec * restFactor

  const observed = median(
    state.sessions
      .map((s) => observedRestSec(s, step.keyExerciseId, state.settings.stopLatencySec))
      .filter((r): r is number => r !== null)
      .slice(-6),
  )
  if (observed !== null) rest = rest * 0.7 + observed * 0.3

  if ((sig.lastLoadedRpe ?? 0) >= 9) rest *= 1.2
  if (sig.lastCheckIn?.energy === 'tired') rest *= 1.1
  if (sig.mainHitRate !== null && sig.mainHitRate < 0.5) rest *= 1.15

  return Math.round(clampTo(rest, LIMITS.restMain) / 5) * 5
}

/**
 * Days a failed attempt at the bar is given before another is queued.
 *
 * This app's own rule — a design heuristic, not evidence: no source measured
 * how far apart maximal attempts at a hold should sit. It exists because the
 * attempt was re-queued at every rested session: in a simulated season a 30s
 * wall-plank attempt ran in five consecutive sessions, 27–28s each time, and
 * took that session's single maximal effort every time.
 */
export const BAR_ATTEMPT_SPACING_DAYS = 7

/** "earlier today", "yesterday" or "N days ago", for a whole number of calendar days. */
function daysAgoWords(days: number): string {
  return days <= 0 ? 'earlier today' : days === 1 ? 'yesterday' : `${days} days ago`
}

/**
 * The base target after the first-session-back-from-a-gap cap: never above the
 * base the athlete last trained at (`CoachPlan.gapReturn.baseCapSec`).
 */
export function cappedBase(base: number, plan: Pick<CoachPlan, 'gapReturn'>): number {
  const cap = plan.gapReturn?.baseCapSec
  return cap !== null && cap !== undefined ? Math.max(1, Math.min(base, cap)) : base
}

/** Today's working seconds under the same cap: the capped base, scaled by the plan's factor, never above the uncapped answer. */
export function cappedTarget(target: number, cappedBaseSec: number, plan: Pick<CoachPlan, 'gapReturn' | 'targetFactor'>): number {
  if (plan.gapReturn?.baseCapSec == null) return target
  return Math.max(1, Math.min(target, Math.round(cappedBaseSec * plan.targetFactor)))
}

/**
 * The full session plan: bandit choice for stimulus shape, signal-driven
 * adjustments, then safety rails that always get the last word.
 */
export function buildPlan(state: AppState, now = Date.now(), freshCheckIn?: CheckIn, context?: PlanContext): CoachPlan {
  const sig = readSignals(state, now, freshCheckIn)
  const step = STEP_BY_ID[state.stepId]
  const pick = pickStrategy(state)
  const decisions: CoachDecision[] = []
  // The words this plan uses for the skill it is for: "planche" and "pressing"
  // for a planche, "front lever" and "pulling" for a lever. An athlete with
  // several skills is told about "skill work" where the rail is the body's.
  const skillDef = SKILLS[step.skill]
  const holdName = skillDef.holdName
  const strengthWord = skillDef.words.strength
  const severalSkills = activeSkills(state).length > 1
  const loadedWork = severalSkills ? 'skill work' : `${holdName} work`
  const other = sig.otherTraining
  const otherSession = other && other.daysAgo < LONG_GAP_DAYS
    ? ` Your last ${other.kind === 'lifting' ? 'gym workout' : `logged ${sportName(other.kind)}`} was ${daysAgoWords(other.daysAgo)}.`
    : ''

  let strategy = pick.strategy
  let dayType: DayType = 'build'
  let dayReason = 'Build day — steady volume at working intensity.'
  let targetFactor = 1
  let volumeFactor = 1
  let warmup: WarmupLevel = 'standard'
  let queueUnlockAttempt = false
  let accessoryEmphasis: CoachPlan['accessoryEmphasis'] = 'none'
  let limiter: CoachLimiter | null = null
  let loadPermission: CoachPlan['loadPermission'] = 'normal'
  let strategyOverrideReason: string | null = null

  // ——— A long logging gap is not rest ———
  //
  // Ninety days without a log used to read as "90 rest days banked — you're
  // fresh, so today pushes", followed by an unlock attempt anchored on
  // three-month-old results. Silence in the log is not observed rest: it can be
  // a break, an injury, or training the app never saw. The check-in asks which,
  // and an unanswered question stays unknown rather than becoming either.
  //
  // The gap is this skill's own (`gapDays`): the planche trained yesterday says
  // nothing about a front lever left alone for a month, and that lever was
  // handed a re-test and an unlock attempt off 28-day-old logs.
  const gapDays = sig.gapDays
  const longGap = sig.totalSessions > 0 && gapDays >= LONG_GAP_DAYS
  // The check-in's answer is about the whole athlete. When the athlete trained
  // yesterday and only this skill has been away, "trained elsewhere" would
  // excuse exactly the gap that is real, so the cautious reading stands.
  const skillAwayOnly = longGap && sig.restDays < LONG_GAP_DAYS
  const answeredGap = freshCheckIn?.gap
  const gap: CoachPlan['gap'] = !longGap
    ? 'none'
    : answeredGap === 'break' || (answeredGap === 'trained-elsewhere' && !skillAwayOnly)
      ? answeredGap
      : 'unknown'
  const awayWords = skillAwayOnly ? `Your ${holdName} has had no work for ${gapDays} days` : null

  // ——— Recovery state sets the day's character ———
  // Judged on training LOAD, not on whether any session existed: a ten-minute
  // wrist routine yesterday neither blocks a push day nor grants one, and a
  // heavy template session counts even though the bandit never shaped it.
  if (sig.totalSessions === 0) {
    dayType = 'build'
    dayReason = `Baseline session — start controlled so the coach can learn your current capacity.${otherSession}`
  } else if (longGap) {
    dayType = 'build'
    dayReason =
      awayWords
        ? `${awayWords}, though you trained other things since — today re-establishes your current working level rather than testing it: nothing maximal, and no target above the base you last trained at. Everything you earned before still stands.`
        : gap === 'break'
        ? `Back after about ${gapDays} days away — today re-establishes your current working level rather than testing it: nothing maximal, and no target above the base you last trained at. Everything you earned before still stands.`
        : gap === 'trained-elsewhere'
          ? `Nothing logged here for ${gapDays} days, but you kept training elsewhere — an ordinary build session today, with nothing maximal and no unlock attempt queued off results this old.`
          : `Nothing logged for ${gapDays} days. That could be a break or training the app could not see, so today is a build day rather than a push day: nothing maximal, no harder strategy, and no target above the base you last trained at. Old results are not treated as today's capacity.`
  } else if (sig.daysSinceLoaded === 0) {
    dayType = 'technique'
    dayReason = 'Second loaded session today — skill work only. One hard session a day is this app’s ceiling: a design choice, not a measured limit.'
  } else if (sig.readinessLoad !== null && sig.readinessLoad > 1.5) {
    dayType = 'technique'
    dayReason =
      'Your recent training load is running well above your own four-week normal — today is skill practice with light support work, rather than more load stacked on top.'
  } else if (sig.daysSinceLoaded === 1 && sig.lastLoadedWasTest) {
    // A max test is maximal whatever its seconds add up to. Three five-second
    // attempts used to fall below the volume bar and leave the next day
    // claiming nothing hard had been logged.
    dayType = 'technique'
    dayReason = 'Yesterday was a max test — a maximal effort however short it was — so today is skill practice with light support work rather than another push.'
  } else if (sig.daysSinceLoaded === 1 && (sig.lastLoadedRpe ?? 0) >= 9) {
    dayType = 'technique'
    dayReason = 'Your last hard session hit RPE 9+ — today is skill practice with light support work, so fatigue does not stack on fatigue.'
  } else if (sig.daysSinceLoaded >= 2) {
    dayType = 'push'
    const skillHistory = sig.hasLoadedSession
      ? `Your last hard skill session was ${daysAgoWords(sig.daysSinceLoaded)}.`
      : 'Your skill sessions so far have stayed below a hard-training load.'
    dayReason = `${skillHistory}${otherSession} If the warm-up feels steady, work up to today’s harder sets.`
  } else if (sig.readinessLoad !== null && sig.readinessLoad < 0.6 && sig.daysSinceLoaded >= 1) {
    dayType = 'push'
    dayReason = `Your recent skill load has been light.${otherSession} If the warm-up feels steady, work up to today’s harder sets.`
  }
  if (dayType === 'push' && sig.recentHardSport) {
    const sport = sig.recentHardSport
    const when = dayKey(sport.at) === dayKey(now) ? 'earlier today' : 'yesterday'
    dayType = 'build'
    dayReason = `${sport.scheduled ? 'Your schedule shows' : 'You logged'} a hard sport session ${when} (${sportName(sport.kind)}). Keep today’s skill sets at your usual working effort.`
  }

  // ——— Deload is scheduled, not earned ———
  if (sig.deloadActive || (sig.weeksSinceDeload >= 5 && sig.totalSessions >= 12)) {
    dayType = 'deload'
    dayReason = sig.deloadActive
      ? 'Your deload week is active — keep the whole week deliberately light so fatigue can clear.'
      : `${sig.weeksSinceDeload} weeks without an easy week — this one is deliberately light.`
    // Deliberately not "strength lands during recovery". Only two controlled
    // trials of planned deloads exist and neither found a benefit; what is
    // well-established is what athletes *do* (about a week off every five or
    // six). The reduced-dose trial also did not detect a cost in the outcomes
    // it measured — which is not the same as proving there is none, so the
    // copy must not say "costs nothing" either.
    decisions.push({
      text: 'Scheduled easy week. Worth knowing this one is convention rather than proven: the two controlled trials of planned deloads found no performance benefit, and the one that reduced the dose did not detect a cost in what it measured — not proof that there is none. Backing off periodically is what almost every strength athlete does. Volume drops, the movements stay.',
      kind: 'info',
      source: 'deload',
    })
  }

  // ——— Performance-driven target nudges ———
  // Intent is recorded now but only explained once the rails have had their
  // say — otherwise the coach claims to be pushing on a day it scaled back.
  let targetIntent: 'up' | 'down' | 'steady' = 'steady'
  if (sig.noisy) {
    // Chasing noise is how a coach ruins a program. Hold steady instead.
    targetFactor = 1
    decisions.push({
      text: `Your last few holds swung ±${Math.round((sig.variability ?? 0) * 100)}% — that reads as measurement noise, not a trend. Holding targets steady until it settles.`,
      kind: 'warn',
    })
  } else if (sig.mainHitRate !== null && !sig.partialMainDose) {
    // Two sets is thin evidence; four is reasonable. Scale the size of the
    // change to how much data stands behind it rather than reacting fully to
    // a single lucky or unlucky session.
    const confidence = Math.min(1, sig.mainSetCount / 4)
    const step = 0.1 * confidence
    if (sig.mainHitRate >= 0.8) {
      targetFactor = 1 + step
      targetIntent = 'up'
    } else if (sig.mainHitRate < 0.5) {
      targetFactor = 1 - step
      targetIntent = 'down'
    }
  }

  // Form outranks the clock. Seconds bought with bent arms are not progress,
  // they are a slower road and a louder injury risk.
  const FORM_LABEL: Record<string, string> = {
    arms: 'elbows bending',
    scapula: 'losing protraction',
    shrug: 'shoulders shrugging up',
    pike: 'hips riding too high',
    sag: 'hips dropping',
    closed: 'hips not opening enough',
    knees: 'knees bending',
    lean: 'not leaning far enough forward',
    twist: 'twisting — one side sitting higher',
    narrow: 'a straddle that is too narrow',
    hips: 'hips sagging',
    level: 'body not level',
  }
  const LIMITER_BY_ISSUE: Record<
    string,
    {
      label: string
      emphasis: CoachPlan['accessoryEmphasis']
      prescription: string
    }
  > = {
    // Bent-arm pressing used to be the answer here, and it does not teach a
    // lockout. Soft elbows in a straight-arm hold are usually a lean the arms
    // cannot yet hold locked, so the fix is practising the lock at a lean
    // where it holds — coaching consensus, stated as such.
    arms: {
      label: 'Straight-arm strength',
      emphasis: 'lockout',
      prescription:
        'Lockout practice gets the extra work: leans at the deepest lean your elbows stay fully locked in, and every main hold ends the moment the lock goes. Pressing stays in the session, but it is not the fix for a soft elbow.',
    },
    scapula: {
      label: 'Scapular control',
      emphasis: 'scapula',
      prescription: 'Scapular push-ups and controlled leans reinforce pushing the floor away under load.',
    },
    shrug: {
      label: 'Scapular control',
      emphasis: 'scapula',
      prescription: 'Scapular push-ups and controlled leans reinforce a strong, non-shrugged shoulder position.',
    },
    pike: {
      label: 'Body-line strength',
      emphasis: 'core',
      prescription: 'Hollow-body and posterior-chain work target the line that is folding under fatigue.',
    },
    sag: {
      label: 'Body-line strength',
      emphasis: 'core',
      prescription: 'Hollow-body and posterior-chain work target the line that is dropping under fatigue.',
    },
    closed: {
      label: 'Hip opening / compression',
      emphasis: 'core',
      prescription: 'Compression and body-line work target the hip position that is closing under load.',
    },
    knees: {
      label: 'Whole-body tension',
      emphasis: 'core',
      prescription: 'Body-line work reinforces active leg tension without adding more max-effort attempts.',
    },
    hips: {
      label: 'Body-line strength',
      emphasis: 'core',
      prescription: 'Hollow-body and posterior-chain work target the line that is dropping under fatigue.',
    },
    level: {
      label: 'Body-line control',
      emphasis: 'core',
      prescription: 'Body-line work reinforces a level hip and shoulder position.',
    },
    lean: {
      label: 'Forward-lean control',
      emphasis: 'balance',
      prescription: 'Low-fatigue balance and lean practice build confidence over the hands before more load is added.',
    },
    twist: {
      label: 'Symmetry',
      emphasis: 'balance',
      prescription: 'Controlled balance work and weak-side-first practice target the recurring rotation.',
    },
    narrow: {
      label: 'Position control',
      emphasis: 'balance',
      prescription: 'Low-fatigue position practice gets priority over more grinding.',
    },
  }
  // Every other skill names its faults, and what to do about them, in its own
  // terms: a soft elbow under a bar is fixed with negatives and hangs, not
  // with planche leans.
  if (step.skill !== 'planche') {
    for (const [issue, guidance] of Object.entries(SKILLS[step.skill].issues ?? {})) {
      if (!guidance) continue
      FORM_LABEL[issue] = guidance.label
      LIMITER_BY_ISSUE[issue] = {
        label: guidance.limiter,
        emphasis: guidance.emphasis,
        prescription: guidance.prescription,
      }
    }
  }
  let formRepairNeeded = false
  if (sig.formDegrading) {
    targetFactor = Math.min(targetFactor, 0.9)
    targetIntent = 'steady'
    formRepairNeeded = true
    decisions.push({
      text: 'You rated fewer holds clean on your later training days. Today’s shorter holds give you room to finish each set in position.',
      kind: 'warn',
    })
  } else if (sig.formCleanRate !== null && sig.formRatedCount >= 3 && sig.formCleanRate < 0.5) {
    targetFactor = Math.min(targetFactor, 0.9)
    formRepairNeeded = true
    decisions.push({
      text: `Only ${Math.round(sig.formCleanRate * 100)}% of your recent main sets were clean. Easier targets today so the position is the thing you practise.`,
      kind: 'warn',
    })
  }
  const cameraConsensusReliable = sig.cameraAgreementRate === null || sig.cameraAgreementRate >= 0.6
  const cameraBreakdown = cameraConsensusReliable && sig.meanCleanRatio !== null && sig.meanCleanRatio < 0.8
  if (cameraBreakdown && sig.meanCleanRatio !== null) {
    targetFactor = Math.min(targetFactor, 0.9)
    targetIntent = 'steady'
    formRepairNeeded = true
    decisions.push({
      text: `The camera verified only ${Math.round(sig.meanCleanRatio * 100)}% of your recent timed holds as clean. Today's main work stops earlier so good seconds replace survival seconds.`,
      kind: 'warn',
    })
  }
  if (sig.topFormIssue) {
    const label = FORM_LABEL[sig.topFormIssue.issue] ?? sig.topFormIssue.issue
    const guidance = LIMITER_BY_ISSUE[sig.topFormIssue.issue]
    decisions.push({
      text: `Your most common breakdown is ${label} (${sig.topFormIssue.count} of ${sig.topFormIssue.of} reviewed sets). That is the one cue to hold in your head today.`,
      kind: 'info',
    })
    if (guidance) {
      accessoryEmphasis = guidance.emphasis
      limiter = {
        label: guidance.label,
        evidence: `${label} repeated across ${sig.topFormIssue.count} of ${sig.topFormIssue.of} recent reviewed sets.`,
        prescription: guidance.prescription,
      }
    }
  }
  if (formRepairNeeded) {
    strategy = 'technique'
    strategyOverrideReason =
      'recent form evidence says easier, repeatable positions will move you forward faster than another hard exposure.'
    // The day's reason was written before this override, and "today pushes,
    // so the coach can see where your limit actually sits" sat beside a
    // session of easier key holds.
    if (dayType === 'push' || dayType === 'build') {
      dayReason =
        'Form comes first today: the key holds ease off until the position holds clean again, and the strength work around them stays.'
    }
    if (!limiter) {
      limiter = {
        label: 'Hold durability',
        evidence: cameraBreakdown ? 'Recent reviewed recordings show the position breaking before the timer stops.'
          : sig.formDegrading ? 'Your clean ratings were less frequent on later training days.'
          : `You rated ${Math.round((sig.formCleanRate ?? 0) * sig.formRatedCount)} of ${sig.formRatedCount} recent main holds clean.`,
        prescription: 'Shorter, repeatable main holds rebuild clean time before intensity returns.',
      }
    }
  }

  // Reported, not acted on: drift cannot separate an athlete slipping from a
  // moving phone or a tracker that stayed on the wrong feature. Say exactly
  // that so a camera artefact never becomes a coaching accusation.
  if (
    cameraConsensusReliable &&
    sig.meanWobble !== null &&
    sig.meanWobble > 0.05 &&
    sig.cameraSetCount >= 3
  ) {
    decisions.push({
      text: 'The skeleton moved a lot across your recent clips. Scrub the replay: if the dots move with your body, stop the set before the position slides; if they drift off you, secure the phone and improve the lighting. This signal is not changing today\'s target by itself.',
      kind: 'info',
    })
  }

  if (
    sig.cameraAgreementRate !== null &&
    sig.cameraAgreementRate < 0.6 &&
    sig.cameraReviewedCount >= 3
  ) {
    const usable = Math.round(sig.cameraAgreementRate * sig.cameraReviewedCount)
    // Say which way they disagree. The old line blamed the side view and the
    // lighting outright — but on real footage the usual story was the camera
    // seeing bent elbows on holds the athlete felt were locked, and either of
    // them can be the one that is wrong. The replay is the tiebreaker.
    const d = sig.cameraDisagreement
    const leaning = !d
      ? 'mixed'
      : d.cameraStricter >= 2 * Math.max(1, d.athleteStricter)
        ? 'camera'
        : d.athleteStricter >= 2 * Math.max(1, d.cameraStricter)
          ? 'athlete'
          : 'mixed'
    const what = d?.topCameraIssue ? FORM_LABEL[d.topCameraIssue] ?? 'a fault' : 'a fault'
    const opening = `Only ${usable} of ${sig.cameraReviewedCount} reviewed clips matched your own rating`
    decisions.push({
      text:
        leaning === 'camera'
          ? `${opening} — mostly the camera saw ${what} on holds you rated Clean (${d!.cameraStricter} of them). A position can feel right and still be a few degrees off, and the camera can also misread a poor angle: watch one replay with the skeleton on to see which it is. Until you and the camera agree more often, the coach leaves its readings out of today's plan.`
          : leaning === 'athlete'
            ? `${opening} — mostly you rated a hold lower than the camera did (${d!.athleteStricter} of them), which can mean it missed something it cannot see from the side. Your rating stands; the coach leaves the camera's readings out of today's plan until the two agree more often.`
            : `${opening}. Watch a replay with the skeleton on to see whether the feel or the camera is off; until the two agree more often, the coach leaves the camera's readings out of today's plan.`,
      kind: 'info',
    })
  }

  // The quality axis the stopwatch cannot see. Report-only — the clean-ratio
  // caps above already do any acting, so this must never double-punish.
  if (
    cameraConsensusReliable &&
    sig.meanFormScore !== null &&
    sig.formScoreTrend !== null &&
    sig.cameraSetCount >= 4
  ) {
    if (sig.formScoreTrend >= 2.5 && sig.trendPerWeek !== null && sig.trendPerWeek <= 0.2) {
      decisions.push({
        text: `Your camera form score is climbing (~+${Math.round(sig.formScoreTrend)} points/week, now around ${Math.round(sig.meanFormScore)}) while hold times sit flat — the position is consolidating, and seconds usually follow it.`,
        kind: 'good',
      })
    } else if (sig.formScoreTrend <= -2.5) {
      decisions.push({
        text: `Your camera form score has been slipping (~${Math.round(sig.formScoreTrend)} points/week). Give the "fix first" cue on today's filmed sets priority over the stopwatch.`,
        kind: 'warn',
      })
    }
  }

  // Placement coaching: a criterion the camera chronically cannot see says
  // nothing about the athlete — it is a tripod problem with a thirty-second
  // fix, and until it is fixed that check silently stays out of every verdict.
  if (sig.chronicUnseen) {
    const u = sig.chronicUnseen
    // The fix depends on what went missing. Telling someone to move the phone
    // back when the problem is a hood over their ears is advice that cannot
    // work, and they will follow it for weeks before giving up on the check.
    const remedy =
      u.criterion === 'shoulder-to-ear line'
        ? 'That one is usually the head rather than the framing: a hood, long hair or a chin tucked hard into the chest hides the ear the measurement needs. Clear the ear and it comes back.'
        : 'Move the phone further back — or turn it sideways — until everything from hands to feet stays in frame.'
    decisions.push({
      text: `The camera missed your ${u.criterion} in ${u.count} of your last ${u.of} filmed sets, so that check keeps being skipped. ${remedy}`,
      kind: 'info',
    })
  }

  if (sig.lastWasOutlier) {
    decisions.push({
      text: 'Your last best was far outside your usual range — if the setup was different (parallettes vs floor), it is not being trusted as a new baseline.',
      kind: 'warn',
    })
  }

  // ——— Left/right balance on unilateral work ———
  const sided = recentSideCapacity(state, step.id, defaultSurface(state.profile.equipment, state.profile.preferredSurface), now)
  if (sided?.split && !sided.transferred) {
    decisions.push({ text: `Your ${step.name.toLowerCase()} practice on separate visits puts the left at ${fmtHold(sided.left!)} and the right at ${fmtHold(sided.right!)}. The shorter side sets the target for both.`, kind: 'info', source: 'loaded-session' })
  } else if (sided && !sided.paired && !sided.transferred) {
    const missing = sided.left === undefined ? 'left' : 'right'
    decisions.push({ text: `Log the ${missing} side of your ${step.name.toLowerCase()} on the same setup. Both sides count when planning the next shape.`, kind: 'info', source: 'loaded-session' })
  }
  if (sig.owedSide) {
    const hold = EXERCISE_BY_ID_COACH[step.keyExerciseId].name.toLowerCase()
    decisions.push({
      text: `Start on the ${sig.owedSide} for the ${hold} to carry the alternation across visits. Use the same controlled target on both sides.`,
      kind: 'info', source: 'loaded-session',
    })
  } else if (sig.sideGap) {
    const g = sig.sideGap
    const hold = EXERCISE_BY_ID_COACH[g.exerciseId].name.toLowerCase()
    if (!limiter) {
      limiter = {
        label: `${g.weakSide[0].toUpperCase()}${g.weakSide.slice(1)}-side strength`,
        evidence: `Recent ${hold} holds were shorter on the ${g.weakSide} side.`,
        prescription: `Start the ${hold} on the ${g.weakSide} and use the same target for both sides.`,
      }
    }
    decisions.push({
      text: `On the ${hold}, your recent ${g.weakSide} holds were shorter (${Math.round(g.weakMean)}s vs ${Math.round(g.strongMean)}s). Start on the ${g.weakSide} and aim for the same controlled time on both sides.`,
      kind: 'info', source: 'loaded-session',
    })
  }

  // ——— Accessory work informs the main work ———
  if (sig.pressingLags && accessoryEmphasis === 'none') {
    accessoryEmphasis = 'pressing'
    limiter ??= {
      label: `${strengthWord.charAt(0).toUpperCase()}${strengthWord.slice(1)} strength`,
      evidence: `The key hold and repeated ${strengthWord} work have both flattened.`,
      prescription:
        step.skill === 'planche'
          ? 'Planche-specific pressing volume increases while max attempts stay controlled.'
          : `${strengthWord.charAt(0).toUpperCase()}${strengthWord.slice(1)} volume for the ${holdName} increases while max attempts stay controlled.`,
    }
    decisions.push({
      text: `Your holds and your ${strengthWord} numbers have both flattened — adding ${strengthWord} volume, a common coaching response when both stall rather than a proven fix.`,
      kind: 'info',
      source: 'load-advice',
    })
  } else if (
    sig.accessoryTrend === 'up' &&
    sig.trendPerWeek !== null &&
    sig.trendPerWeek <= 0.1 &&
    accessoryEmphasis === 'none'
  ) {
    // Never override a form-driven emphasis — the plan text would then say
    // one thing while the session did another. A hold with no trend yet (the
    // day after an unlock) is unknown, not flat.
    accessoryEmphasis = 'balance'
    limiter ??= {
      label: 'Skill transfer',
      evidence: 'Pressing is improving while the key hold is flat.',
      prescription: 'Low-fatigue balance and position practice gets the extra work.',
    }
    decisions.push({
      text: 'Pressing strength is climbing but the hold is not — that points at balance and position, so skill work is up today.',
      kind: 'info',
      source: 'load-advice',
    })
  }

  // ——— The placement interview steers the first weeks ———
  //
  // A brand-new athlete has no logged form issues and no accessory trend, so
  // every signal-driven emphasis above stays silent and they get the generic
  // block. But they did tell us what was weak during placement, and that is
  // real information going unused. It only applies while history is thin —
  // once there are sessions to read, measured evidence outranks a self-report
  // from week one.
  if (accessoryEmphasis === 'none' && sig.totalSessions < 6 && state.assessment?.gapIds.length) {
    const fromGaps = emphasisFromGaps(state.assessment.gapIds)
    if (fromGaps !== 'none') {
      accessoryEmphasis = fromGaps
      limiter ??= {
        label: GAP_LIMITER_LABEL[fromGaps],
        evidence: 'From your placement answers — not yet from logged sessions.',
        prescription: GAP_LIMITER_PRESCRIPTION[fromGaps],
      }
    }
  }

  // ——— Warm-up adherence and readiness ———
  if (sig.skippedLastWarmup || sig.warmupRate < 0.7) {
    warmup = 'extended'
    decisions.push({
      text: 'Warm-ups have been getting skipped. Today includes the full one so wrists, elbows and shoulders are prepared before loading.',
      kind: 'warn',
      source: 'loaded-session',
    })
  } else if (sig.totalSessions > 0 && sig.restDays >= 4) {
    warmup = 'extended'
    decisions.push({ text: `Your last logged workout was ${daysAgoWords(sig.restDays)}. Take a longer warm-up before heavy sets.`, kind: 'info' })
  } else if (dayType === 'technique' && sig.lastCheckIn?.joints === 'good') {
    warmup = 'short'
  }

  // ——— Opportunities ———
  const best = qualifyingProgress(state, state.stepId).value
  if (
    dayType === 'push' &&
    best >= step.unlockSec * 0.85 &&
    // Short of the bar — or at it, on a step that asks to see it on a second day.
    !barMet(state, state.stepId) &&
    !sig.noisy &&
    !formRepairNeeded
  ) {
    // Announced only once the rails have run (below): a pain, low-energy or
    // complaint day cancels the attempt, and the sentence used to survive it.
    queueUnlockAttempt = true
  }
  // Not on the first session back from a long gap: re-establishing working
  // evidence comes before a maximal test, and old numbers are not today's.
  //
  // Noise is applied last, and only to the standalone suggestion: the
  // in-session re-test is how scatter gets settled. Blocking it too locked an
  // athlete whose only measurements were scattered into "noisy" for good —
  // nothing new could be measured, so nothing could change.
  //
  // Fresh means this skill rested, not the body: a day since its own work or
  // hard work of its family (`skillRestDays`). Read from any session, a front
  // lever that always followed a planche day was never re-tested at all.
  let suggestMaxTest =
    (sig.daysSinceMaxTest === null ? sig.totalSessions >= 8 : sig.daysSinceMaxTest >= 21) &&
    sig.skillRestDays >= 2 &&
    !longGap &&
    dayType !== 'deload' &&
    !formRepairNeeded
  let plateauAskedMaxTest = false

  // ——— A named stall, and the one change it argues for ———
  //
  // Applied before the safety rails on purpose: a plateau prescription is a
  // training opinion, and a sore elbow outranks every training opinion. The
  // rails below still get the last word on strategy, day type and load.
  const plateau = diagnosePlateau(state, sig, now)
  if (plateau) {
    if (plateau.suggestStrategy && !formRepairNeeded) {
      strategy = plateau.suggestStrategy
      strategyOverrideReason = `your hold has been ${
        plateau.status === 'regressing' ? 'slipping' : 'flat'
      } and the evidence points at ${PLATEAU_REASON[plateau.cause]}.`
    }
    if (plateau.suggestDeload) {
      dayType = 'deload'
      dayReason = `Deload — ${plateau.weeksFlat} weeks flat with recovery debt behind it, so today backs off on purpose.`
    }
    // A plateau can *ask* for a re-test, but it does not get to bypass the
    // preconditions the suggestion already had. A max test on a day with no
    // rest behind it measures fatigue, and overriding the gate produced a plan
    // that said "your holds swung ±32%, this is measurement noise" and "you
    // are fresh and your numbers are steady" in the same breath. The later
    // rails still clear this flag on pain, elbow and persistent-complaint
    // days, so this is the floor rather than the last word.
    if (plateau.suggestMaxTest && dayType !== 'deload' && !formRepairNeeded && sig.skillRestDays >= 2) {
      suggestMaxTest = true
      plateauAskedMaxTest = true
    }
    // A stall is not the moment to also chase an unlock attempt.
    if (plateau.cause !== 'measurement-noise') queueUnlockAttempt = false
    limiter ??= {
      label: PLATEAU_LABEL_SHORT[plateau.cause],
      evidence: plateau.evidence,
      prescription: plateau.intervention,
    }
  }

  // ——————————————— SAFETY RAILS — these always win ———————————————
  const joints = sig.lastCheckIn?.joints
  const checkInAge = sig.daysSinceCheckIn
  const checkInFresh = checkInAge !== null && checkInAge <= 7

  const painRegions = sig.lastCheckIn?.regions ?? []
  const fromSetup = sig.lastCheckIn?.source === 'onboarding'
  const profileAge = state.profile.birthYear ? new Date(now).getFullYear() - state.profile.birthYear : null
  // The youth rule the whole app uses (`conservative`: only the birth year is
  // known, so a year difference of 18 may still be a 17-year-old, and an
  // unknown age is treated as young). The note is worded as a condition.
  const youth = conservative(state.profile, now)
  const youthNote =
    youth
      ? ' If you are under 18, tell a parent, guardian or coach as well.'
      : ''
  if (checkInFresh && joints === 'pain') {
    dayType = 'recovery'
    dayReason = fromSetup
      ? `At setup you said a plain push-up position hurts your wrists, so loaded ${loadedWork} is off until a check-in says otherwise. Use only pain-free recovery movement.`
      : `You reported joint pain — loaded ${loadedWork} is off today. Use only pain-free recovery movement.`
    strategy = 'technique'
    targetFactor = 0.6
    volumeFactor = 0.5
    loadPermission = 'none'
    queueUnlockAttempt = false
    suggestMaxTest = false
    // Proportionate escalation rather than a diagnosis: next-day pain or
    // swelling in a wrist or elbow is the point where professional guidance
    // says to get it looked at, and that is what this says.
    decisions.push({
      text: `Joint pain reported — no loaded ${holdName}, ${strengthWord} or wrist work today. Stop any movement that reproduces it. If it is still there the next day, keeps coming back, or there is swelling, get it checked by a qualified clinician; severe pain, numbness or a joint you cannot use normally needs prompt care.${youthNote}`,
      kind: 'warn',
    })
    for (const region of painRegions) {
      const note = REGION_PAIN_NOTE[region]
      if (note) decisions.push({ text: note, kind: 'warn' })
    }
  } else if (checkInFresh && joints === 'niggle') {
    if (strategy === 'intensity') strategy = 'balanced'
    targetFactor = Math.min(targetFactor, 1)
    volumeFactor = Math.min(volumeFactor, 0.85)
    warmup = 'extended'
    loadPermission = 'reduced'
    queueUnlockAttempt = false
    // "No max-intensity work" was said here while a max-test suggestion could
    // survive from earlier in the plan — the plan arguing with itself again.
    suggestMaxTest = false
    // And while the day itself was still called a push day: "you're fresh, so
    // today pushes" one line above "no max-intensity work today".
    if (dayType === 'push') {
      dayType = 'build'
      dayReason = 'You flagged a niggle, so today builds rather than pushes: ordinary work, nothing maximal, a longer warm-up.'
    }
    decisions.push({
      text: 'You flagged a niggle — no max-intensity work today, longer warm-up, slightly less volume.',
      kind: 'warn',
      source: 'loaded-session',
    })
    for (const region of painRegions) {
      const note = REGION_NIGGLE_NOTE[region]
      if (note) decisions.push({ text: note, kind: 'warn' })
    }
    // An elbow is the one niggle that should stop straight-arm loading rather
    // than merely reduce it. The tissue that complains here is the biceps
    // tendon at its insertion, it is slow to settle, and a planche is the most
    // provocative thing an athlete could offer it.
    if (painRegions.includes('elbow')) {
      loadPermission = 'none'
      dayType = 'recovery'
      // Hedged like the elbow pain note: near-unanimous among coaches,
      // almost unstudied. There is no elbow niggle note, so this line is the
      // only place an athlete reads the reasoning.
      dayReason =
        'You flagged an elbow. Straight-arm loading is off today. Coaches treat the elbow as the one complaint not to train through — experienced opinion rather than established fact, but the cautious reading costs you days and the other can cost months.'
      volumeFactor = Math.min(volumeFactor, 0.5)
      suggestMaxTest = false
    }
  }

  // ——— A complaint that is not settling outranks today's answer ———
  //
  // The best-supported rule available for loading irritated tissue is not
  // about any single session: it is that pain must not build week on week. An
  // athlete who reports the same elbow on most of their recent check-ins and
  // keeps training is following the exact path that turns a fortnight off into
  // a season off — and every per-session rail above will keep letting them
  // through, because on any given day it is only a niggle.
  const persistent = sig.persistentComplaint
  if (persistent && persistent.region !== 'other') {
    const label = REGION_NOUN[persistent.region]
    if (persistent.worsening || persistent.region === 'elbow') {
      loadPermission = 'none'
      dayType = 'recovery'
      strategy = 'technique'
      queueUnlockAttempt = false
      suggestMaxTest = false
      dayReason = `Your ${label} has been flagged in ${persistent.count} of your last ${persistent.of} check-ins${
        persistent.worsening ? ' and is getting worse, not better' : ''
      }. Loaded work is off until it settles.`
    } else {
      volumeFactor = Math.min(volumeFactor, 0.7)
      loadPermission = loadPermission === 'normal' ? 'reduced' : loadPermission
      queueUnlockAttempt = false
      // The non-escalating branch used to trim volume and nothing else, which
      // left the rest of the plan free to contradict it: an athlete told "the
      // current dose is more than it is tolerating" could be handed a push
      // day, a target increase and a max-test suggestion in the same breath.
      // A max test is the single most provocative thing you can offer tissue
      // that is already complaining.
      suggestMaxTest = false
      targetFactor = Math.min(targetFactor, 1)
      if (dayType === 'push') {
        dayType = 'build'
        dayReason = `You are fresh, but your ${label} has come up in ${persistent.count} of your last ${persistent.of} check-ins — so today builds rather than pushes.`
      }
      if (strategy === 'intensity') strategy = 'balanced'
    }
    decisions.push({
      text: `Your ${label} has come up in ${persistent.count} of your last ${persistent.of} check-ins${
        persistent.worsening ? ', and more of those were pain rather than a niggle than at the start' : ''
      }. A single sore day is normal; the same area not settling across weeks is the signal that the current dose is more than it is tolerating. A rule borrowed from supervised tendon rehabilitation (studied in knees and ankles, not wrists or elbows): discomfort should stay mild during and just after training, be back to normal by the next morning, and not build week on week. Yours is not doing that. ${
        persistent.worsening
          ? 'Please get it looked at by a clinician rather than working around it.'
          : 'Back the load off until it does, or get it looked at.'
      }`,
      kind: 'warn',
    })
  }

  // ——— A complaint nobody has updated is still a complaint ———
  //
  // The fresh-answer rails above only look back a week, so an unresolved pain
  // report used to lapse silently on day eight — and skipping the check-in was
  // enough to make it disappear. It is not a lockout: one check-in resolves it.
  // Until then the coach asks, and a reported *pain* keeps the day reduced and
  // free of maximal attempts.
  const openConcern = sig.lastCheckIn && sig.lastCheckIn.joints !== 'good' ? sig.lastCheckIn : null
  const staleConcern = openConcern !== null && !checkInFresh
  if (staleConcern && openConcern) {
    const where = (openConcern.regions ?? []).filter((r) => r !== 'other').map((r) => REGION_NOUN[r])
    const what = `${where.length ? `${where.join(' and ')} ` : ''}${openConcern.joints === 'pain' ? 'pain' : 'niggle'}`
    if (openConcern.joints === 'pain') {
      loadPermission = loadPermission === 'normal' ? 'reduced' : loadPermission
      volumeFactor = Math.min(volumeFactor, 0.85)
      targetFactor = Math.min(targetFactor, 1)
      queueUnlockAttempt = false
      suggestMaxTest = false
      if (dayType === 'push') {
        dayType = 'build'
        dayReason = `Your last report was ${what}, and nothing since has said how it is now — so today builds rather than pushes until a check-in updates it.`
      }
    }
    decisions.push({
      text: `Your last joint report (${checkInAge} days ago) was ${what}, and it has not been updated since. The check-in asks how it is now${
        openConcern.joints === 'pain' ? '; until then today stays reduced, with no maximal attempts' : ''
      }.`,
      kind: openConcern.joints === 'pain' ? 'warn' : 'info',
    })
  }

  // ——— The first loaded session after pain steps back on purpose ———
  //
  // "All good" at the check-in after a pain report used to hand back an
  // ordinary day at once: a push day, a max test and the minimum dose, under
  // "Everything looks steady". The answer says the joint is quiet at rest, not
  // that it has been loaded since. This is the app's cautious rule, not a
  // fact about tissue — nothing in the ledger says how a first session back
  // should be dosed — and the copy says so. It lasts one loaded session: the
  // signal clears as soon as one is logged. A day that is already off loading
  // (a complaint that keeps coming back) is left to the rail that made it so.
  const firstSessionBack = sig.returningFromPain !== null && loadPermission !== 'none'
  if (firstSessionBack && sig.returningFromPain) {
    volumeFactor = Math.min(volumeFactor, 0.85)
    targetFactor = Math.min(targetFactor, 1)
    queueUnlockAttempt = false
    suggestMaxTest = false
    if (strategy === 'intensity') strategy = 'balanced'
    const buildDay = dayType === 'push' || dayType === 'build'
    if (buildDay) {
      dayType = 'build'
      dayReason = 'Build day — your first session back after a pain report, so nothing maximal today.'
    }
    decisions.push({
      text: `First session back after the pain you reported ${daysAgoWords(sig.returningFromPain.daysSincePain)}: ${
        buildDay ? 'a build day with nothing maximal and a little less volume' : 'nothing maximal and a little less volume, on top of today’s lighter day'
      }. That is this app’s cautious rule, not a fact about your joint. If it stays quiet through this one, the next session is back to normal.`,
      kind: 'warn',
      // It describes loaded work, so a day the rails take loading off drops it.
      source: 'loaded-session',
    })
  }

  // ——— A pick inside the athlete's own rest rule is built lighter ———
  //
  // A session the athlete chooses still outranks the plan, so it is built. But
  // a planche day picked 22 hours after a hard planche session came out as
  // High volume, eight sets of five seconds against six the day before: the
  // screen knew the pick sat inside the rule and the plan did not. Handled
  // like the first session back after pain — a build day at most, nothing
  // above the base target, a little less volume, nothing maximal — and a
  // strategy that adds sets or chases harder holds waits for a day outside
  // the rule. The hours are the athlete's own setting; spacing hard
  // straight-arm sessions is coaching convention, not a measured interval,
  // and the line says both.
  const restNote = context?.insideRest
  const insideRest =
    restNote &&
    Number.isFinite(restNote.hours) &&
    Number.isFinite(restNote.ruleHours) &&
    restNote.hours >= 0 &&
    restNote.hours < restNote.ruleHours
      ? { hours: Math.round(restNote.hours), ruleHours: Math.round(restNote.ruleHours) }
      : undefined
  const pickedInsideRest = insideRest !== undefined && loadPermission !== 'none'
  if (pickedInsideRest && insideRest) {
    volumeFactor = Math.min(volumeFactor, 0.85)
    targetFactor = Math.min(targetFactor, 1)
    queueUnlockAttempt = false
    suggestMaxTest = false
    // More sets, shorter rests or harder holds: each is the opposite of lighter.
    if (strategy === 'intensity' || strategy === 'volume' || strategy === 'density') strategy = 'balanced'
    const buildDay = dayType === 'push' || dayType === 'build'
    if (buildDay) {
      dayType = 'build'
      dayReason = `Build day — your pick comes ${insideRest.hours} h after a hard session that shares this skill's recovery, inside your ${insideRest.ruleHours} h rest rule, so nothing maximal today.`
    }
    decisions.push({
      text: `Your pick sits inside your ${insideRest.ruleHours} h rest rule: the last hard session that shares this skill's recovery was ${insideRest.hours} h ago. It is your call, so the session stays — built as ${
        buildDay ? 'a build day' : 'today’s lighter day'
      } with nothing maximal, a little less volume and no target above your base. The rule is your own setting, and spacing hard straight-arm sessions is a coaching convention rather than a measured interval.`,
      kind: 'warn',
      // It describes loaded work, so a day the rails take loading off drops it.
      source: 'loaded-session',
    })
  }

  // ——— The first loaded session after a long gap is a step back ———
  //
  // `longGap` once changed only the day's name and its copy: a 22-day gap came
  // back as "an ordinary session rather than a push day, and old results are
  // not treated as today's capacity" beside the high-intensity strategy, a
  // target that rose from 5s to 6s and the attempts. Modelled on the return
  // from pain: never a push day, nothing above the base the athlete last
  // trained at, no strategy that lengthens holds, nothing maximal. It lasts
  // one loaded session — the gap closes as soon as one is logged. The app's
  // own cautious rule: no source measured how long a layoff erodes a hold, so
  // the copy says so. An athlete who says they trained elsewhere keeps their
  // base (they were not away), but still gets no maximal effort off old logs.
  const gapReturn = longGap && loadPermission !== 'none'
  let gapBaseCapSec: number | null = null
  if (gapReturn) {
    targetFactor = Math.min(targetFactor, 1)
    queueUnlockAttempt = false
    suggestMaxTest = false
    if (strategy === 'intensity') strategy = 'balanced'
    if (dayType === 'push') dayType = 'build'
    if (gap !== 'trained-elsewhere') {
      const lastBase = [...state.sessions]
        .reverse()
        .find((s) => s.stepId === state.stepId && s.workoutKind === 'auto' && s.baseTargetSec !== undefined && s.baseTargetSec > 0)
      gapBaseCapSec = lastBase?.baseTargetSec ?? null
    }
    decisions.push({
      text: `First session back after ${gapDays} days without ${skillAwayOnly ? `any ${holdName} work` : 'a log'}: a build day with nothing maximal, no strategy that lengthens holds${
        gapBaseCapSec !== null ? `, and a base target no higher than the ${gapBaseCapSec}s you last trained at` : ''
      }. That is this app’s cautious rule — no source measured how long a layoff erodes a hold. If this session goes well, the next one is back to normal.`,
      kind: 'warn',
      source: 'loaded-session',
    })
  }

  // ——— Low energy: ordinary work, no maximal effort ———
  //
  // Tired used to trim volume and nothing else, so a tired athlete who had
  // started a max test was rerouted to a session that still queued an unlock
  // attempt — and still explained itself as "you're fresh, so today pushes".
  const tiredToday = checkInFresh && sig.lastCheckIn?.energy === 'tired'
  if (tiredToday) {
    volumeFactor = Math.min(volumeFactor, 0.85)
    targetFactor = Math.min(targetFactor, 1)
    queueUnlockAttempt = false
    suggestMaxTest = false
    if (dayType === 'push') {
      dayType = 'build'
      dayReason = 'You reported low energy, so today builds rather than pushes — ordinary sets, no maximal attempt.'
    }
    decisions.push({ text: 'You reported low energy, so today has fewer working sets. Leave maximal attempts for another day.', kind: 'info', source: 'loaded-session' })
  }

  // ——— Back after a break ———
  if (gap === 'break') {
    targetFactor = Math.min(targetFactor, 0.85)
    volumeFactor = Math.min(volumeFactor, 0.85)
    decisions.push({
      text: 'Coming back from a break: targets sit a little under your last numbers so the first sessions measure where you are now. No catch-up work, and no max test until you have a couple of sessions back under you.',
      kind: 'info',
      source: 'loaded-session',
    })
  } else if (gap === 'unknown') {
    decisions.push({
      text: `Your targets come from sessions ${gapDays} days ago. Treat the first sets as a check of where you are today rather than a promise of the old numbers.`,
      kind: 'info',
      source: 'loaded-session',
    })
  }

  if (dayType === 'technique') {
    strategy = 'technique'
    targetFactor = Math.min(targetFactor, 0.8)
  }
  if (dayType === 'deload') {
    strategy = 'technique'
    targetFactor = Math.min(targetFactor, 0.7)
    volumeFactor = Math.min(volumeFactor, 0.6)
    queueUnlockAttempt = false
  }
  if (dayType === 'recovery') {
    strategy = 'technique'
    queueUnlockAttempt = false
  }

  // ——— Tissue rails: applied last, where dayType is final ———
  //
  // These read the *load* rather than the athlete's report, so they belong
  // after the check-in rails: on a pain or deload day the volume is already
  // lower than anything they would ask for, and saying "volume stays where it
  // is" next to "no loaded work today" would be two answers to one question.
  const loadedDay = dayType !== 'deload' && dayType !== 'recovery'

  // The one place "you got stronger" means "add nothing".
  //
  // A fast jump in what you can hold is mostly a jump in *neural* drive and
  // skill: in the one study that measured all three monthly, strength rose
  // nearly 30% by month two while muscle cross-section and tendon stiffness
  // were both still unchanged. So the capacity of the tissue has not moved as
  // far as the stopwatch suggests, and this is precisely the moment an app
  // would normally reward the athlete with more work.
  //
  // Note this is deliberately *not* the popular "tendons lag muscle by two
  // months" claim, which the same time-course data does not support — on
  // detraining, muscle size decayed sooner than tendon did. The defensible
  // version is narrower: early gains outrun tissue change, so hold the dose.
  // It caps volume, not difficulty — an earned target rise still stands.
  // Through noise there is no jump to hold for: the same gate as the
  // forecast and the breakthrough card (readCapabilityJump).
  const capabilityJump = readCapabilityJump(state, state.stepId, now, sig)
  if (capabilityJump && loadedDay) {
    volumeFactor = Math.min(volumeFactor, 0.85)
    decisions.push({
      // What was measured, and no more: early gains are largely neural. Not
      // that some tissue "has not caught up" — that is the tendon-lag story
      // the research ledger rejects.
      text: `Your verified hold has gone from about ${capabilityJump.fromSec}s before the last two weeks to ${capabilityJump.toSec}s within them, so volume holds steady rather than rising to match. Early strength gains are largely neural — the nervous system learning the position: in a study that measured it month by month, strength climbed by about a third while muscle size and tendon stiffness had not measurably changed. Holding the volume is this app's reasoning from that finding, not a tested rule.`,
      kind: 'info',
    })
  }

  const ramp = readLoadRamp(state, now)
  // Never tell someone training barely once a week that they are ramping too
  // fast. Their baseline is so small that a single normal session clears the
  // threshold, and the plateau diagnosis is simultaneously telling them the
  // problem is too little exposure — two opposite instructions in one plan.
  const enoughVolumeToRamp = sig.sessionsPerWeek >= 2
  if (ramp?.rampingFast && loadedDay && enoughVolumeToRamp) {
    volumeFactor = Math.min(volumeFactor, 0.85)
    // Rounded, a ratio just past the limit read "120% … above the 120% this app allows".
    const rampPct = Math.round(ramp.ratio * 100)
    const limitPct = Math.round(MAX_WEEKLY_LOAD_RAMP * 100)
    decisions.push({
      text: `Last week's ${severalSkills ? 'skill-hold' : step.skill === 'planche' ? 'planche-specific' : holdName} load was ${rampPct > limitPct ? `${rampPct}%` : `just over ${limitPct}%`} of your typical week over the month before — above the ${limitPct}% this app allows. That limit is a cautious design choice, not a proven safety threshold — the 10%-a-week rule it resembles did not reduce injuries in its trial. Today is trimmed to bring it back in line. Load here is weighted by how hard each position is, so a long easy lean does not count the same as a short advanced tuck.`,
      kind: 'warn',
    })
  }

  // ——— The plateau, said only once the rails have decided today ———
  //
  // A plateau prescription is a training opinion and the rails outrank it, so
  // the sentence has to be written after they have run. The failure this
  // avoids was visible in the app: an athlete with a recurring elbow was told
  // "loaded work is off until it settles" and, two lines later, "two or three
  // sessions a week will move this number more than anything else" — the plan
  // arguing with itself about whether to train at all.
  if (plateau) {
    const stalled = `${
      plateau.status === 'regressing' ? 'Your key hold has been going backwards' : 'Your key hold has been flat'
    } for about ${plateau.weeksFlat} week${plateau.weeksFlat === 1 ? '' : 's'}. ${plateau.evidence}`
    decisions.push({
      source: 'plateau',
      kind: plateau.cause === 'measurement-noise' ? 'info' : 'warn',
      text:
        loadPermission === 'none'
          ? `${stalled} That is worth fixing, but not today — what you reported comes first, and the plan returns to it once you are training loaded again.`
          : dayType === 'deload' && !plateau.suggestDeload
            ? // A scheduled easy week beside "keep training normally" (or
              // "targets stay where they are") is two instructions at once.
              `${stalled} This is a scheduled easy week, so nothing changes for the plateau until it is done — then it is read again from fresh sessions.`
            : `${stalled} ${plateau.intervention}`,
    })
  }

  // ——— Frequency: the cheapest extra practice there is ———
  //
  // Once a week leaves most of the week's possible practice on the table.
  // With total work equal, how often it is split has made little measured
  // difference (ledger §3) — the gain from a second session is the extra
  // work, and a short one keeps the key holds. Said only when the log shows
  // it for long enough to be a habit, not a busy week, and never beside a
  // plateau verdict that already says it or a day with no loaded work.
  const firstAt = state.sessions.length ? Math.min(...state.sessions.map((s) => s.startedAt)) : now
  const trainedWeeks = (now - firstAt) / (7 * DAY)
  if (
    trainedWeeks >= 3 &&
    sig.sessionsPerWeek < 1.75 &&
    sig.totalSessions >= 3 &&
    loadPermission !== 'none' &&
    plateau?.cause !== 'under-stimulated'
  ) {
    decisions.push({
      text: `You have averaged ${sig.sessionsPerWeek.toFixed(1)} sessions a week lately. A second, shorter session is the cheapest extra practice of the position you can get — the 20-minute version keeps the key holds and the push-up version. With total work equal, how it is split matters little; the gain is the extra work.`,
      kind: 'info',
      source: 'load-advice',
    })
  }

  // Progress that came from the shape rather than the strength.
  const drift = readDifficultyDrift(state, state.stepId, now)
  if (drift && drift.deltaPct < 0) {
    decisions.push({
      text: `Your recent holds on this step are being performed in a measurably easier position than they were a few weeks ago — the hips have drifted about ${Math.round(
        Math.abs(drift.deltaPct) * 100,
      )}% toward the next-easiest shape. A longer time in an easier position is not the same as getting stronger, so it is worth checking the side-on replay against the position checklist before trusting the trend.`,
      kind: 'warn',
    })
  }

  if (gapReturn && strategy === 'intensity') strategy = 'balanced'
  if (sig.partialMainDose && loadPermission !== 'none') {
    const { completed, planned } = sig.partialMainDose
    if (completed / planned < 0.8) {
      if (strategy === 'volume' || strategy === 'intensity' || strategy === 'density') {
        strategy = 'balanced'
        strategyOverrideReason = 'your last workout ended before most of its planned practice was established'
      }
      if (dayType === 'push') {
        dayType = 'build'
        dayReason = 'Build day with a repeatable dose after a partial workout.'
      }
      volumeFactor = Math.min(volumeFactor, 1)
      targetFactor = Math.min(targetFactor, 1)
      queueUnlockAttempt = false
      suggestMaxTest = false
    }
    decisions.push({ text: `You logged ${completed} of ${planned} planned ${holdName} working rounds last time. Only the rounds you performed inform your targets.`, kind: 'info' })
  }
  const shape = STRATEGY_BY_ID[strategy]
  // The first session back after pain never asks for more than the base
  // target, whatever shape the strategy has: the rail above capped the day's
  // factor, and a strategy that lengthens holds must not undo that here. Nor
  // does a pick inside the rest rule.
  const finalTarget = clampTo(
    firstSessionBack || pickedInsideRest || gapReturn ? Math.min(1, targetFactor * shape.targetFactor) : targetFactor * shape.targetFactor,
    LIMITS.targetFactor,
  )

  // Explain the target only in terms of what actually happened to it — in the
  // whole seconds the session shows. From the factor alone it said "nudging
  // the target up 7%" beside the same 5s: at that length 7% is a third of a
  // second, and rounding took it.
  const today = workingTarget(state, state.stepId, finalTarget, now)
  // The first session back from a gap is built under the base cap, so the
  // seconds quoted here are the capped ones.
  const gapCap = gapReturn ? { gapReturn: { days: gapDays, baseCapSec: gapBaseCapSec } } : { gapReturn: null }
  const todaySec = cappedTarget(today.sec, cappedBase(adaptiveTarget(state, state.stepId, now), gapCap), { ...gapCap, targetFactor: finalTarget })
  const lastSec = sig.lastWorkingTarget
  // A rise this size is a measurement, not the nudge: weeks of holds stopped
  // at the call, then a max clean hold or a hold taken past its target. "You
  // hit nearly every set" was the reason given for 5s → 14s.
  const keyPoints = learningSeries(
    state,
    state.stepId,
    defaultSurface(state.profile.equipment, state.profile.preferredSurface),
    now,
  ).points
  const lastMeasured = [...keyPoints].reverse().find((p) => p.cappedAt === undefined)
  // Only on the first plan after it: once a working target has been set from
  // the measurement, a later rise is the day's approach or an easy day ending
  // — the line once credited a five-session-old re-test with 5s → 10s that was
  // a deload ending into an intensity day.
  const measuredLift =
    !sig.noisy &&
    lastSec !== null &&
    sig.lastWorkingTargetAt !== null &&
    lastMeasured !== undefined &&
    lastMeasured.at >= sig.lastWorkingTargetAt &&
    todaySec >= lastSec + 2 &&
    lastMeasured.value >= lastSec * 1.5
  if (measuredLift && targetIntent !== 'down') {
    decisions.push({
      text: `Your ${Math.round(lastMeasured.value * 10) / 10}s hold measured you well past your ${lastSec}s working target, so the target moves ${lastSec}s → ${todaySec}s.`,
      kind: 'good',
    })
  } else if (targetIntent === 'up' && targetFactor > 1.02) {
    decisions.push({
      text:
        lastSec === null || todaySec > lastSec
          ? `You hit nearly every set last time — the working target ${
              lastSec === null ? `is ${todaySec}s` : `moves ${lastSec}s → ${todaySec}s`
            }.`
          : today.heldByCapacity
            ? // Every set stopped at its call, so the longest hold on record is
              // the last target — and a target never goes past that.
              youth ? `You hit nearly every set last time. Keep the ${todaySec}s target and come down with time in reserve. Your target calls show consistent practice.`
                : `You hit nearly every set last time. The target stays ${todaySec}s: it never goes past the longest hold on record, and every set stopped at the call — your next max clean hold is what lifts it.`
            : shape.targetFactor < 1
              ? `You hit nearly every set last time. ${shape.name} works at an easier hold on purpose, so today's is ${todaySec}s.`
              : todaySec === lastSec
                ? `You hit nearly every set last time. At ${lastSec}s the step up is under a second, so the target stays ${todaySec}s until your hold is next measured.`
                : `You hit nearly every set last time; today's working target is ${todaySec}s.`,
      kind: 'good',
    })
  } else if (targetIntent === 'up' && targetFactor <= 1.02) {
    decisions.push({
      text: 'You earned a target increase, but recovery comes first today — it is banked for your next hard session.',
      kind: 'info',
    })
  } else if (targetIntent === 'down') {
    decisions.push({
      // On an easy or recovery day the day itself sets the target, and the
      // hit-rate number ("easing back 30%") sat beside a target cut by 40%.
      text:
        dayType === 'deload' || dayType === 'recovery'
          ? 'Most sets fell short last time — today is already lighter than that would ask for, so the target follows the day.'
          : lastSec !== null && todaySec < lastSec
            ? `Most sets fell short last time — the target eases ${lastSec}s → ${todaySec}s to rebuild quality.`
            : `Most sets fell short last time — today's target is eased to ${todaySec}s to rebuild quality.`,
      kind: 'info',
    })
  }

  // When a rail overrules the bandit, say so rather than quoting the bandit.
  const overridden = strategy !== pick.strategy
  const performanceOverrideReason =
    dayType === 'build' || dayType === 'push' ? strategyOverrideReason : null
  const strategyReason = overridden
    ? // "was selected" read as the athlete's own choice; the pick is the coach's.
      `The coach would pick ${STRATEGY_BY_ID[pick.strategy].name.toLowerCase()}, but it is on hold today — ${
        performanceOverrideReason ??
        `${dayReason.charAt(0).toLowerCase()}${dayReason.slice(1)}`
      }`
    : pick.reason
  const finalSets = clampTo(shape.setsDelta, LIMITS.setsDelta)
  const restMainSec = smartRest(state, shape.restFactor, sig)
  const restAccessorySec = Math.round(
    clampTo(state.settings.restAccessorySec * (dayType === 'deload' ? 1.1 : 1), LIMITS.restAccessory) / 5,
  ) * 5

  // Ask for a check-in when the answer would actually change something.
  const injuryCheckDue = Boolean(
    state.profile.injuryNote?.trim() && (checkInAge === null || checkInAge >= 2),
  )
  // Younger athletes recover well, but joint feedback matters while they are
  // growing. Ask the same two quick questions a little more often; do not
  // lower earned performance or progression credit based on age.
  const routineCheckInterval = profileAge !== null && profileAge < 16 ? 2 : 3
  // A complaint made outside a pre-session check-in — at setup, or at the end
  // of an attempt — is asked about before the next session, including the
  // very first one. So is a complaint nobody has updated in over a week.
  const concernNeedsUpdate =
    openConcern !== null &&
    !freshCheckIn &&
    (staleConcern || openConcern.source === 'onboarding' || openConcern.source === 'attempt')
  const askCheckIn =
    (!state.sessions.length && !freshCheckIn && (checkInAge !== 0 || sig.lastCheckIn?.source === 'onboarding')) ||
    injuryCheckDue ||
    concernNeedsUpdate ||
    (sig.totalSessions >= 1 &&
      (checkInAge === null ||
        checkInAge >= routineCheckInterval ||
        (sig.lastRpe ?? 0) >= 9 ||
        sig.restDays >= 5 ||
        (checkInFresh && joints !== 'good' && checkInAge >= 2)))

  // One permission for maximal effort, applied to everything that creates it.
  // A lighter day is one too: a hard session already today, a max test or an
  // RPE 9+ session yesterday, an unusually high load, or an easy week. It once
  // only asked about pain and energy, so a second max test could follow the
  // first on the same day — on a scheduled easy week.
  const challengeAllowed =
    loadPermission === 'normal' &&
    !tiredToday &&
    // Nothing maximal in the first loaded session after a pain report: no max
    // test, no next-shape attempts, no minimum dose. Nor in a session picked
    // inside the rest rule.
    !firstSessionBack &&
    !gapReturn &&
    !pickedInsideRest &&
    dayType !== 'technique' &&
    dayType !== 'deload' &&
    dayType !== 'recovery'
  queueUnlockAttempt = queueUnlockAttempt && challengeAllowed && !youth
  suggestMaxTest = suggestMaxTest && challengeAllowed && !youth
  // A failed attempt at the bar is not repeated at every session. Decided
  // here, after every rail, so the line below is only written on a day an
  // attempt would otherwise have been queued — and so the session's one
  // maximal effort goes to something else (next-shape attempts, or another
  // skill's turn) instead of the same attempt, days apart, at the same hold.
  const failedAttemptDays = sig.daysSinceFailedBarAttempt
  const attemptWaits = queueUnlockAttempt && failedAttemptDays !== null && failedAttemptDays < BAR_ATTEMPT_SPACING_DAYS
  if (attemptWaits) queueUnlockAttempt = false
  // A due re-test used to be a suggestion beside a separate Max test button.
  // An athlete who stops every set at its call — as the hold screen asks —
  // logs only lower bounds, so their target sat on the last measured number
  // until they chose to test: simulated, 5s for twelve weeks while their lean
  // grew from 8s to 30s. The re-test now comes inside the session.
  // Skipped, it backs off for a week: re-queued at every session it would keep
  // next-shape attempts (never beside a max effort) out of all of them.
  const retestSkippedRecently = sig.daysSinceSkippedRetest !== null && sig.daysSinceSkippedRetest < 7
  // Only on the re-test cadence. A noise plateau may *suggest* a max test at
  // any time (its card offers one); made automatic, that suggestion re-queued
  // the max hold three days after the last one, every rested session.
  const retestDue = sig.daysSinceMaxTest === null ? sig.totalSessions >= 8 : sig.daysSinceMaxTest >= 21
  const queueRetest = suggestMaxTest && retestDue && !queueUnlockAttempt && !retestSkippedRecently
  // The standalone max test still waits out the noise, unless the plateau asked for one.
  suggestMaxTest = suggestMaxTest && (!sig.noisy || plateauAskedMaxTest)
  if (queueUnlockAttempt) {
    decisions.push({
      text: `You're within reach of the ${step.unlockSec}s bar — ${stepAfter(state.stepId) ? 'an unlock attempt' : 'an attempt at it'} is queued first, while you're freshest.`,
      kind: 'good',
    })
  } else if (attemptWaits && failedAttemptDays !== null) {
    const left = BAR_ATTEMPT_SPACING_DAYS - failedAttemptDays
    decisions.push({
      // "No verified hold reached it" rather than "fell short": an attempt
      // that reached the time unfilmed, or that the form check did not pass,
      // waits the same way and did not fall short on the stopwatch.
      text: `Your last attempt at the ${step.unlockSec}s bar was ${daysAgoWords(failedAttemptDays)} and no verified hold reached it, so the next attempt waits a week from it — ${left} more day${
        left === 1 ? '' : 's'
      }. That spacing is this app’s own rule, not a measured interval: an attempt measures the hold, and the working sets between attempts are what is meant to build it.`,
      kind: 'info',
      // About a maximal effort, so it goes with the others on a day the rails take loading off.
      source: 'loaded-session',
    })
  }

  if (state.profile.injuryNote?.trim() && (checkInAge === null || checkInAge >= 2)) {
    decisions.push({
      text: `Your profile notes a prior or current issue (“${state.profile.injuryNote.trim().slice(0, 80)}”). The check-in gets the final say before loading today — and it is where to clear the note once it has settled.`,
      kind: 'warn',
    })
  }

  decisions.push(...equipmentAdvice(state, joints))

  // Said out loud, not just returned: this flag used to be computed and then
  // shown nowhere, so the one day it fired the athlete never heard about it.
  if (queueRetest) {
    const opens = 'today opens with one max clean hold: hold until the shape starts to go, then stop'
    decisions.push({
      // "Steady" is a claim about the numbers, and it was being printed on
      // exactly the days the coach had just called them too noisy to read.
      text: sig.noisy
        ? `Your recent holds have been swinging too much to read a trend from${
            sig.daysSinceMaxTest === null ? '' : `, and your hold was last measured at its max ${sig.daysSinceMaxTest} days ago`
          } — so ${opens}. Every target then sits on a real number instead of an average of scatter.`
        : sig.daysSinceMaxTest === null
          ? `Your hold has not been measured at its max yet, so ${opens}. Every working target is set from that number.`
          : `Your hold was last measured at its max ${sig.daysSinceMaxTest} days ago, so ${opens}. It re-anchors every working target to where you are now.`,
      kind: 'info',
      source: 'loaded-session',
    })
  }

  // The stopwatch has reached the bar, and nothing the camera checked has. A
  // step opens only on verified evidence, and the unlock attempt is queued only
  // from verified holds, so an athlete who never films was told nothing:
  // simulated, sixty sessions at the tuck with 23s max holds on a 20s bar.
  //
  // Fresh against today, not against the last session: after months off, the
  // holds of before are not "your holds". And about the holds, not "max
  // holds": working sets taken past their calls measure too, and the same plan
  // can say the hold has not been measured at its max yet.
  const stopwatchLevel = measuredLevel(keyPoints, now)
  if (stopwatchLevel !== null && stopwatchLevel >= step.unlockSec * 0.85 && best < step.unlockSec * 0.85 && !queueUnlockAttempt) {
    // Whether a max effort at the bar was filmed, checked and failed lately —
    // not whether anything was filmed: working sets that pass on camera, a max
    // hold that passed but shorter, or a clip never checked all got "what the
    // camera flags". A frog stand is never graded by the camera; it opens on a
    // filmed hold the athlete reviews against the checklist.
    const frog = isReviewOnly(step.keyExerciseId)
    const filmedMaxFailed = state.sessions
      .filter((s) => s.stepId === state.stepId && s.startedAt <= now)
      .slice(-6)
      .some((s) =>
        s.sets.some(
          (x) =>
            isBarAttempt(x, state.stepId) &&
            (frog ? x.form?.confirmed === true : x.form?.auto !== undefined) &&
            !isQualifyingSet(x, step.keyExerciseId),
        ),
      )
    const next = stepAfter(state.stepId)
    const checked = frog ? 'a filmed hold you have reviewed against the checklist' : 'a hold the camera has checked'
    const opens = next ? `${next.name} opens on ${checked}` : `The bar counts on ${checked}`
    const where = `On the stopwatch your holds have reached about ${Math.round(stopwatchLevel)}s, ${
      stopwatchLevel >= step.unlockSec ? 'past' : 'close to'
    } the ${step.unlockSec}s bar.`
    decisions.push({
      text: youth ? `${where} ${opens}. Keep your working holds comfortable and stop at the call. You can review a recording or log your own form rating.` : filmedMaxFailed
        ? `${where} ${opens}, and your filmed max holds have not passed ${frog ? 'that review' : 'the check'} yet — ${
            frog ? 'the checklist on each replay' : 'each one’s form check'
          } says what it is missing.`
        : `${where} ${opens}, and ${frog ? 'you have not reviewed one that long' : 'the camera has not checked one that long'} — film ${
            queueRetest ? 'today’s' : 'your next'
          } max clean hold from the side and ${frog ? 'review it' : 'let the check run'}.`,
      kind: 'good',
      // It asks for a max effort, so it goes with the others on a day the rails cancel them.
      source: 'loaded-session',
    })
  }

  // ——— Last word: nothing survives that argues with today's rails ———
  //
  // Advice about adding loaded work is written earlier in the plan, before the
  // rails know whether loading is happening at all. On a pain or recovery day
  // the session contains none of it, so lines like "adding pressing volume"
  // describe a workout the athlete will not be given. Drop them, and drop the
  // limiter chip with them — on a day like this the limiter is the complaint,
  // not a training quality.
  const loadForbidden = loadPermission === 'none'
  const finalDecisions = decisions.filter(
    (d) =>
      !(loadForbidden && (d.source === 'load-advice' || d.source === 'loaded-session')) &&
      // "Scheduled easy week … the movements stay" beside an elbow rest day.
      !(d.source === 'deload' && dayType !== 'deload'),
  )
  const finalLimiter = loadForbidden ? null : limiter

  if (finalDecisions.length === 0) {
    finalDecisions.push(
      sig.totalSessions === 0
        ? {
            // "Everything looks steady" greeted athletes with nothing logged.
            text: state.assessment
              ? 'Nothing logged yet — today starts from your placement answers, and every set you log from here teaches the coach.'
              : 'Nothing logged yet — today starts from this step’s usual opening dose, and every set you log from here teaches the coach.',
            kind: 'info',
          }
        : {
            // Not "your best-performing setup": with nothing measured yet that was a
            // claim of superiority the log could not support.
            text: 'Everything looks steady — today runs the plan as set.',
            kind: 'good',
          },
    )
  }

  return {
    skill: step.skill,
    dayType,
    trainingSurface: defaultSurface(state.profile.equipment, state.profile.preferredSurface),
    dayReason,
    strategy,
    strategyReason,
    setsDelta: finalSets,
    targetFactor: finalTarget,
    workingHoldSec: todaySec,
    restMainSec,
    restAccessorySec,
    warmup,
    queueUnlockAttempt,
    suggestMaxTest,
    queueRetest,
    accessoryEmphasis,
    limiter: finalLimiter,
    plateau,
    capabilityJump,
    volumeFactor: clampTo(volumeFactor, LIMITS.volume),
    loadPermission,
    challengeAllowed,
    gap,
    gapReturn: gapReturn ? { days: gapDays, baseCapSec: gapBaseCapSec } : null,
    openConcern,
    askCheckIn,
    decisions: finalDecisions,
    signals: sig,
    ...(insideRest ? { insideRest } : {}),
  }
}

// ————————————————————————————— The debrief —————————————————————————————

/** A best key hold under this share of its target is a low reading, never praised. */
const FAR_UNDER_SHARE = 0.5

/**
 * What the coach noticed about a session the athlete just finished — ANY
 * session: generated, template, max test or quick log. Shown on the finish
 * screen, capped at three bullets so it reads as coaching, not a report.
 */
export function debriefSession(
  prev: AppState,
  next: AppState,
  session: Session,
  targets?: { before: number; after?: number; base?: boolean },
): CoachDecision[] {
  const out: CoachDecision[] = []
  const step = STEP_BY_ID[session.stepId]

  // Pain reported in this session outranks everything else it could say. It
  // once closed on "Working target moves 11s → 7s — rebuilding quality" and a
  // burst of confetti, as if the number were the news.
  const hurt = painReportedIn(next, session)
  if (hurt) {
    out.push({
      text: 'You reported joint pain in this session, and that matters more than any number below. Loaded work stays off until a check-in says it has settled. If it is still there tomorrow, keeps coming back, or there is swelling, get it checked by a qualified clinician.',
      kind: 'warn',
    })
  }

  // Form slipped in this specific session — the highest-priority thing to say.
  const rated = session.sets.filter((x) => x.form?.confirmed !== false && x.form && x.section === 'main')
  const clean = rated.filter((x) => x.form!.rating === 'clean').length
  if (rated.length >= 2 && clean / rated.length < 0.5) {
    out.push({
      text: 'More rated sets slipped than held clean today. The next session eases the target — clean positions are the product, seconds are just the receipt.',
      kind: 'warn',
    })
  }
  const filmedRatios = rated
    .filter(trustedCameraEvidence)
    .map((set) => set.form?.auto?.cleanRatio)
    .filter((ratio): ratio is number => ratio !== undefined)
  const filmedCleanRatio = median(filmedRatios)
  if (filmedRatios.length >= 2 && filmedCleanRatio !== null && filmedCleanRatio < 0.8) {
    out.push({
      text: `The camera verified about ${Math.round(filmedCleanRatio * 100)}% of your timed holds as clean today. The next session shortens the dose so every second reinforces the position.`,
      kind: 'warn',
    })
  }

  // Verified clean-hold growth against the last filmed session — the realest
  // progress number this app has, said when it moves. Only verified time on a
  // set the athlete rated Clean: the audit replayed two holds both rated
  // Slipped (camera and athlete *agreeing* the shape broke) through this line
  // and it announced "camera-verified clean hold grew 0.1s → 6s".
  const round1 = (n: number) => Math.round(n * 10) / 10
  const cleanBest = (s: Session) =>
    s.sets.reduce((b, x) => {
      if (x.exerciseId !== step.keyExerciseId || x.section !== 'main') return b
      if (!trustedCameraEvidence(x) || humanRating(x.form) !== 'clean') return b
      // A hold stopped at its call measured the target, not the athlete:
      // "grew 2s → 3s" was a technique day followed by an intensity day.
      if (stoppedAtTarget(x, s.stepId)) return b
      const verified = verifiedCleanSeconds(x.form?.auto)
      return verified !== undefined ? Math.max(b, verified) : b
    }, 0)
  const thisClean = cleanBest(session)
  const prevFilmed = [...prev.sessions].reverse().find((s) => cleanBest(s) > 0)
  if (thisClean > 0 && prevFilmed && thisClean >= cleanBest(prevFilmed) + 1) {
    out.push({
      text: `Camera-verified clean hold grew ${round1(cleanBest(prevFilmed))}s → ${round1(thisClean)}s — position-held progress, not just stopwatch growth.`,
      kind: 'good',
    })
  }

  // Unusually big day, judged against the athlete's own recent sessions.
  const thisStrain = strainOf(session)
  const priorStrains = prev.sessions
    .slice(-10)
    .map(strainOf)
    .filter((s) => s >= LOADED_STRAIN)
  const typical = median(priorStrains)
  if (typical !== null && priorStrains.length >= 3 && thisStrain >= typical * 1.4) {
    out.push({
      // No promise about the plan: nothing in it reads this session's size,
      // and the next day could be a build day with the targets up.
      text: 'That was one of your biggest sessions in weeks — expect to feel it tomorrow. If you do, say so in the check-in and the plan eases.',
      kind: 'info',
    })
  }

  // The number that actually changes their next session. A fall says what it
  // follows: the base target is read from the holds logged (sets that broke
  // down never count), not from form, so "rebuilding quality" — the old
  // wording — was said to athletes who had rated every set Clean and simply
  // held less than they were asked. And a first session's target was a
  // starting estimate: the step's usual start, or a share of a setup answer
  // that was "not yet" — never a measure of the athlete.
  const remainingHold = session.completion === 'partial' && session.remaining?.blocks.find((b) => b.section === 'main' && b.exerciseId === step?.keyExerciseId && b.target.kind === 'hold')
  if (!hurt && remainingHold && remainingHold.target.kind === 'hold') {
    out.push({ text: `Your saved workout has ${remainingHold.sets} more ${EXERCISE_BY_ID_COACH[remainingHold.exerciseId]?.name.toLowerCase() ?? 'hold'} ${remainingHold.sets === 1 ? 'set' : 'sets'} at ${remainingHold.target.sec}s. Continue it today from Home.`, kind: 'info' })
  } else if (!hurt && targets && targets.after !== undefined && Math.abs(targets.after - targets.before) >= 1) {
    const up = targets.after > targets.before
    let why = ''
    if (!up) {
      const key = step?.keyExerciseId
      const holds = session.sets.filter((x) => x.exerciseId === key && x.kind === 'hold' && x.section === 'main' && x.value > 0)
      const held = holds.reduce((best, x) => Math.max(best, capacityReading(x)), 0)
      const atCall = holds.filter((x) => x.calledAtTarget && x.target === targets.before && capacityReading(x) >= x.target - 0.05).length
      const name = (key && EXERCISE_BY_ID_COACH[key]?.name.toLowerCase()) || 'key hold'
      const estimated =
        step !== undefined &&
        learningSeries(prev, step.id, defaultSurface(prev.profile.equipment, prev.profile.preferredSurface)).points
          .length === 0 &&
        toldHold(prev, step.id) === undefined &&
        !((prev.prs[step.keyExerciseId]?.value ?? 0) > 0)
      // A hold that beat the target cannot be why the target fell. While the
      // step has no measurements of its own, the placement answer for this
      // exact hold stands beside the logged holds (`adaptiveTarget`), so a
      // hold under what the athlete said pulls the target down even when it
      // was above the target they had been given.
      const nextSeries =
        step !== undefined
          ? learningSeries(next, step.id, defaultSurface(next.profile.equipment, next.profile.preferredSurface))
          : undefined
      const told = step !== undefined && nextSeries && !nextSeries.transferred ? toldHold(next, step.id) : undefined
      const setupStands = told !== undefined && nextSeries !== undefined && !settled(nextSeries.points)
      why =
        atCall > 0 && atCall < holds.length && holds.some((x) => capacityReading(x) < targets.before - 0.05)
          ? `. You reached the ${targets.before}s target call on ${atCall} of ${holds.length} ${name} holds. Shorter sets also count toward the next working target.`
          : held >= targets.before && told !== undefined && setupStands && held < told
          ? `: your best ${name} hold (${Math.round(held * 10) / 10}s) beat the ${targets.before}s target, but it came in under the ${told}s you gave at setup. Until this step has three logged sessions and one measured hold, that answer stands beside what you log, so the target settles near ${targets.after}s rather than following one hold.`
          : held > 0 && held < targets.before
          ? `: your ${name} holds came in under ${targets.before}s (best ${Math.round(held * 10) / 10}s), and the target follows what you hold.${
              estimated ? ` The ${targets.before}s was a starting estimate, not a measure of you.` : ''
            }`
          : ' — it follows your recent holds.'
    }
    out.push({
      text: `Working target moves ${targets.before}s → ${targets.after}s ${targets.base ? 'before daily adjustments' : 'next session'}${why || '.'}`,
      kind: up ? 'good' : 'info',
    })
  } else if (!hurt && targets?.base && targets.after === targets.before) {
    out.push({ text: `Your base working hold stays at ${targets.before}s. The next practice also accounts for its focus and your recovery.`, kind: 'info' })
  }

  // Next-shape attempts: say where they stand against early promotion, so the
  // two or three seconds they were feel like the step they are.
  const nextStep = stepAfter(session.stepId)
  if (nextStep && next.stepId === session.stepId) {
    const nextKey = nextStep.keyExerciseId
    const attempts = session.sets.filter((x) => x.exerciseId === nextKey && x.section === 'main' && x.value > 0)
    if (attempts.length) {
      const best = attempts.reduce((b, x) => Math.max(b, x.value), 0)
      const verified = qualifyingProgress({ sessions: [session] }, nextStep.id).value
      // Stated as the condition it is. "Held clean for 10s — rated Clean,
      // camera pass — it opens the step early" read as a report of what had
      // happened, after attempts nobody filmed or rated. The frog stand is
      // verified by reviewing its replay, not by the pose check.
      const review = isReviewOnly(nextKey)
      const bar = `${nextStep.startSec}s${EXERCISE_BY_ID_COACH[nextKey]?.perSide ? ' each side' : ''}`
      const evidence = review
        ? 'filmed, rated Clean and checked against the replay checklist'
        : `rated Clean with a camera pass${requiresFlight(nextKey) ? ' and both feet off confirmed' : ''}`
      const when = `once your ${step.name.toLowerCase()} is verified past ${Math.round(step.unlockSec * 0.5)}s`
      const met = verified >= nextStep.startSec
      out.push({
        text: `${nextStep.name} attempts: best ${round1(best)}s${
          verified > 0 ? `, ${round1(verified)}s of it ${review ? 'reviewed clean' : 'clean on camera'}` : ', none of it verified yet'
        }. ${
          met
            ? `That meets the ${bar} early-promotion hold — the step opens ${when}.`
            : `A ${bar} hold ${evidence} opens the step early ${when}.`
        }`,
        kind: met ? 'good' : 'info',
      })
    }
  }

  // A max test that missed the bar: name the gap instead of leaving silence.
  if (session.workoutKind === 'test' && next.stepId === session.stepId) {
    // The test's own holds: a warm-up primer is never its best.
    const timerBest = session.sets.reduce(
      (b, x) => (x.exerciseId === step.keyExerciseId && x.section === 'main' && x.value > b ? x.value : b),
      0,
    )
    const verifiedBest = qualifyingSessionValue(session, session.stepId)
    // A PR only when it beat the record standing before this session: "It
    // remains a PR" once followed a 12s test under an 18s record.
    const record = timerBest > (prev.prs[step.keyExerciseId]?.value ?? 0)
    if (timerBest > 0 && verifiedBest < step.unlockSec) {
      out.push({
        text:
          verifiedBest > 0
            ? `Camera-verified clean best ${Math.round(verifiedBest * 10) / 10}s against the ${step.unlockSec}s bar — ${Math.round((step.unlockSec - verifiedBest) * 10) / 10}s of clean time to close.`
            : `Timer best ${Math.round(timerBest * 10) / 10}s, but no attempt had both athlete-confirmed Clean form and passing filmed evidence. ${
                record ? 'It is a PR, not an unlock.' : 'It does not count toward the unlock.'
              }`,
        kind: 'info',
      })
    }
  }

  // Left/right gap inside this session's unilateral work — like with like:
  // one exercise's main-section sides. Pooled, a flag tuck's 5s and 8s sat
  // beside 30s cooldown stretches and a side plank, and the gap reported was
  // between things nobody compared.
  const sides = new Map<string, { exerciseId: string; left: number[]; right: number[] }>()
  for (const x of session.sets) {
    if (x.section !== 'main' || x.kind !== 'hold' || !(x.value > 0)) continue
    if (!x.side || !comparableSupportSet(x, Infinity) || !cleanOrUnrated(x)) continue
    const setup = `${x.exerciseId}:${x.surface ?? ''}:${x.target ?? ''}`
    const pair = sides.get(setup) ?? { exerciseId: x.exerciseId, left: [], right: [] }
    pair[x.side].push(capacityReading(x))
    sides.set(setup, pair)
  }
  let widest: { exerciseId: string; lm: number; rm: number; gap: number } | null = null
  for (const pair of sides.values()) {
    const { exerciseId } = pair
    const matched = Math.min(pair.left.length, pair.right.length)
    const lm = median(pair.left.slice(0, matched))
    const rm = median(pair.right.slice(0, matched))
    if (lm === null || rm === null || Math.max(lm, rm) <= 0) continue
    const gap = Math.abs(lm - rm) / Math.max(lm, rm)
    if (gap >= 0.15 && (widest === null || gap > widest.gap)) widest = { exerciseId, lm, rm, gap }
  }
  if (widest) {
    const weak = widest.lm < widest.rm ? 'left' : 'right'
    const name = (EXERCISE_BY_ID_COACH[widest.exerciseId]?.name ?? widest.exerciseId.replace(/-/g, ' ')).toLowerCase()
    out.push({
      text: `Your ${weak} side trailed on the ${name} today (${Math.round(Math.min(widest.lm, widest.rm))}s vs ${Math.round(
        Math.max(widest.lm, widest.rm),
      )}s). Use the same controlled target on both sides.`,
      kind: 'info',
    })
  }

  // Only the step's own hold speaks to its bar. Any main-section hold used
  // to — a wrist routine's plank was reported against the advanced tuck's
  // unlock, and called a PR whether or not it was one.
  const keyHolds = session.sets.filter(
    (x) => x.section === 'main' && x.kind === 'hold' && x.value > 0 && x.exerciseId === step.keyExerciseId,
  )
  const best = keyHolds.reduce((b, x) => Math.max(b, x.value), 0)
  // A hold far under what it was asked for is a low reading, not progress:
  // four timer holds of 5.8s counted 0.8s after the 5s walk-back and were
  // met with "keep stacking sessions like this one".
  const askedSec = keyHolds.reduce((m, x) => Math.max(m, x.target ?? 0), 0)
  const farUnder = best > 0 && askedSec > 0 && best < askedSec * FAR_UNDER_SHARE
  // If nothing needed saying, say the good thing rather than nothing.
  if (out.length === 0 && !farUnder && rated.length >= 2 && clean === rated.length) {
    out.push({
      text: 'Every rated set held clean. Pair the unlock-level hold with a passing filmed check and that is mastery.',
      kind: 'good',
    })
  }

  // The coach always has something to say about a finished session. Silence
  // here reads as "that did not register", and the most common reason a
  // session produces no bullets is the one worth explaining: nothing was
  // rated, so none of it can count toward the next step.
  if (out.length === 0) {
    // A minimum dose sets no records (engine), so it never claims one here.
    const wasPr =
      session.workoutKind !== 'micro' && best > 0 && best > (prev.prs[step.keyExerciseId]?.value ?? 0)
    if (farUnder) {
      out.push({
        text: `Your best key hold counted ${round1(best)}s against a target of ${round1(askedSec)}s — well short of what was asked, so today shows a low reading, not progress. If the stopwatch ran while you walked back to the phone, or you stopped early, that is the gap; log it as it was and the next target is read from what counted.`,
        kind: 'info',
      })
    } else if (best > 0 && rated.length === 0) {
      out.push({
        text: `Best hold today ${round1(best)}s${wasPr ? ' — a PR,' : ','} but nothing was rated, so it cannot count toward the ${step.unlockSec}s unlock. A filmed set you confirm as Clean is what moves the road.`,
        kind: 'info',
      })
    } else if (best > 0) {
      out.push({
        text: `Best hold today ${round1(best)}s against a ${step.unlockSec}s bar. Keep stacking sessions like this one.`,
        kind: 'good',
      })
    } else {
      out.push({
        text: 'Supporting work logged. It does not move the unlock bar directly, but the coach counts it as load and plans tomorrow around it.',
        kind: 'info',
      })
    }
  }

  return out.slice(0, 3)
}

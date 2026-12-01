import { countsSkillDay } from './skillSession'
import type { AppState, BodyRegion, CheckIn, Session, SetLog, SkillId, TrainingSurface } from '../types'
import { skillOfStep, STEP_BY_ID } from '../data/progressions'
import { EXERCISE_BY_ID } from '../data/exercises'
import { skillOfExercise } from '../data/skills'
import { isSkillWork, straightArmFamily } from './skills'
import { workSets } from './volume'
import { defaultSurface, isSurfaceAware } from '../data/equipment'
import { addDays, CLOCK_SKEW_MS, dayKey, weekStart } from './time'
import type { ActivityKind } from './gym/types'
import { isHardSport, sportBetween, type SportEvent } from './plan/sport'
import {
  capacityReading,
  cleanOrUnrated,
  comparableSupportSet,
  endedForNonCapacityReason,
  humanRating,
  isBarAttempt,
  learningSeries,
  measuredMaxIn,
  qualifyingProgress,
  testWasAttempted,
  unfinishedHoldSample,
  verifiedCleanRatio,
} from './progression'
import { trustedCameraEvidence } from './formEvidence'

/**
 * The bar the signals call noisy: the spread of the last six measurements
 * around their own robust trend line, as a share of their median. Past it the
 * swing from session to session is wider than any trend. One constant, read by
 * the forecast's evidence gate too (`forecast.ts` `noiseReading`), so the
 * coach and the headline numbers cannot disagree about what noise is.
 */
export const NOISY_SPREAD = 0.22
import { leadInSecondsFor, stopLatencySecondsFor } from './sessionTiming'

/**
 * Everything the coach can observe, derived from the log alone.
 *
 * This module only measures — it never decides. Keeping observation separate
 * from policy is what stops the coach reacting to noise: statistics here are
 * deliberately robust (medians, MAD) so one mis-measured set cannot swing a
 * training decision.
 */

const DAY = 86_400_000

/**
 * "Has not happened" for a day-count signal.
 *
 * Deliberately huge so every `>= n days ago` comparison resolves the way it
 * should without a null check — and deliberately named, because it was once a
 * bare 99 that reached an athlete as "No hard training in 99 days" two days
 * after they trained.
 */
export const NEVER_DAYS = 99

/**
 * Past this many days without a log, the gap is not "rest". Nothing logged can
 * mean a break, an injury, or training somewhere the app cannot see — the coach
 * has to ask rather than call it banked recovery. A convention, not biology.
 */
export const LONG_GAP_DAYS = 14

/**
 * How long after a pain report the first loaded session still counts as the
 * session back from it. This app's own rule — a design choice, not evidence:
 * no source says when a report stops mattering. Past it with nothing logged,
 * the long-gap handling is what shapes the day.
 */
export const PAIN_RETURN_WINDOW_DAYS = 14
/** How far back from the latest measurement the spread and trend read: the forecast's eight weeks. */
const MEASURED_WINDOW_DAYS = 56

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

export { trustedCameraEvidence } from './formEvidence'

/** Median absolute deviation — an outlier-proof spread measure. */
export function mad(xs: number[]): number | null {
  const m = median(xs)
  if (m === null) return null
  return median(xs.map((x) => Math.abs(x - m)))
}

function keySetsOf(session: Session, exerciseId: string, section?: SetLog['section']): SetLog[] {
  return session.sets.filter((s) => s.exerciseId === exerciseId && (!section || s.section === section))
}

function bestIn(session: Session, exerciseId: string): number {
  return session.sets.reduce((b, s) => (s.exerciseId === exerciseId && s.value > b ? s.value : b), 0)
}

/**
 * Estimated real rest between main sets, reconstructed from set timestamps.
 * The gap between two logged sets is rest plus the second set's work and
 * lead-in, so those are subtracted back out.
 */
export function observedRestSec(
  session: Session,
  exerciseId: string,
  calibratedStopLatencySec = 2.3,
): number | null {
  const sets = keySetsOf(session, exerciseId, 'main').sort((a, b) => a.at - b.at)
  if (sets.length < 2) return null
  const rests: number[] = []
  for (let i = 1; i < sets.length; i++) {
    const gap = (sets[i].at - sets[i - 1].at) / 1000
    const work =
      sets[i].kind === 'hold'
        ? (sets[i].raw ?? sets[i].value + stopLatencySecondsFor(exerciseId, calibratedStopLatencySec))
        : sets[i].value * 3
    const lead = sets[i].kind === 'hold' ? (sets[i].leadInSec ?? leadInSecondsFor(exerciseId)) : 0
    const rest = gap - work - lead
    if (rest > 15 && rest < 600) rests.push(rest)
  }
  return median(rests)
}

/**
 * How much a session actually costs, in planche-relevant units.
 *
 * Not all training is equal: a minute of straight-arm planche work loads the
 * tendons far harder than a minute of wrist circles. Without this, a 10-minute
 * prehab session yesterday reads the same as a max session, and the coach
 * blocks a push day for no reason — or worse, schedules one after a beating.
 */
const CATEGORY_STRAIN: Record<string, number> = {
  planche: 1.5,
  // The other skill lines. Without these they fell to the default 0.3, and a
  // front lever session read as a fifth of the planche session it matched —
  // so the day after it was planned as if nothing hard had happened. The
  // levers, the 90° hold and the flag are held near their limit like a
  // planche; handstand practice is mostly balance at bodyweight, and lighter.
  lever: 1.5,
  ninety: 1.5,
  flag: 1.5,
  handstand: 0.8,
  pull: 1.0,
  push: 1.0,
  scapula: 0.8,
  core: 0.5,
  general: 0.2,
  wrist: 0.1,
  mobility: 0.1,
}

export function strainOf(session: Session): number {
  let s = 0
  for (const set of session.sets) {
    const cat = EXERCISE_BY_ID[set.exerciseId]?.category
    const factor = (cat && CATEGORY_STRAIN[cat]) || 0.3
    const seconds = set.kind === 'hold' ? set.value : set.value * 2
    s += seconds * factor
  }
  // RPE scales the whole session: the same sets at RPE 9 cost more than at 7.
  const rpeFactor = session.rpe ? Math.min(1.25, Math.max(0.75, session.rpe / 8)) : 1
  return s * rpeFactor
}

/** Below this a session is upkeep, not training — it should not block a push day. */
export const LOADED_STRAIN = 60

/**
 * Whether a session was hard, by what is known about it rather than by volume
 * alone.
 *
 * Volume was the only test, so three five-second full-planche max attempts at
 * RPE 10 summed to less "strain" than a long easy warm-up — and the next day's
 * plan said nothing logged had reached hard-training load and pushed. A
 * completed test attempt, or main planche work the athlete rated 9+, is hard
 * whatever its seconds add up to. RPE is reported effort, not tissue load; it
 * is used here only to stop short maximal work disappearing.
 */
export function isHardSession(session: Session): boolean {
  if (strainOf(session) >= LOADED_STRAIN) return true
  if (testWasAttempted(session)) return true
  const mainSkillWork = session.sets.some(
    (set) => set.section === 'main' && isSkillWork(EXERCISE_BY_ID[set.exerciseId]) && set.value > 0,
  )
  return mainSkillWork && (session.rpe ?? 0) >= 9
}

/**
 * Main or strength sets of a straight-arm family that make a session hard work
 * of that family, as the planner's rest rule counts it (`lastHardStraightArm`).
 */
const HARD_FAMILY_SETS = 3

/**
 * Whether a session loaded a skill, for that skill's freshness
 * (`Signals.skillRestDays`): any of its own work past the warm-up, hard work
 * of its straight-arm family — three or more main or strength sets of a
 * skill that shares it — or work that belongs to no skill at all, which is
 * counted for every skill rather than guessed at. Sets that were not done
 * (a value of zero) say nothing either way.
 */
export function sessionLoadsSkill(session: Pick<Session, 'sets'>, skill: SkillId): boolean {
  const family = straightArmFamily(skill)
  let attributed = false
  let familySets = 0
  for (const set of session.sets) {
    if (set.section === 'warmup' || set.section === 'cooldown' || !(set.value > 0)) continue
    const owner = skillOfExercise(set.exerciseId)
    if (!owner) continue
    if (owner === skill) return true
    attributed = true
    if (family && straightArmFamily(owner) === family && (set.section === 'main' || set.section === 'strength')) familySets++
  }
  return !attributed || familySets >= HARD_FAMILY_SETS
}

/** Linear slope (units per week) over timestamped points. */
function slopePerWeek(points: { at: number; value: number }[]): number | null {
  if (points.length < 3) return null
  const n = points.length
  const mx = points.reduce((t, p) => t + p.at, 0) / n
  const my = points.reduce((t, p) => t + p.value, 0) / n
  let num = 0
  let den = 0
  for (const p of points) {
    num += (p.at - mx) * (p.value - my)
    den += (p.at - mx) ** 2
  }
  if (den === 0) return null
  return (num / den) * 7 * DAY
}

/** Median pairwise slope: camera scores occasionally contain one plausible
 * but wrong frame. Unlike least squares, one such score cannot flip the trend. */
export function robustSlopePerWeek(points: { at: number; value: number }[]): number | null {
  if (points.length < 3) return null
  const slopes: number[] = []
  for (let i = 0; i < points.length - 1; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const elapsed = points[j].at - points[i].at
      if (elapsed <= 0) continue
      slopes.push(((points[j].value - points[i].value) / elapsed) * 7 * DAY)
    }
  }
  return median(slopes)
}

/**
 * Spread of points around their own robust trend line, in their own units.
 *
 * Around the trend, not the median: a steady climb from 4s to 12s has a wide
 * spread around its median and none around its line. Measured the first way,
 * a beginner improving fast was told their progress was "measurement noise" —
 * targets froze, and the unlock attempt and max test were held back from the
 * athletes closest to needing them. The line is the median pairwise slope, so
 * one wild session cannot tilt it and hide the scatter it should expose.
 */
export function spreadAroundTrend(points: { at: number; value: number }[]): number | null {
  if (points.length < 3) return null
  const perMs = (robustSlopePerWeek(points) ?? 0) / (7 * DAY)
  const t0 = points[0].at
  const intercept = median(points.map((p) => p.value - perMs * (p.at - t0)))
  if (intercept === null) return null
  return mad(points.map((p) => p.value - (intercept + perMs * (p.at - t0))))
}

export interface SideGap {
  exerciseId: string
  weakSide: 'left' | 'right'
  weakMean: number
  strongMean: number
  /** 0–1 fraction the weak side trails the strong one by. */
  gapPct: number
}

/** A later visit can finish the other side. Only a matched exercise, surface and target
 * can compare sides, and one longer hold cannot decide which side is stronger. */
export function unilateralPractice(sessions: readonly Session[], now: number, surface?: TrainingSurface) {
  type Side = NonNullable<SetLog['side']>
  type Pair = { left: SetLog[]; right: SetLog[] }
  const readings = new Map<string, { at: number; sides: Set<Side>; balance: number; pairs: { left: SetLog; right: SetLog }[] }>()
  const since = addDays(now, -28)
  for (const session of sessions) {
    if (session.workoutName === 'Quick Log' || session.startedAt > now || session.endedAt < since) continue
    const visits = new Map<string, { at: number; sides: Set<Side>; setups: Map<string, Pair> }>()
    for (const set of session.sets) {
      if (!set.side || set.kind !== 'hold' || !EXERCISE_BY_ID[set.exerciseId]?.perSide || set.at < since ||
          !comparableSupportSet(set, now) || !cleanOrUnrated(set) || (set.value <= 0 && set.endReason !== 'effort' && set.endReason !== 'technique' && set.endReason !== 'balance')) continue
      const scoped = surface && isSurfaceAware(EXERCISE_BY_ID[set.exerciseId])
      if (scoped && set.surface && set.surface !== surface) continue
      const group = scoped ? `${set.exerciseId}@${set.surface ?? 'unspecified'}` : set.exerciseId
      const visit = visits.get(group) ?? { at: 0, sides: new Set<Side>(), setups: new Map<string, Pair>() }
      visit.at = Math.max(visit.at, set.at)
      visit.sides.add(set.side)
      const key = `${set.section}:${set.surface ?? ''}:${set.target}`
      const pair = visit.setups.get(key) ?? { left: [], right: [] }
      pair[set.side].push(set)
      visit.setups.set(key, pair)
      visits.set(group, visit)
    }
    for (const [exerciseId, visit] of visits) {
      const history = readings.get(exerciseId) ?? { at: 0, sides: new Set<Side>(), balance: 0, pairs: [] }
      if (visit.at > history.at) {
        history.at = visit.at
        history.sides = visit.sides
      }
      for (const pair of visit.setups.values()) {
        history.balance += pair.left.length - pair.right.length
        const count = Math.min(pair.left.length, pair.right.length)
        for (let i = 0; i < count; i++) history.pairs.push({ left: pair.left[i], right: pair.right[i] })
      }
      readings.set(exerciseId, history)
    }
  }
  const guidance = new Map<string, { firstSide: Side; reason: 'unpaired' | 'rounds' | 'gap'; gap?: SideGap }>()
  for (const [group, history] of readings) {
    const [exerciseId, support] = group.split('@')
    if (support === 'unspecified' && readings.has(`${exerciseId}@${surface}`)) continue
    const pairs = history.pairs.sort((a, b) => Math.max(b.left.at, b.right.at) - Math.max(a.left.at, a.right.at)).slice(0, 3)
    const left = median(pairs.map((pair) => capacityReading(pair.left)))
    const right = median(pairs.map((pair) => capacityReading(pair.right)))
    let gap: SideGap | undefined
    if (pairs.length >= 2 && left !== null && right !== null && Math.max(left, right) > 0) {
      const weakMean = Math.min(left, right), strongMean = Math.max(left, right)
      const gapPct = (strongMean - weakMean) / strongMean
      const weakSide = left < right ? 'left' : 'right'
      const strongSide = weakSide === 'left' ? 'right' : 'left'
      const consistent = pairs.filter((pair) => capacityReading(pair[weakSide]) < capacityReading(pair[strongSide])).length >= 2
      if (consistent && gapPct >= 0.15) gap = { exerciseId, weakSide, weakMean, strongMean, gapPct }
    }
    // A visit can contain both sides and still end halfway through a pair. A shorter
    // side gets first turn unless that would leave the other two or more rounds behind.
    const owed = history.balance > 0 ? 'right' : history.balance < 0 ? 'left' : undefined
    if (owed && (!gap || gap.weakSide !== owed && Math.abs(history.balance) >= 2)) {
      const onlyOther = history.sides.size === 1 && !history.sides.has(owed)
      guidance.set(exerciseId, { firstSide: owed, reason: onlyOther ? 'unpaired' : 'rounds', ...(gap ? { gap } : {}) })
    } else if (history.sides.size === 1) {
      guidance.set(exerciseId, { firstSide: history.sides.has('left') ? 'right' : 'left', reason: 'unpaired' })
    } else if (gap) guidance.set(exerciseId, { firstSide: gap.weakSide, reason: 'gap', gap })
  }
  return guidance
}

/** One joint report, from wherever it was made. */
export interface ReadinessAnswer {
  joints: CheckIn['joints']
  /** Present only when the report came with a full check-in. */
  energy?: CheckIn['energy']
  at: number
  regions?: BodyRegion[]
  sleep?: CheckIn['sleep']
  gap?: CheckIn['gap']
  source: 'session' | 'fresh' | 'onboarding' | 'check-in' | 'attempt' | 'manual'
}

/**
 * Every joint report the athlete has made, oldest first.
 *
 * Session check-ins, independent symptom events (onboarding, a check-in before
 * a session that was then discarded, a mid-session report) and an answer given
 * moments ago are one timeline. Reports stamped past this device's clock are
 * left out: a future record cannot outrank a real past pain report. A
 * correction removes the report it corrects instead of counting as recovery.
 */
export function readinessTimeline(state: Pick<AppState, 'sessions' | 'symptoms'>, now = Date.now(), fresh?: CheckIn): ReadinessAnswer[] {
  const byAt = new Map<number, ReadinessAnswer>()
  const corrections: { at: number; correctsAt?: number }[] = []
  const add = (answer: ReadinessAnswer) => {
    if (answer.at > now + CLOCK_SKEW_MS) return
    const existing = byAt.get(answer.at)
    // The same answer stored twice (on the session and as an event) is one
    // report; keep whichever copy carries the most.
    if (!existing || (existing.energy === undefined && answer.energy !== undefined)) byAt.set(answer.at, answer)
  }
  for (const session of state.sessions) {
    const c = session.checkIn
    if (c) add({ joints: c.joints, energy: c.energy, at: c.at, regions: c.regions, sleep: c.sleep, gap: c.gap, source: 'session' })
  }
  for (const event of state.symptoms ?? []) {
    if (event.correction) {
      if (event.at <= now + CLOCK_SKEW_MS) corrections.push(event)
      continue
    }
    add({ joints: event.joints, energy: event.energy, at: event.at, regions: event.regions, source: event.source })
  }
  if (fresh) {
    add({
      joints: fresh.joints,
      energy: fresh.energy,
      at: fresh.at,
      regions: fresh.regions,
      sleep: fresh.sleep,
      gap: fresh.gap,
      source: 'fresh',
    })
  }
  const timeline = [...byAt.values()].sort((a, b) => a.at - b.at)
  for (const { at, correctsAt } of corrections.sort((a, b) => a.at - b.at)) {
    for (let i = timeline.length - 1; i >= 0; i--) {
      if ((correctsAt === undefined ? timeline[i].at <= at : timeline[i].at === correctsAt) && timeline[i].joints !== 'good') {
        timeline.splice(i, 1)
        break
      }
    }
  }
  return timeline
}

/**
 * Whether the athlete reported joint pain during a session — at its check-in,
 * or in a report made mid-set. A report later withdrawn does not count.
 */
export function painReportedIn(state: AppState, session: Pick<Session, 'startedAt' | 'endedAt' | 'checkIn'>): boolean {
  if (session.checkIn?.joints === 'pain') return true
  const end = Math.max(session.endedAt ?? session.startedAt, session.startedAt)
  return readinessTimeline(state, end + 60_000).some(
    (answer) => answer.joints === 'pain' && answer.at >= session.startedAt - 60_000 && answer.at <= end + 60_000,
  )
}

/**
 * The areas named in a niggle reported today — what a session can steer round.
 * Pain is not here: it takes loaded work off altogether, so there is nothing
 * left to steer. Neither is the elbow, which does the same on its own.
 */
export function niggleRegionsToday(state: AppState, now = Date.now(), freshCheckIn?: CheckIn): BodyRegion[] {
  // An answer given moments ago counts before it is saved: the session rebuilt
  // after the check-in is the one that has to steer round it.
  const timeline = readinessTimeline(state, now, freshCheckIn)
  const latest = timeline[timeline.length - 1]
  if (!latest || latest.joints !== 'niggle') return []
  const sameDay = new Date(latest.at).setHours(0, 0, 0, 0) === new Date(now).setHours(0, 0, 0, 0)
  if (!sameDay) return []
  return (latest.regions ?? []).filter((region) => region !== 'other' && region !== 'elbow')
}

export interface Signals {
  /**
   * Calendar days since the latest skill session, working lift or logged sport.
   */
  restDays: number
  /** The most recent gym or sport work logged since the last hard skill session. */
  otherTraining?: { kind: 'lifting' | ActivityKind; daysAgo: number }
  /** A hard sport session today or yesterday. A scheduled event retains its provenance. */
  recentHardSport?: SportEvent
  /**
   * Days since the last session that loaded *this* skill: any of its own work
   * past the warm-up, three or more main or strength sets of another skill in
   * its straight-arm family (a flag session for the front lever, a 90° hold
   * for the planche), or a session whose work belongs to no skill — a wrist
   * routine, a core day — which counts for every skill, as it always did.
   * Another skill's session yesterday is not here.
   *
   * It is what a maximal effort waits on. Read from `restDays`, a front lever
   * led on Saturdays and Mondays after a planche day never had its re-test:
   * one day since *a* session on every lever day, so every hold it logged
   * stayed a floor stopped at the call, and its target held at 5s for ten
   * weeks while the simulated hold doubled. For an athlete whose sessions are
   * all one skill it is `restDays`, day for day.
   */
  skillRestDays: number
  /**
   * Days since THIS skill was last trained — what the time-away rail reads.
   * `restDays` is the whole athlete's: a front lever untouched for 28 days
   * read "1 day away" because the planche was trained yesterday, and was
   * handed a re-test and an unlock attempt off month-old logs. It is
   * `skillRestDays` once the skill has been trained, and `restDays` for a skill
   * with no work of its own on record (nothing old to distrust; for a
   * planche-only athlete, day for day `restDays`).
   */
  gapDays: number
  lastRpe?: number
  /**
   * Days since the last hard skill session, or `NEVER_DAYS` when none has ever been
   * logged.
   *
   * The sentinel keeps every "long enough ago" comparison working without a
   * null check, which is why it is a large number rather than null — but it is
   * not a day count and must never be shown to an athlete. Read
   * `hasLoadedSession` before putting it in a sentence.
   */
  daysSinceLoaded: number
  /** False when nothing logged has been hard yet. */
  hasLoadedSession: boolean
  /** RPE of that hard session — a light prehab day can't mask it. */
  lastLoadedRpe?: number
  /** That hard session was a max test with an attempt. */
  lastLoadedWasTest: boolean
  /**
   * Recent decayed load against the athlete's own 4-week normal.
   * ~1 = typical, >1.5 = piling up, <0.6 = well rested. Null without history.
   */
  readinessLoad: number | null
  /** Average daily strain over the last 28 days (or the shorter span actually logged). */
  chronicDailyStrain: number | null
  /** Left/right imbalance on unilateral work, when both sides have data. */
  sideGap: SideGap | null
  /** When fewer recent working rounds decide the first turn, independently of measured strength. */
  owedSide?: 'left' | 'right'
  /** The most recent joint report from any source. */
  lastCheckIn?: ReadinessAnswer
  daysSinceCheckIn: number | null
  /**
   * A complaint that keeps coming back rather than settling.
   *
   * The best-supported rule in the tendinopathy literature is not about a
   * single session's pain level — it is that pain must not build week on week.
   * One sore day is noise; the same region flagged across most recent
   * check-ins is the signal that the current dose is not being tolerated, and
   * it is the one thing a training log can actually watch for.
   */
  persistentComplaint: { region: BodyRegion; count: number; of: number; worsening: boolean } | null

  /** Fraction of last session's main sets that reached their target. */
  mainHitRate: number | null
  /** The most recent unfinished prescription for this step, when its size is known. */
  partialMainDose?: { completed: number; planned: number }
  /** The working target the hit rate was read against (its highest), in seconds. */
  lastWorkingTarget: number | null
  /** When the session that set `lastWorkingTarget` started. */
  lastWorkingTargetAt: number | null
  /** How many main sets that rate is based on — thin evidence gets less say. */
  mainSetCount: number
  /** Robust centre of recent session bests on the key hold, on the comparable surface. */
  mainMedian: number | null
  /** Spread of recent bests around their own trend, as a fraction of the median. */
  variability: number | null
  /** True when session-to-session numbers are too noisy to steer on. */
  noisy: boolean
  /** Seconds per week gained on the key hold, within one comparable surface. */
  trendPerWeek: number | null
  /** Last session's key-hold best sat far outside the recent range. */
  lastWasOutlier: boolean
  /** Which surface's history the key-hold signals were read from. */
  keySurface: TrainingSurface | null
  /** True when no history exists on the requested surface and another surface stood in. */
  keySeriesTransferred: boolean
  /** Days since the most recent comparable key-hold evidence, or null with none. */
  daysSinceKeyEvidence: number | null

  /** Direction of pressing accessories (PPPU / pike push-ups). */
  accessoryTrend: 'up' | 'flat' | 'down' | null
  /** Holds are progressing but pressing strength is not — or vice versa. */
  pressingLags: boolean

  /** Fraction of recent sessions that included warm-up work. */
  warmupRate: number
  skippedLastWarmup: boolean

  /** Share of recent main holds self-rated clean (null when never rated). */
  formCleanRate: number | null
  /** How many rated sets that share is based on. */
  formRatedCount: number
  /** The failure the athlete reports most often, if there is a clear one. */
  topFormIssue: { issue: string; count: number; of: number } | null
  /** The athlete rated fewer holds clean across later training days. */
  formDegrading: boolean
  /** Robust centre of camera-measured drift across recent filmed sets. */
  meanWobble: number | null
  /** Typical share of the timer that survived the camera's clean envelope. */
  meanCleanRatio: number | null
  /** How many sets the camera has measured recently. */
  cameraSetCount: number
  /** Confirmed filmed sets, including ones where athlete and camera disagreed. */
  cameraReviewedCount: number
  /** Share of reviewed clips safe enough for the coach to learn from. */
  cameraAgreementRate: number | null
  /**
   * Which way the disagreements go, among confident reviewed clips: the camera
   * finding a fault on a hold the athlete rated Clean, or the athlete rating a
   * hold lower than the camera did — and the camera's most common complaint in
   * the first case. Null when nothing disagrees.
   */
  cameraDisagreement: { cameraStricter: number; athleteStricter: number; topCameraIssue: string | null } | null
  /** Typical camera form score (0–100) across recent filmed sets. */
  meanFormScore: number | null
  /** Form-score points gained per week — quality progress the timer can't see. */
  formScoreTrend: number | null
  /**
   * A criterion the camera keeps failing to see. One blind clip is chance;
   * the same limb missing from most filmed sets is a fixable tripod problem.
   */
  chronicUnseen: { criterion: string; count: number; of: number } | null

  weightKg: number | null
  /** Bodyweight change per week over the last ~8 weeks. */
  weightTrendPerWeek: number | null

  sessionsPerWeek: number
  /** Days since the last max test that actually contained an attempt. */
  daysSinceMaxTest: number | null
  /** Days since a session that was offered a re-test and did not measure the max. */
  daysSinceSkippedRetest: number | null
  /**
   * Calendar days since the most recent attempt at this step's bar (an unlock
   * attempt, a re-test or a max test's attempt — see `isBarAttempt`), when no
   * verified hold in that session reached the bar. Null when nothing has been
   * attempted at the bar on this step, or the latest attempt showed it (a step
   * that asks to see the bar on a second day is not waiting on a failure).
   */
  daysSinceFailedBarAttempt: number | null
  /**
   * The first loaded session after a pain report is still ahead: the latest
   * joint answer is "good", a pain report came before it within
   * `PAIN_RETURN_WINDOW_DAYS`, and no session with main or strength work has
   * been logged since that report. A withdrawn report is not on the timeline,
   * so it never counts. Null otherwise.
   */
  returningFromPain: { daysSincePain: number } | null
  /** Weeks since the last deliberately easy week. */
  weeksSinceDeload: number
  /** True during the seven-day block started by the latest deload session. */
  deloadActive: boolean
  totalSessions: number
  /** Sessions stamped past this device's clock, left out of every signal above. */
  futureSessions: number
}

/**
 * @param freshCheckIn answers given moments ago, before this session is
 * logged — they take precedence so the plan responds immediately.
 */
export function readSignals(state: AppState, now = Date.now(), freshCheckIn?: CheckIn): Signals {
  // A record stamped tomorrow is not recent training. It used to count toward
  // this week's goal and, worse, outrank a real pain report from yesterday.
  const all = [...state.sessions].sort((a, b) => a.startedAt - b.startedAt)
  const sessions = all.filter((s) => s.startedAt <= now + CLOCK_SKEW_MS)
  const futureSessions = all.length - sessions.length
  const step = STEP_BY_ID[state.stepId]
  const keyId = step.keyExerciseId
  const last = sessions[sessions.length - 1]
  const daysBetween = (from: number) =>
    Math.max(0, Math.round((new Date(dayKey(now)).getTime() - new Date(dayKey(from)).getTime()) / DAY))

  let other: { at: number; kind: 'lifting' | ActivityKind } | undefined
  for (const session of state.gym?.sessions ?? []) {
    if (session.startedAt > now + CLOCK_SKEW_MS) continue
    for (const log of session.exercises) for (const set of log.sets) {
      const at = set.at ?? session.startedAt
      if (!set.warmup && set.reps > 0 && at <= now + CLOCK_SKEW_MS && (!other || at > other.at)) other = { at, kind: 'lifting' }
    }
  }
  for (const a of state.gym?.activities ?? []) {
    if (a.minutes > 0 && a.at <= now + CLOCK_SKEW_MS && (!other || a.at > other.at)) other = { at: a.at, kind: a.kind }
  }
  const lastTrainingAt = Math.max(last?.startedAt ?? -Infinity, other?.at ?? -Infinity)
  const restDays = Number.isFinite(lastTrainingAt) ? daysBetween(lastTrainingAt) : NEVER_DAYS
  const yesterday = new Date(addDays(now, -1)).setHours(0, 0, 0, 0)
  const recentHardSport = sportBetween(state.gym, yesterday, now + 1).filter(isHardSport).at(-1)
  const viewedSkill = skillOfStep(state.stepId)
  const lastLoadOfSkill = [...sessions].reverse().find((s) => sessionLoadsSkill(s, viewedSkill))
  const skillRestDays = lastLoadOfSkill ? daysBetween(lastLoadOfSkill.startedAt) : NEVER_DAYS

  // ——— Training load: what recovery actually depends on ———
  const lastLoaded = [...sessions].reverse().find(isHardSession)
  const daysSinceLoaded = lastLoaded ? daysBetween(lastLoaded.startedAt) : NEVER_DAYS
  const lastLoadedRpe = lastLoaded?.rpe

  const monthAgo = now - 28 * DAY
  const monthSessions = sessions.filter((s) => s.startedAt >= monthAgo)
  const chronicTotal = monthSessions.reduce((t, s) => t + strainOf(s), 0)
  // Divided over the days actually logged, not a flat 28: someone in their
  // first fortnight would otherwise read as ~2× "over their own normal" for
  // training at a perfectly steady cadence, and get technique days forever.
  const oldestMonth = monthSessions.length ? Math.min(...monthSessions.map((s) => s.startedAt)) : now
  const chronicSpanDays = Math.min(28, Math.max(7, (now - oldestMonth) / DAY))
  const chronicDailyStrain = monthSessions.length >= 4 ? chronicTotal / chronicSpanDays : null
  // Acute load: strain decayed with a 2-day half-life, so yesterday's session
  // weighs on today and last week's barely registers.
  const acute = sessions
    .filter((s) => s.startedAt >= now - 7 * DAY)
    .reduce((t, s) => t + strainOf(s) * 0.5 ** (Math.max(0, now - s.startedAt) / (2 * DAY)), 0)
  // A "typical" acute value is ~2.5 days' worth of chronic load.
  const readinessLoad =
    chronicDailyStrain !== null && chronicDailyStrain > 5 ? acute / (chronicDailyStrain * 2.5) : null

  // ——— Left/right balance on unilateral work ———
  const preferred = defaultSurface(state.profile.equipment, state.profile.preferredSurface)
  const sidePractice = EXERCISE_BY_ID[keyId]?.perSide ? unilateralPractice(sessions, now, preferred).get(keyId) : undefined
  const sideGap = sidePractice?.gap ?? null

  // ——— Key-hold training performance, measured robustly ———
  // This is deliberately broader than progression credit. Unlocks remain
  // camera-strict; ordinary target and fatigue decisions can learn from a
  // logged timer result unless trusted camera evidence says to cap it. It is
  // read from ONE comparable surface: pooling floor and parallette holds
  // manufactured trends out of two flat series.
  const series = learningSeries({ sessions }, state.stepId, preferred)
  // Measurements only, from the eight weeks before the latest one. A session
  // whose best hold stopped at its target call logged whatever was prescribed
  // — 0.7× on a technique day, 1.25× on an intensity day — so read as data, a
  // noise-free athlete gaining every session was called noisy (withholding
  // the unlock attempt they had earned), "going backwards" and stalled. The
  // window runs from the latest measurement, not the clock: an athlete who
  // measures every few weeks keeps their context, and since noise no longer
  // holds back the re-test, a new measurement always comes — after which
  // scatter from months before stops counting (six scattered holds once kept
  // an athlete "noisy" for good). With too few, the spread and the trend are
  // unknown, never flat.
  const measured = series.points.filter((p) => p.cappedAt === undefined)
  const lastMeasuredAt = measured.length ? measured[measured.length - 1].at : 0
  const withKey = measured.filter((p) => lastMeasuredAt - p.at <= MEASURED_WINDOW_DAYS * DAY)
  // One instrument at a time, like one surface: with three camera readings in
  // the window, the spread and the trend come from those alone. A slow
  // walker's unfilmed max holds read two seconds long, and a filmed reading
  // after them looked like a decline — a stall called on someone gaining.
  const byCamera = withKey.filter((p) => p.camera)
  const readable = byCamera.length >= 3 ? byCamera : withKey
  const recentBests = readable.slice(-6).map((p) => p.value)
  const mainMedian = median(recentBests)
  const spread = spreadAroundTrend(readable.slice(-6))
  const variability = mainMedian && mainMedian > 0 && spread !== null ? spread / mainMedian : null
  // Isometrics swing day to day; past ~22% deviation the signal is mostly noise.
  const noisy = variability !== null && variability > NOISY_SPREAD && recentBests.length >= 3
  const trendPerWeek = slopePerWeek(readable.slice(-6))
  // A floor is still evidence the key hold was trained.
  const latestKey = series.points[series.points.length - 1]
  const daysSinceKeyEvidence = latestKey ? daysBetween(latestKey.at) : null

  // Hit rate from the most recent session that actually trained the key hold,
  // not the literal last session — a wrist day in between used to null this
  // out and silently skip the target adjustment.
  //
  // Only working sets have a target to hit. A max effort at the bar — a max
  // test, an unlock attempt, a re-test — falling short is a measurement: read
  // as a miss, every max test was followed by "most sets fell short — easing
  // the target back", cutting the target it had just re-measured.
  let mainHitRate: number | null = null
  let mainSetCount = 0
  let partialMainDose: { completed: number; planned: number } | undefined
  const workingSetsOf = (s: Session) =>
    unfinishedHoldSample(s, state.stepId) ? [] : keySetsOf(s, keyId, 'main').filter((set) =>
      !isBarAttempt(set, state.stepId) && !endedForNonCapacityReason(set))
  // On this step only: after a step change the last session holding the new
  // key exercise is the one that practised it as next-shape attempts — maximal
  // efforts against the next bar — and read as working sets they made every
  // promotion's first plan "most sets fell short — the target eases 5s → 2s".
  const lastRelevant = [...sessions]
    .reverse()
    .find(
      (s) =>
        s.stepId === state.stepId &&
        s.workoutName !== 'Quick Log' &&
        s.workoutKind !== 'micro' &&
        now - s.startedAt <= 14 * DAY &&
        // A max test's sets all target the bar, so it has none and is passed.
        (workingSetsOf(s).length > 0 || (s.completion === 'partial' && (s.plannedMainRounds?.[keyId] ?? 0) > 0)),
    )
  // The coach's own last working target: a template's fixed numbers (Setup
  // Practice's 6s, Quick Ten's 10s) are not one, and quoted as "the working
  // target moves 6s → 10s" they described a target that had in fact fallen.
  const lastCoachSession = [...sessions]
    .reverse()
    .find(
      (s) =>
        s.stepId === state.stepId &&
        s.workoutKind === 'auto' &&
        s.baseTargetSec !== undefined &&
        s.workoutName !== 'Quick Log' &&
        now - s.startedAt <= 14 * DAY &&
        workingSetsOf(s).length > 0,
    )
  const coachTargets = lastCoachSession ? workingSetsOf(lastCoachSession).map((set) => set.target).filter((t) => t > 0) : []
  const lastWorkingTarget: number | null = coachTargets.length ? Math.max(...coachTargets) : null
  const lastWorkingTargetAt = lastWorkingTarget !== null && lastCoachSession ? lastCoachSession.startedAt : null
  if (lastRelevant) {
    const mains = workingSetsOf(lastRelevant)
    mainSetCount = mains.length
    const attempted = keySetsOf(lastRelevant, keyId, 'main').filter((set) => !isBarAttempt(set, state.stepId)).length
    if (lastRelevant.completion === 'partial') {
      const pending = lastRelevant.remaining?.blocks.filter((b) => b.section === 'main' && b.exerciseId === keyId && !b.retest && b.role !== 'attempt' && b.role !== 'assisted')
        .reduce((n, b) => n + b.sets, 0) ?? 0
      const planned = lastRelevant.plannedMainRounds?.[keyId] ?? attempted + pending
      if (planned > attempted) partialMainDose = { completed: attempted, planned }
    }
    // A hold stopped at its target call reached the target, even when the fixed
    // walk-back allowance logs it a little under.
    if (mains.length) mainHitRate = mains.filter((s) => capacityReading(s) >= s.target).length / mains.length
  }

  // An outlier is a value far outside the robust range of the ones just
  // before it — the latest session's own measurement, against measurements
  // from the four weeks before it. Against readings from months earlier, a
  // re-test after weeks of holds stopped at the call is just progress.
  let lastWasOutlier = false
  const lastPoint = series.points[series.points.length - 1]
  if (lastPoint && lastPoint.cappedAt === undefined) {
    const prior = withKey
      .slice(0, -1)
      .filter((p) => lastPoint.at - p.at <= 28 * DAY)
      .slice(-4)
      .map((p) => p.value)
    const pm = median(prior)
    const pmad = mad(prior)
    if (prior.length >= 3 && pm !== null && pmad !== null && pmad > 0) {
      lastWasOutlier = Math.abs(lastPoint.value - pm) > Math.max(3, 3.5 * pmad)
    }
  }

  // ——— Accessory pressing work ———
  // The planche's pressing accessories, or the strength movements of whichever
  // skill this state is read as — a lever's rows and pull-ups, a flag's negatives.
  const pressIds =
    viewedSkill === 'planche'
      ? ['pppu', 'pike-pushup', 'tuck-planche-pushup', 'pushup', 'dip']
      : [...workSets(viewedSkill).strength]
  const recentPressSessions = sessions.slice(-12)
  const pressId =
    pressIds
      .map((id) => ({
        id,
        count: recentPressSessions.filter((s) => bestIn(s, id) > 0).length,
      }))
      .sort((a, b) => b.count - a.count)[0]?.id ?? pressIds[0]
  // Compare one repeated movement with itself. Raw reps from push-ups, dips
  // and PPPUs are not interchangeable strength units.
  //
  // And only sessions that measured something. The rep screen starts at the
  // prescribed number, so a session whose best set is exactly its target says
  // "at least this many" — the prescription echoed back. Read as data, a run of
  // target hits was a flat pressing trend: the coach then diagnosed a strength
  // ceiling and added pressing volume for anyone who simply did what they were
  // asked. With too few real readings the trend is unknown, not flat.
  const pressPoints = recentPressSessions
    .map((s) => {
      const sets = s.sets.filter((x) => x.exerciseId === pressId && x.value > 0)
      if (sets.length === 0) return null
      const top = sets.reduce((a, b) => (b.value > a.value ? b : a))
      return top.value === top.target ? null : { at: s.startedAt, value: top.value }
    })
    .filter((p): p is { at: number; value: number } => p !== null)
  const pressSlope = slopePerWeek(pressPoints)
  const accessoryTrend: Signals['accessoryTrend'] =
    pressSlope === null ? null : pressSlope > 0.15 ? 'up' : pressSlope < -0.15 ? 'down' : 'flat'
  // Holds stalling while pressing also stalls points at a strength ceiling.
  const pressingLags =
    accessoryTrend === 'flat' && trendPerWeek !== null && trendPerWeek <= 0.2 && pressPoints.length >= 3

  // ——— Form quality, the only non-numeric signal available ———
  const ratingsByDay = new Map<string, SetLog[]>()
  for (const session of sessions.slice(-8)) {
    const sets = session.sets.filter((set) => set.exerciseId === keyId && set.section === 'main' && humanRating(set.form))
    if (!sets.length) continue
    const day = dayKey(session.startedAt)
    ratingsByDay.set(day, [...(ratingsByDay.get(day) ?? []), ...sets])
  }
  const ratedDays = [...ratingsByDay.values()]
  const ratedSets = ratedDays.flat()
  const formCleanRate = ratedSets.length
    ? ratedSets.filter((x) => x.form!.rating === 'clean').length / ratedSets.length
    : null
  // Counts both what the athlete reported and what the camera measured. The
  // camera's reading survives even when a set was never rated, so a recurring
  // fault is not invisible just because the rest screen was skipped.
  // Weight decides what surfaces; the count is what gets reported. Reporting
  // the weight as a set count understates how often something actually
  // happened — five camera-detected faults are five sets, not three.
  const issueWeight = new Map<string, number>()
  const issueSets = new Map<string, number>()
  const bump = (i: string, w: number) => {
    issueWeight.set(i, (issueWeight.get(i) ?? 0) + w)
    issueSets.set(i, (issueSets.get(i) ?? 0) + 1)
  }
  const cameraSets = sessions
    .slice(-8)
    .flatMap((s) =>
      s.sets.filter(
        (x) =>
          x.exerciseId === keyId &&
          x.form?.auto &&
          !x.form.auto.malformed &&
          Array.isArray(x.form.auto.issues) &&
          x.section === 'main',
      ),
    )
  const trustedCameraSets = cameraSets.filter(trustedCameraEvidence)
  const reviewedCameraSets = cameraSets.filter((set) => set.form?.confirmed === true)
  const cameraAgreementRate =
    reviewedCameraSets.length >= 3
      ? reviewedCameraSets.filter(trustedCameraEvidence).length / reviewedCameraSets.length
      : null
  // Low-confidence and repaired readings are not disagreements, just weak
  // evidence; count only clips where both sides gave a real answer.
  let cameraStricter = 0
  let athleteStricter = 0
  const strictIssues = new Map<string, number>()
  for (const set of reviewedCameraSets) {
    const auto = set.form!.auto!
    if (auto.confidence < 0.5 || set.repaired?.some((field) => field.startsWith('form'))) continue
    const athleteClean = set.form!.rating === 'clean'
    const cameraClean = auto.issues.length === 0 && (auto.cleanRatio ?? 1) >= 0.8
    if (athleteClean && !cameraClean) {
      cameraStricter++
      for (const issue of auto.issues) strictIssues.set(issue, (strictIssues.get(issue) ?? 0) + 1)
    } else if (!athleteClean && cameraClean) {
      athleteStricter++
    }
  }
  const topStrict = [...strictIssues.entries()].sort((a, b) => b[1] - a[1])[0]
  const cameraDisagreement =
    cameraStricter + athleteStricter > 0
      ? { cameraStricter, athleteStricter, topCameraIssue: topStrict ? topStrict[0] : null }
      : null
  for (const s of cameraSets) {
    // Never count the same fault twice. Athlete-reported issues are strongest;
    // camera-only issues join coaching only after the athlete reviewed the set
    // and broadly agreed. A disputed model guess stays visible in the replay,
    // but never becomes a training prescription.
    const athleteIssues = s.form?.issues ?? []
    if (s.form?.confirmed !== false && athleteIssues.length) {
      for (const i of athleteIssues) bump(i, 1)
    } else if (trustedCameraEvidence(s)) {
      for (const i of s.form!.auto!.issues) bump(i, 0.75)
    }
  }
  for (const s of ratedSets.filter((s) => !s.form?.auto)) {
    for (const i of s.form?.issues ?? []) bump(i, 1)
  }
  const topEntry = [...issueWeight.entries()].sort((a, b) => b[1] - a[1])[0]
  const reviewedEvidenceCount = new Set([...ratedSets, ...trustedCameraSets]).size
  const topIssueCount = topEntry ? (issueSets.get(topEntry[0]) ?? 0) : 0
  // More clips should create consensus, not more lottery tickets for a false
  // warning. Once four or more reviewed sets exist, a camera limiter must
  // recur in at least 40% of them before it can shape accessory work.
  const topFormIssue =
    topEntry &&
    topEntry[1] >= 1.5 &&
    topIssueCount >= 2 &&
    (reviewedEvidenceCount < 4 || topIssueCount / reviewedEvidenceCount >= 0.4)
      ? { issue: topEntry[0], count: topIssueCount, of: reviewedEvidenceCount }
      : null

  // Movement against the hands the camera saw, across recent filmed sets.
  // Only judge-v4 `drift` counts: the older picture-frame `wobble` mixed the
  // phone's own movement into the athlete's and sits on a different scale.
  const drifts = trustedCameraSets
    .map((s) => s.form!.auto!.drift)
    .filter((w): w is number => w !== undefined)
  const meanWobble = drifts.length >= 3 ? median(drifts) : null
  const cleanRatios = trustedCameraSets
    .map((s) => verifiedCleanRatio(s.form!.auto))
    .filter((ratio): ratio is number => ratio !== undefined)
  const meanCleanRatio = cleanRatios.length >= 3 ? median(cleanRatios) : null

  // Camera form scores over time: seconds can flatline while the position
  // quietly improves (or rot while seconds climb) — this is the quality axis.
  const scorePoints = trustedCameraSets
    .map((s) => ({ at: s.at, value: s.form!.auto!.score }))
    .filter((p): p is { at: number; value: number } => p.value !== undefined)
  const meanFormScore = scorePoints.length >= 3 ? median(scorePoints.map((point) => point.value)) : null
  const formScoreTrend = robustSlopePerWeek(scorePoints)

  // The criterion the camera most often could not see. Majority-of-sets is the
  // bar: below that it is framing luck, above it the phone placement itself is
  // the thing to coach.
  const unseenCounts = new Map<string, number>()
  for (const s of cameraSets) {
    for (const u of s.form!.auto!.unseen ?? []) unseenCounts.set(u, (unseenCounts.get(u) ?? 0) + 1)
  }
  const topUnseen = [...unseenCounts.entries()].sort((a, b) => b[1] - a[1])[0]
  const chronicUnseen =
    topUnseen && cameraSets.length >= 3 && topUnseen[1] / cameraSets.length >= 0.6
      ? { criterion: topUnseen[0], count: topUnseen[1], of: cameraSets.length }
      : null
  // A last set that slipped is information about that workout. Compare separate
  // training days before identifying a change across visits.
  const half = Math.floor(ratedDays.length / 2)
  const cleanIn = (arr: typeof ratedSets) =>
    arr.length >= 2 ? arr.filter((x) => x.form!.rating === 'clean').length / arr.length : null
  const earlyClean = cleanIn(ratedDays.slice(0, half).flat())
  const lateClean = cleanIn(ratedDays.slice(half).flat())
  const formDegrading =
    earlyClean !== null && lateClean !== null && lateClean < earlyClean - 0.25 && (trendPerWeek ?? 0) >= 0

  // ——— Bodyweight ———
  const weights = state.measurements.filter((m) => m.weightKg !== undefined)
  const weightKg = weights.length ? weights[weights.length - 1].weightKg! : null
  const weightTrendPerWeek = slopePerWeek(
    weights.slice(-8).map((m) => ({ at: m.at, value: m.weightKg! })),
  )

  // ——— Adherence ———
  // A warm-up is skipped only where one belonged: before loaded straight-arm
  // work. Counting every session meant a one-set Quick Log, the Wrist Prep
  // routine or a core session — none of which has a warm-up block — made the
  // next plan announce that warm-ups were being skipped.
  // Loaded means planche work or this step's key hold (Foundations' key hold
  // is a scapula exercise). Wrist preparation done before it counts as the
  // warm-up: the Wrist Prep routine opens with exactly that, in its main block.
  const hadLoadedPlanche = (s: Session) =>
    s.workoutName !== 'Quick Log' &&
    s.sets.some(
      (x) =>
        x.section !== 'warmup' &&
        x.section !== 'cooldown' &&
        x.value > 0 &&
        (x.exerciseId === keyId || isSkillWork(EXERCISE_BY_ID[x.exerciseId])),
    )
  const warmedUp = (s: Session) =>
    s.sets.some(
      (x) => x.section === 'warmup' || (x.section !== 'cooldown' && EXERCISE_BY_ID[x.exerciseId]?.category === 'wrist'),
    )
  const recentLoadedTen = sessions.filter(hadLoadedPlanche).slice(-10)
  const withWarmup = recentLoadedTen.filter(warmedUp)
  const warmupRate = recentLoadedTen.length ? withWarmup.length / recentLoadedTen.length : 1
  const lastPlancheSession = recentLoadedTen[recentLoadedTen.length - 1]
  const skippedLastWarmup = lastPlancheSession ? !warmedUp(lastPlancheSession) : false

  const fourWeeksAgo = now - 28 * DAY
  // A minimum dose is not a training session for frequency's sake: six minutes
  // of short holds must not read as "training as often as planned".
  const recentCount = sessions.filter((s) => s.startedAt >= fourWeeksAgo && countsSkillDay(s)).length
  // Over the weeks actually trained, up to four — the same fix the chronic
  // load needed. Dividing a fortnight's history by four weeks told a new
  // athlete training three times a week that they averaged 1.5: "training
  // less than you planned" from their second week, and a plateau blamed on
  // frequency for anyone whose history had only just reached three weeks.
  const historyWeeks = sessions.length ? (now - sessions[0].startedAt) / (7 * DAY) : 0
  const sessionsPerWeek = recentCount / Math.min(4, Math.max(1, historyWeeks))

  // Only a test with an attempt in it counts as a test. Saving the warm-ups of
  // a skipped test used to reset this clock and hide the next re-test prompt.
  // A max test, or a max hold at the bar inside a session: either measured it —
  // on this step. The test that unlocked a step measured the old hold, and
  // counted, it left the new one on its conservative start for three weeks.
  const lastTest = [...sessions].reverse().find((s) => s.stepId === state.stepId && measuredMaxIn(s))
  const daysSinceMaxTest = lastTest ? Math.round((now - lastTest.startedAt) / DAY) : null
  const lastSkippedRetest = [...sessions].reverse().find((s) => s.retestOffered === true && !measuredMaxIn(s))
  const daysSinceSkippedRetest = lastSkippedRetest ? Math.round((now - lastSkippedRetest.startedAt) / DAY) : null
  // The latest attempt at this step's bar, and whether that session showed the
  // bar. Set logs keep no role, so the target says which holds were attempts.
  // Counted in calendar days: an attempt on Monday evening is a week old on
  // the next Monday morning, which is when an athlete on fixed weekdays trains.
  const lastBarAttempt = [...sessions]
    .reverse()
    .find((s) => s.stepId === state.stepId && s.sets.some((set) => isBarAttempt(set, state.stepId)))
  const daysSinceFailedBarAttempt =
    lastBarAttempt && qualifyingProgress({ sessions: [lastBarAttempt] }, state.stepId).value < step.unlockSec
      ? daysBetween(lastBarAttempt.startedAt)
      : null

  // A deload session is one named for it (the Deload Flow template) or one the
  // coach scheduled as part of an easy week. Its own were named for their
  // strategy ("Tuck Planche · Technique") and kept enough of the session to
  // sit above the light-week line below, so the coach never saw its own easy
  // week: on 20–30 minute sessions 21 of 36 sessions became deload days.
  const isDeloadSession = (s: Session) => s.plannedDeload === true || s.workoutName.toLowerCase().includes('deload')
  const lastDeload = [...sessions].reverse().find(isDeloadSession)
  // An easy week counts whatever it was called.
  //
  // Recognising only the "Deload Flow" template meant an athlete who backed
  // off in their own way — a light week, a holiday, one session instead of
  // four — was recorded as never having deloaded. Since the fallback measured
  // weeks since their *first ever session*, that number only grew, and past
  // five weeks the coach prescribed a deload on every session from then on,
  // permanently. The point of a deload is the drop in load, not the name on
  // the workout, so a week whose training load fell well below this athlete's
  // own normal is counted as one.
  const weeklyStrain = new Map<number, number>()
  for (const s of sessions) {
    const week = weekStart(s.startedAt)
    weeklyStrain.set(week, (weeklyStrain.get(week) ?? 0) + strainOf(s))
  }
  const currentWeek = weekStart(now)
  // Walk the calendar, not just the weeks that happen to contain sessions: a
  // week off is the most complete deload there is, and it leaves no entry.
  // Walk it *backwards* from last week. A bounded scan that started at the
  // oldest week stopped after five years and never reached the newest weeks —
  // so a light week last month was invisible to anyone with a long history.
  const firstWeek = sessions.length ? weekStart(sessions[0].startedAt) : currentWeek
  const spanned: { week: number; strain: number }[] = []
  for (let week = addDays(currentWeek, -7); week >= firstWeek; week = addDays(week, -7)) {
    spanned.push({ week, strain: weeklyStrain.get(week) ?? 0 })
    if (spanned.length >= 260) break
  }
  const typicalWeek = median(spanned.map((w) => w.strain).filter((s) => s > 0)) ?? 0
  const lastEasyWeek =
    typicalWeek > 0
      ? spanned.filter((w) => w.strain <= typicalWeek * 0.6).sort((a, b) => b.week - a.week)[0]?.week
      : undefined
  const lastEaseAt = Math.max(lastDeload?.startedAt ?? 0, lastEasyWeek ?? 0)
  const weeksSinceDeload = lastEaseAt
    ? Math.floor((now - lastEaseAt) / (7 * DAY))
    : Math.floor((now - (sessions[0]?.startedAt ?? now)) / (7 * DAY))
  let deloadActive = false
  if (lastDeload && now - lastDeload.startedAt < 7 * DAY) {
    const lastIndex = sessions.indexOf(lastDeload)
    let blockStart = lastDeload.startedAt
    for (let i = lastIndex - 1; i >= 0; i--) {
      if (!isDeloadSession(sessions[i])) break
      blockStart = sessions[i].startedAt
    }
    deloadActive = now - blockStart < 7 * DAY
  }

  // ——— Joint reports, from every source ———
  const timeline = readinessTimeline({ ...state, sessions }, now, freshCheckIn)
  const lastCheckIn = timeline[timeline.length - 1]
  const daysSinceCheckIn = freshCheckIn ? 0 : lastCheckIn ? Math.round((now - lastCheckIn.at) / DAY) : null

  // ——— The first loaded session after a pain report ———
  //
  // "Good" after pain says the joint is quiet at rest; it does not say it has
  // been loaded since. Read from the most recent pain report rather than only
  // the answer before today's, so answering the check-in twice (a discarded
  // session in between) does not make the first session back an ordinary one.
  // Loaded means main or strength work that was actually done — the pain-safe
  // session has neither — in a session begun after the report: the session a
  // report was made in the middle of is not a session back from it.
  const lastPain = [...timeline].reverse().find((answer) => answer.joints === 'pain')
  const loadedSince = (from: number) =>
    sessions.some(
      (s) =>
        s.startedAt > from &&
        s.sets.some((set) => (set.section === 'main' || set.section === 'strength') && set.value > 0),
    )
  const returningFromPain: Signals['returningFromPain'] =
    lastCheckIn?.joints === 'good' &&
    lastPain !== undefined &&
    daysBetween(lastPain.at) <= PAIN_RETURN_WINDOW_DAYS &&
    !loadedSince(lastPain.at)
      ? { daysSincePain: daysBetween(lastPain.at) }
      : null

  // ——— A complaint that is not settling ———
  //
  // Deliberately looks across check-ins rather than at the latest one. The
  // rails elsewhere already handle "it hurts today"; this catches the slower
  // and more expensive pattern — the same region flagged again and again while
  // the athlete keeps training through it, which is how a niggle becomes three
  // months off. Fresh answers are included so a report made moments ago counts
  // toward the run immediately, and reports made outside a saved session (a
  // discarded session's check-in, onboarding) count like any other.
  const recentCheckIns = timeline
    .filter((c) => c.source !== 'fresh' && now - c.at <= 28 * DAY)
    .slice(-6)
    .concat(timeline.filter((c) => c.source === 'fresh'))
  let persistentComplaint: Signals['persistentComplaint'] = null
  if (recentCheckIns.length >= 3) {
    const counts = new Map<BodyRegion, number>()
    for (const c of recentCheckIns) {
      if (c.joints === 'good') continue
      for (const r of c.regions ?? []) counts.set(r, (counts.get(r) ?? 0) + 1)
    }
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]
    if (top && top[1] >= 3 && top[1] / recentCheckIns.length >= 0.5) {
      // Worsening = the complaint escalated from niggle to pain across the run.
      const flagged = recentCheckIns.filter((c) => (c.regions ?? []).includes(top[0]))
      const firstHalf = flagged.slice(0, Math.floor(flagged.length / 2))
      const lastHalf = flagged.slice(Math.floor(flagged.length / 2))
      const painShare = (list: ReadinessAnswer[]) =>
        list.length ? list.filter((c) => c.joints === 'pain').length / list.length : 0
      persistentComplaint = {
        region: top[0],
        count: top[1],
        of: recentCheckIns.length,
        worsening: painShare(lastHalf) > painShare(firstHalf),
      }
    }
  }

  return {
    restDays,
    ...(other && other.at >= (lastLoaded?.startedAt ?? last?.startedAt ?? 0) ? { otherTraining: { kind: other.kind, daysAgo: daysBetween(other.at) } } : {}),
    ...(recentHardSport ? { recentHardSport } : {}),
    skillRestDays,
    gapDays: lastLoadOfSkill ? skillRestDays : restDays,
    lastRpe: last?.rpe,
    daysSinceLoaded,
    hasLoadedSession: lastLoaded !== undefined,
    lastLoadedRpe,
    lastLoadedWasTest: lastLoaded ? testWasAttempted(lastLoaded) : false,
    readinessLoad,
    chronicDailyStrain,
    sideGap,
    ...(sidePractice && sidePractice.reason !== 'gap' ? { owedSide: sidePractice.firstSide } : {}),
    lastCheckIn,
    daysSinceCheckIn,
    persistentComplaint,
    mainHitRate,
    ...(partialMainDose ? { partialMainDose } : {}),
    lastWorkingTarget,
    lastWorkingTargetAt,
    mainSetCount,
    mainMedian,
    variability,
    noisy,
    trendPerWeek,
    lastWasOutlier,
    keySurface: series.surface,
    keySeriesTransferred: series.transferred,
    daysSinceKeyEvidence,
    accessoryTrend,
    pressingLags,
    formCleanRate,
    formRatedCount: ratedSets.length,
    topFormIssue,
    meanWobble,
    meanCleanRatio,
    cameraSetCount: trustedCameraSets.length,
    cameraReviewedCount: reviewedCameraSets.length,
    cameraAgreementRate,
    cameraDisagreement,
    meanFormScore,
    formScoreTrend,
    chronicUnseen,
    formDegrading,
    weightKg,
    weightTrendPerWeek,
    warmupRate,
    skippedLastWarmup,
    sessionsPerWeek,
    daysSinceMaxTest,
    daysSinceSkippedRetest,
    daysSinceFailedBarAttempt,
    returningFromPain,
    weeksSinceDeload,
    deloadActive,
    totalSessions: sessions.length,
    futureSessions,
  }
}

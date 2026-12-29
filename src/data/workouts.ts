import type {
  AppState,
  Block,
  BlockRole,
  BodyRegion,
  CheckIn,
  EquipmentId,
  SkillId,
  StepId,
  StrategyId,
  Workout,
  WorkoutRequest,
} from '../types'
import { needsYouthWarmup, youthWarmup, YOUTH_WARMUP_NOTE } from './youthWarmup'
import { conservative } from '../lib/gym/draft'
import { hold, reps } from './blocks'
import { EXERCISE_BY_ID } from './exercises'
import { skillOfStep, STEP_BY_ID, stepAfter, stepBefore, stepForKeyExercise } from './progressions'
import { defaultSurface, equipmentLabel, equipmentPhrase, kitNeedsPhrase } from './equipment'
import { PRESS_LADDER, pressingChoiceFor } from './pressing'
import { missingKit, ownsKit, SKILLS } from './skills'
import { skillSession, skillWarmup } from './skillSession'
import { mixedSession } from './mixedSession'
import { BRIDGE_SHARE, bridgeStatus, capacityOn } from '../lib/bridge'
import { reportedHold } from '../lib/assessment'
import { buildPlan, cappedBase, cappedTarget, STRATEGY_BY_ID, type CoachPlan, type PlanContext, type WarmupLevel } from '../lib/coach'
import { median, unilateralPractice } from '../lib/signals'
import { capacityReading, cleanOrUnrated, comparableSupportSet, humanRating, isBarAttempt, learningSeries, measuredLevel, MEASUREMENT_FRESH_DAYS, recentSideCapacity, stoppedAtTarget, unfinishedSkillExercise } from '../lib/progression'
import { dayKey } from '../lib/time'
import { strictPracticeBlock, recentPushups, skillPullupBlocks, type PushupEvidence } from '../lib/skillBodyweight'
import { firstPikeProgress, pikePreparationCue, pikeWorkingBlock } from '../lib/pikeProgression'
import { leadInSecondsFor, stopLatencySecondsFor } from '../lib/sessionTiming'
import { adaptiveTarget, workingTargetSec } from '../lib/workingTarget'
import { skillView, stepOfSkill, wholeState } from '../lib/skills'
import { readSkillRoutine, routineBlock } from '../lib/skillRoutine'
import { lineupFor, type LineupEntry } from '../lib/lineup'
import { atPlanPlace, skillWorkoutKit, skillWorkoutSurface } from '../lib/plan/trainingPlace'
import { holdRestWindow, recentGymWork } from '../lib/plan/restWindow'
import { restFamilyOf } from '../lib/plan/load'
import { equivalentGymExercise } from './gym/exercises'

const DAY = 86_400_000

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v))
}

/**
 * Unilateral work is stored as two rounds per set — left then right — so the
 * player can label each side and both get logged separately.
 */
export function withSides(blocks: Block[]): Block[] {
  return blocks.map((b) =>
    EXERCISE_BY_ID[b.exerciseId]?.perSide
      ? { ...b, sets: b.sets * 2, ...(b.reach ? { reach: b.reach * 2 } : {}) }
      : b,
  )
}

/**
 * How a block reads in a plan list. Unilateral blocks are stored doubled, so
 * showing the raw count would claim twice the rounds actually prescribed.
 */
export function describeBlock(b: Block): string {
  const perSide = EXERCISE_BY_ID[b.exerciseId]?.perSide
  const rounds = perSide ? Math.ceil(b.sets / 2) : b.sets
  const target = b.target.kind === 'hold' ? `${b.target.sec}s` : `${b.target.reps}`
  return `${rounds}×${target}${perSide ? ' / side' : ''}`
}

/** The single work target worth surfacing before a session starts. */
export function primaryTargetBlock(workout: Workout): Block | undefined {
  // The key hold, not merely the first main block: next-shape attempts and an
  // unlock attempt come first in the session but are not today's target. In a
  // session that mixes skills it is the lead skill's hold, wherever balance
  // practice for another skill sits in the running order.
  const lead = workout.skills?.[0]
  // A ladder day's target is the rung it opens with, not the practice hold.
  if (workout.request?.focus === 'ladder') {
    const rung = workout.blocks.find((block) => block.role === 'press' && block.section !== 'warmup')
    if (rung) return rung
  }
  return (
    (lead ? workout.blocks.find((block) => block.role === 'skill' && block.skill === lead) : undefined) ??
    workout.blocks.find((block) => block.role === 'skill') ??
    workout.blocks.find((block) => block.section === 'main') ??
    workout.blocks.find((block) => block.section === 'strength') ??
    workout.blocks.find((block) => block.section !== 'warmup' && block.section !== 'cooldown') ??
    workout.blocks[0]
  )
}

/** Human-readable target for the preview and setup screens. */
export function describeTarget(block: Block): string {
  const perSide = EXERCISE_BY_ID[block.exerciseId]?.perSide
  const target = block.target.kind === 'hold' ? `${block.target.sec}s hold` : `${block.target.reps} reps`
  return `${target}${perSide ? ' each side' : ' each set'}`
}

/**
 * Rounds as the athlete counts them: a unilateral block stored as four rounds
 * is two sets. Keeps the "N sets" badge consistent with the block list.
 */
export function countRounds(blocks: Block[]): number {
  return blocks.reduce(
    (n, b) => n + (EXERCISE_BY_ID[b.exerciseId]?.perSide ? Math.ceil(b.sets / 2) : b.sets),
    0,
  )
}

export function estimateMinutes(
  blocks: Block[],
  calibratedStopLatencySec = 2.3,
  phoneWithinReach = false,
): number {
  // Starting/stopping the timer and changing position costs real time even
  // with the phone nearby. Exported sessions showed the old work+rest-only
  // estimate was consistently optimistic, so budget a small transition per
  // set rather than pretending every movement begins instantly.
  const transitionSec = phoneWithinReach ? 6 : 8
  let sec = 0
  let remaining = blocks.reduce((total, block) => total + block.sets, 0)
  for (const b of blocks) {
    const work = b.target.kind === 'hold' ? b.target.sec : b.target.reps * 3
    const setup =
      b.target.kind === 'hold'
        ? leadInSecondsFor(b.exerciseId) +
          stopLatencySecondsFor(b.exerciseId, calibratedStopLatencySec, phoneWithinReach)
        : 0
    for (let set = 0; set < b.sets; set++) {
      sec += work + setup + transitionSec
      remaining -= 1
      // The player rests between blocks too, but never after the final set.
      if (remaining > 0) sec += b.restSec
    }
  }
  return Math.max(5, Math.round(sec / 60))
}

// ————————————————————————————— Adaptive engine —————————————————————————————
// Day type, rest, warm-up level and emphasis all come from the coach's plan
// (src/lib/coach.ts). This module only assembles blocks from that plan.

export { adaptiveTarget }

/**
 * The most the athlete has shown they can hold on this step's key exercise,
 * on the comparable surface — or undefined when nothing has been measured.
 * Working targets may be scaled by strategy, but never past this.
 */
export function observedCapacity(state: AppState, stepId: StepId, now = Date.now()): number | undefined {
  return capacityOn(state, stepId, now)
}

/**
 * Easier versions the planner may swap in when an athlete's *reported*
 * capacity is below what the default block asks for. A regression is a
 * different exercise with its own records, never the same one at a lower
 * number dressed up as progress.
 */
function regressionFor(exerciseId: string, state: AppState, now: number, strictPushups?: PushupEvidence): string | undefined {
  switch (exerciseId) {
    case 'pushup':
      return 'knee-pushup'
    case 'pppu': {
      // Someone with a solid set of push-ups regresses to push-ups; someone
      // without one regresses further — read from what they log, once they
      // do, so knee push-ups lead on to push-ups.
      const pushups = accessoryCapacity(state, 'pushup', now, strictPushups)
      return pushups && pushups.value >= (pushups.source === 'strict' ? 1 : 5) ? 'pushup' : 'knee-pushup'
    }
    case 'hollow-hold':
      return 'tuck-hollow-hold'
    case 'hanging-leg-raise':
      return 'hanging-knee-raise'
    default:
      return undefined
  }
}

/**
 * Most an accessory progresses to before the next harder variation is the
 * better use of the time. Reps for rep work, seconds for holds. Coaching
 * convention: past these, add difficulty (a deeper lean, the next press on the
 * ladder) rather than more of the same.
 */
const ACCESSORY_CEILING: Record<string, number> = {
  'knee-pushup': 20,
  pushup: 20,
  pppu: 12,
  'pike-pushup': 12,
  'kneeling-pike-pushup': 5,
  dip: 12,
  'tuck-planche-pushup': 8,
  'adv-tuck-planche-pushup': 6,
  'straddle-planche-pushup': 5,
  'full-planche-pushup': 3,
  'scap-pushup': 15,
  // A transition drill: past a handful of controlled reps, open further instead.
  'tuck-open-close': 6,
  'planche-lean': 20,
  'one-leg-lean': 20,
  'frog-stand': 30,
  'band-straddle-planche': 15,
  'hollow-hold': 45,
  'tuck-hollow-hold': 40,
  'arch-hold': 40,
  'l-sit': 20,
  'hollow-rocks': 20,
  'leg-lifts': 15,
  // Front lever
  'active-hang': 45,
  'dead-hang': 45,
  'scap-pull': 12,
  pullup: 12,
  'partial-pull-up': 4,
  'band-assisted-pull-up': 8,
  'foot-assisted-ring-pull-up': 8,
  'negative-pullup': 8,
  'tuck-fl-row': 8,
  'adv-tuck-fl-row': 6,
  'straddle-fl-row': 5,
  'fl-row': 3,
  'fl-negative': 5,
  'band-front-lever': 15,
  'hanging-knee-raise': 15,
  'hanging-leg-raise': 12,
  // Handstand and its push-up ladder: a rung stops growing just past its
  // standard — past that the next rung is the better use of the set.
  'wall-plank': 45,
  'wall-handstand': 60,
  'kick-up': 8,
  'handstand-bail': 5,
  'heel-pull': 8,
  'wall-shoulder-tap': 12,
  'pike-shrug': 15,
  'elevated-pike-pushup': 10,
  'wall-hspu-negative': 4,
  'wall-hspu': 8,
  'deficit-wall-hspu': 6,
  'freestanding-hspu': 5,
  // 90° hold and its push-up ladder
  'bent-arm-lean-hold': 25,
  'elbow-lever': 30,
  'tuck-ninety-pushup': 6,
  'ninety-negative': 4,
  'straddle-ninety-pushup': 4,
  'ninety-pushup': 3,
  // Human flag
  'side-plank': 60,
  'supported-flag': 20,
  'vertical-flag': 25,
  'flag-negative': 5,
  'hanging-side-raise': 12,
}

export interface AccessoryProgression {
  target: number
  /** 'repeat' covers both a partial session and a capped one. */
  change: 'up' | 'repeat' | 'down'
  /** The target the last session prescribed. */
  lastTarget: number
}

/**
 * A light day's share of an accessory dose. Convention, like the easy week it
 * serves: a lower dose of the same patterns, with no claim that it adds
 * strength — see the deload note in the research ledger.
 */
export const LIGHT_DOSE_SHARE = 0.7

/** An accessory block at a light day's share of the dose capacity chose. */
export function lightDose(block: Block): Block {
  const target =
    block.target.kind === 'reps'
      ? reps(Math.min(block.target.reps, Math.max(2, Math.round(block.target.reps * LIGHT_DOSE_SHARE))))
      : hold(Math.min(block.target.sec, Math.max(3, Math.round(block.target.sec * LIGHT_DOSE_SHARE))))
  return { ...block, target }
}

/**
 * Double progression for supporting work, read from the last session that
 * trained the exercise: every set reached its target → a little more next
 * time; at least half did → the same again; most fell short → what was
 * actually achieved.
 *
 * This replaced sizing from "the median of recent bests × 0.6", which only ever
 * lowered a dose — and because an accessory is usually stopped at its target,
 * the logged best *was* the last target, so every session's dose came out at
 * 60% of the one before: a 30-second hollow hold became 18, then 11. Finishing
 * the prescription is evidence it was within capacity, not a measurement of
 * capacity.
 *
 * Interrupted, assisted and timing-problem attempts are left out like
 * everywhere else. Undefined when nothing comparable is logged in six weeks.
 */
export function accessoryProgression(
  state: Pick<AppState, 'sessions'>,
  exerciseId: string,
  kind: 'hold' | 'reps',
  now = Date.now(),
): AccessoryProgression | undefined {
  const recent = state.sessions
    .filter((s) => s.startedAt <= now && now - s.startedAt <= 42 * DAY && s.workoutName !== 'Quick Log')
    .sort((a, b) => b.startedAt - a.startedAt)
  for (const s of recent) {
    const sets = s.sets.filter(
      (x) =>
        x.exerciseId === exerciseId &&
        x.kind === kind &&
        (x.value > 0 || x.kind === 'reps' && x.value === 0) &&
        x.target > 0 &&
        comparableSupportSet(x, now),
    )
    if (!sets.length) continue
    const lastTarget = Math.max(...sets.map((x) => x.target))
    const ceiling = ACCESSORY_CEILING[exerciseId] ?? (kind === 'reps' ? 15 : 45)
    const tolerance = kind === 'reps' ? 0 : Math.max(0.5, lastTarget * 0.05)
    // A hold stopped at its target call reached it, even when the stop
    // allowance logs it a little under.
    const hits = sets.filter((x) => cleanOrUnrated(x) && capacityReading(x) >= x.target - tolerance).length
    if (hits === sets.length) {
      if (unfinishedSkillExercise(s, exerciseId)) return { target: Math.min(ceiling, lastTarget), change: 'repeat', lastTarget }
      const next = lastTarget + (kind === 'reps' ? 1 : Math.max(1, Math.round(lastTarget * 0.1)))
      return next <= ceiling
        ? { target: next, change: 'up', lastTarget }
        : { target: Math.min(ceiling, lastTarget), change: 'repeat', lastTarget }
    }
    if (hits * 2 >= sets.length) return { target: Math.min(ceiling, lastTarget), change: 'repeat', lastTarget }
    const achieved = median(sets.map((x) => x.value)) ?? lastTarget
    return {
      target: Math.min(ceiling, Math.max(1, lastTarget - 1), Math.max(1, kind === 'reps' ? Math.floor(achieved) : Math.round(achieved))),
      change: 'down',
      lastTarget,
    }
  }
  return undefined
}

/** Best recent value logged on one exercise (median of the last few sessions' bests). */
function recentBest(state: AppState, exerciseId: string, now: number): number | undefined {
  const bests = [...state.sessions]
    .filter((s) => s.startedAt <= now && now - s.startedAt <= 42 * DAY)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((s) => s.sets.reduce((b, set) => (set.exerciseId === exerciseId && comparableSupportSet(set, now) &&
      cleanOrUnrated(set) && set.value > b ? set.value : b), 0))
    .filter((v) => v > 0)
    .slice(-3)
  return median(bests) ?? undefined
}

/**
 * Where a harder movement's capacity can be read from the easier one an
 * athlete logs instead, and the divisor that reads it. Without this a swap
 * made at setup never ended: an athlete moved from pseudo planche push-ups to
 * push-ups never logged a pseudo planche push-up, so every plan re-read the
 * same setup answer and swapped again — push-ups for good, however many. The
 * divisors are cautious conventions like the third of a push-up count below;
 * no study converts one movement into another.
 */
const READ_FROM_EASIER: Record<string, { from: string; divisor: number }> = {
  pushup: { from: 'knee-pushup', divisor: 2 },
  pppu: { from: 'pushup', divisor: 3 },
  'pike-pushup': { from: 'pushup', divisor: 2 },
  'hollow-hold': { from: 'tuck-hollow-hold', divisor: 2 },
  'hanging-leg-raise': { from: 'hanging-knee-raise', divisor: 2 },
}

interface AccessoryCapacity {
  value: number
  /** Its own log, the setup answers, or the easier version's log (`from`). */
  source: 'log' | 'strict' | 'placement' | 'easier'
  from?: string
}

/**
 * What the athlete can currently do on an accessory, from their own log first,
 * then the easier version they log instead once it says more than their
 * placement answers did, then those answers. Undefined means unknown — and
 * unknown leaves the default dose alone rather than guessing either way.
 */
function accessoryCapacity(state: AppState, exerciseId: string, now: number, strictPushups?: PushupEvidence): AccessoryCapacity | undefined {
  const starter = strictPushups?.source === 'starter'
  const strictBest = strictPushups && (!starter || exerciseId === 'pushup' || exerciseId === 'pppu')
    ? Math.max(0, ...strictPushups.reps) : undefined
  if (exerciseId === 'pushup' && strictBest !== undefined) return { value: strictBest, source: 'strict' }
  const logged = recentBest(state, exerciseId, now)
  if (logged !== undefined) return { value: logged, source: 'log' }
  const placement = placementCapacity(state, exerciseId)
  const easier = READ_FROM_EASIER[exerciseId]
  if (easier?.from === 'pushup' && strictBest !== undefined) {
    return { value: Math.floor(strictBest / easier.divisor), source: 'strict', from: 'pushup' }
  }
  const easierBest = easier ? recentBest(state, easier.from, now) : undefined
  if (easier && easierBest !== undefined) {
    const value = Math.floor(easierBest / easier.divisor)
    if (placement === undefined || value > placement.value) return { value, source: 'easier', from: easier.from }
  }
  return placement
}

function placementCapacity(state: AppState, exerciseId: string): AccessoryCapacity | undefined {
  const a = state.assessment?.answers
  if (!a) return undefined
  const pushups = a.pushups
  const fromPlacement = (v: number | undefined) => (v === undefined ? undefined : { value: v, source: 'placement' as const })
  switch (exerciseId) {
    case 'pushup':
      return fromPlacement(pushups)
    case 'pppu':
      // A pseudo planche push-up is far harder than a push-up; a third of
      // the push-up answer is a deliberately cautious starting read.
      return fromPlacement(pushups === undefined ? undefined : Math.floor(pushups / 3))
    case 'pike-pushup':
      return fromPlacement(pushups === undefined ? undefined : Math.floor(pushups / 2))
    case 'hollow-hold':
      return fromPlacement(a.hollow)
    case 'hanging-leg-raise':
      // Straight-leg raises are far harder than a pull-up count suggests; a
      // third of it is a deliberately cautious read, like the push-up's.
      return fromPlacement(a.pullups === undefined ? undefined : Math.floor(a.pullups / 3))
    default:
      return undefined
  }
}

const PLACEMENT_BAND: Record<string, (v: number) => string> = {
  pushup: (v) => (v < 5 ? 'fewer than 5 push-ups' : `about ${v} push-ups`),
  pppu: () => 'push-up count',
  'pike-pushup': () => 'push-up count',
  'hollow-hold': (v) => (v < 15 ? 'a hollow hold under 15s' : `a hollow hold of about ${v}s`),
  'hanging-leg-raise': () => 'pull-up count',
}

/**
 * Bring accessory doses down to what this athlete can actually do.
 *
 * Accessory targets were fixed: someone who answered "fewer than 5 push-ups"
 * and "under 15 seconds of hollow hold" was handed 2×10 push-ups and 2×30s
 * hollow holds on day one. This only ever lowers a dose or swaps in an easier
 * version, and every change says what it was based on.
 */
export function capacityAdjustBlocks(
  state: AppState,
  blocks: Block[],
  now = Date.now(),
  options: { mainStrength?: boolean; allowFirstRep?: boolean } = {},
): { blocks: Block[]; notes: string[]; about: string[] } {
  const notes: string[] = []
  /** The exercise each note describes, so a note can leave with its block. */
  const about: string[] = []
  const adjustable = (b: Block) => b.section === 'strength' || b.section === 'core' || (options.mainStrength && b.section === 'main')
  const strictPushups = blocks.some((b) => adjustable(b) && ['pppu', 'pike-pushup', 'pushup'].includes(b.exerciseId))
    ? recentPushups(state, now) : undefined
  const pike = blocks.some((b) => adjustable(b) && b.exerciseId === 'pike-pushup') ? firstPikeProgress(state, now) : undefined
  const basisFor = (exerciseId: string, capacity: AccessoryCapacity) =>
    capacity.source === 'log'
      ? 'your recent sessions'
      : capacity.source === 'strict' ? strictPushups?.source === 'starter' ? 'a starting dose while you establish your push-ups'
        : `your last strict push-up sets${strictPushups?.source === 'gym' ? ' in the gym' : ''}`
      : capacity.source === 'easier'
        ? `your recent ${EXERCISE_BY_ID[capacity.from!]?.name.toLowerCase() ?? 'easier'} sets`
        : `your setup answer (${PLACEMENT_BAND[exerciseId]?.(capacity.value) ?? 'what you reported'})`

  // 1. Swap in an easier version where the placement says the default is out
  //    of reach. Only an estimate does this — the setup answers, or the easier
  //    version's log read upward. The movement's own log is real performance,
  //    and sizing the dose (step 3) is the right response to it.
  const withPullups = blocks.flatMap((b) => {
    if (!adjustable(b) || b.exerciseId !== 'pullup') return [b]
    const last = accessoryProgression(state, 'pullup', 'reps', now)
    return skillPullupBlocks(state, b, now, options.allowFirstRep === true, last?.target)
  })
  const swapped: Block[] = withPullups.map((block) => {
    if (!adjustable(block) || block.exerciseId === 'pullup') return block
    if (block.exerciseId === 'pike-pushup' && pike) {
      if ('work' in pike) return block
      return { ...block, exerciseId: 'kneeling-pike-pushup', sets: Math.min(2, block.sets), target: reps(3),
        note: pikePreparationCue(pike.preparation, pike.practiceDays) }
    }
    const capacity = accessoryCapacity(state, block.exerciseId, now, strictPushups)
    if (!capacity || capacity.source === 'log' || (capacity.source === 'strict' && !capacity.from && capacity.value > 0)) return block
    const regression = regressionFor(block.exerciseId, state, now, strictPushups)
    const bar = block.target.kind === 'reps' ? Math.min(5, block.target.reps) : Math.min(10, block.target.sec / 2)
    const tooHard = capacity.value < bar
    if (!tooHard || !regression || !EXERCISE_BY_ID[regression]) return block
    const reg = EXERCISE_BY_ID[regression]
    const basis = basisFor(block.exerciseId, capacity)
    const starting = strictPushups?.source === 'starter' && capacity.source === 'strict' && regression === 'knee-pushup'
    const startLine = 'Start with knee push-ups to find a set you can repeat with control.'
    const swap = starting ? startLine : `${EXERCISE_BY_ID[block.exerciseId].name} swapped for ${reg.name.toLowerCase()}, from ${basis}.`
    if (!notes.includes(swap)) {
      notes.push(swap)
      about.push(regression)
    }
    // Say where the way back up is: the swap ends by itself once the easier
    // version's log reads past the bar.
    const read = READ_FROM_EASIER[block.exerciseId]
    const moveUp = regression === 'knee-pushup' && capacity.source === 'strict'
      ? ' Two sets of ten controlled knee push-ups on two separate days can bring a single floor push-up back into the plan.'
      : read?.from === regression
        ? ` It moves back up on its own once your ${reg.name.toLowerCase()} sets reach about ${Math.ceil(bar * read.divisor)}${
            reg.type === 'hold' ? 's' : ' reps'
          }.`
        : ' It moves up a step on its own as these sets grow.'
    return {
      ...block,
      ...(starting ? { sets: Math.min(2, block.sets) } : {}),
      exerciseId: regression,
      target: reg.type === 'hold' ? hold(Math.min(10, block.target.kind === 'hold' ? block.target.sec : 10)) : reps(5),
      note: starting ? startLine + moveUp : `${reg.name} instead of ${EXERCISE_BY_ID[block.exerciseId].name.toLowerCase()}, from ${basis}.${moveUp}`,
    }
  })

  // 2. Two blocks that became the same exercise are one block: keep the first
  //    position, the larger set count and the smaller target.
  const merged: Block[] = []
  for (const block of swapped) {
    const twin = adjustable(block) ? merged.find((b) => adjustable(b) && b.exerciseId === block.exerciseId) : undefined
    if (!twin) {
      merged.push({ ...block })
      continue
    }
    twin.sets = Math.max(twin.sets, block.sets)
    if (twin.target.kind === 'reps' && block.target.kind === 'reps') twin.target = reps(Math.min(twin.target.reps, block.target.reps))
    if (twin.target.kind === 'hold' && block.target.kind === 'hold') twin.target = hold(Math.min(twin.target.sec, block.target.sec))
  }

  // 3. Size what remains. With a logged history the last session decides
  //    (double progression, below); without one, the placement answers may
  //    only lower the default.
  const out = merged.map((block) => {
    if (!adjustable(block) || block.exerciseId === 'pullup') return block
    if (block.exerciseId === 'pike-pushup' && pike && 'work' in pike) {
      const sized = pikeWorkingBlock(block, pike.work)
      if (sized) return sized
    }
    if (block.exerciseId === 'pushup' && strictPushups && strictPushups.source !== 'starter' && strictPushups.reps.some((count) => count > 0))
      return strictPracticeBlock(block, strictPushups, strictPushups.source)
    if (block.role !== 'backoff') {
      const kind = block.target.kind
      const progression = accessoryProgression(state, block.exerciseId, kind, now)
      if (progression) {
        const current = kind === 'reps' ? (block.target as { reps: number }).reps : (block.target as { sec: number }).sec
        if (progression.target === current) return block
        const name = EXERCISE_BY_ID[block.exerciseId].name
        const unit = (n: number) => (kind === 'reps' ? `${n} rep${n === 1 ? '' : 's'}` : `${n}s`)
        if (progression.change === 'up') {
          notes.push(`${name} up to ${unit(progression.target)} — every set reached ${unit(progression.lastTarget)} last time.`)
          about.push(block.exerciseId)
        } else if (progression.change === 'down') {
          notes.push(`${name} at ${unit(progression.target)} — most sets fell short of ${unit(progression.lastTarget)} last time.`)
          about.push(block.exerciseId)
        }
        return {
          ...block,
          target: kind === 'reps' ? reps(progression.target) : hold(progression.target),
        }
      }
    }
    const capacity = accessoryCapacity(state, block.exerciseId, now, strictPushups)
    if (!capacity || capacity.source === 'log') return block
    const basis = basisFor(block.exerciseId, capacity)
    if (block.target.kind === 'reps') {
      const dose = Math.max(1, Math.floor(capacity.value * 0.7))
      if (dose >= block.target.reps) return block
      notes.push(`${EXERCISE_BY_ID[block.exerciseId].name} set to ${dose} reps, from ${basis}.`)
      about.push(block.exerciseId)
      return { ...block, target: reps(dose), note: block.note ?? `Sized from ${basis}.` }
    }
    const dose = Math.max(1, Math.round(capacity.value * 0.6))
    if (dose >= block.target.sec) return block
    notes.push(`${EXERCISE_BY_ID[block.exerciseId].name} set to ${dose}s, from ${basis}.`)
    about.push(block.exerciseId)
    return { ...block, target: hold(dose), note: block.note ?? `Sized from ${basis}.` }
  })
  const knee = options.allowFirstRep && strictPushups?.retry ? out.findIndex((b) => b.exerciseId === 'knee-pushup' && adjustable(b) && !b.light) : -1
  if (knee >= 0) {
    const easier = out[knee]
    const trial = { ...easier, exerciseId: 'pushup', sets: 1, target: reps(1),
      note: 'You completed your easier push-ups on two days. Try one floor push-up with your body in a straight line. If it stalls, log zero and return to knee push-ups.' }
    out.splice(knee, 1, trial, ...(easier.sets > 1 ? [{ ...easier, sets: easier.sets - 1 }] : []))
  }
  return { blocks: out, notes, about }
}

/**
 * Swaps for movements that need kit the athlete has not got, in order of
 * preference. A substitute must itself be doable with what they own; nothing
 * here ever suggests an improvised support.
 */
const EQUIPMENT_SUBSTITUTES: Record<string, { id: string; repsFactor: number }[]> = {
  'inverted-row': [{ id: 'band-seated-row', repsFactor: 1 }],
  dip: [
    { id: 'pushup', repsFactor: 1.5 },
    { id: 'pppu', repsFactor: 0.75 },
  ],
  'tuck-planche-pushup': [
    { id: 'pppu', repsFactor: 2 },
    { id: 'pike-pushup', repsFactor: 2 },
  ],
  'adv-tuck-planche-pushup': [
    { id: 'pppu', repsFactor: 2 },
    { id: 'pike-pushup', repsFactor: 2 },
  ],
  'band-straddle-planche': [],
  'supported-tuck-lean': [],
  'band-front-lever': [],
  // No box: the floor version of the same press.
  'elevated-pike-pushup': [{ id: 'pike-pushup', repsFactor: 1.5 }],
  // No bar for hanging raises: trunk work on the floor instead.
  'hanging-knee-raise': [{ id: 'leg-lifts', repsFactor: 1 }],
  'hanging-leg-raise': [{ id: 'leg-lifts', repsFactor: 1 }],
  'hanging-side-raise': [{ id: 'side-plank', repsFactor: 1 }],
  'dead-hang': [],
}

/**
 * Whether every piece of kit this exercise needs is in the profile — or
 * something that does its job (rings are a bar to hang from).
 */
export function hasEquipmentFor(exerciseId: string, equipment: EquipmentId[]): boolean {
  return (EXERCISE_BY_ID[exerciseId]?.requires ?? []).every((id) => ownsKit(equipment, id))
}

/**
 * Resolve every block against the athlete's equipment.
 *
 * Templates used to prescribe dips to an athlete who had told onboarding they
 * train on the floor only. A catalogue can list movements someone cannot do;
 * a session they are about to start must not quietly assume kit they lack.
 */
export function resolveEquipment(
  blocks: Block[],
  equipment: EquipmentId[],
): { blocks: Block[]; notes: string[]; about: (string | undefined)[]; left: { name: string; needs: string }[] } {
  const notes: string[] = []
  /** The substitute each note introduced; undefined for a note about something left out. */
  const about: (string | undefined)[] = []
  /** What was left out for want of kit, once each, for a caller that says it in one line. */
  const left: { name: string; needs: string }[] = []
  const out: Block[] = []
  for (const block of blocks) {
    if (hasEquipmentFor(block.exerciseId, equipment)) {
      out.push(block)
      continue
    }
    const exercise = EXERCISE_BY_ID[block.exerciseId]
    const lacking = (exercise?.requires ?? []).filter((id) => !ownsKit(equipment, id))
    // "It needs a pull-up bar", not "it needs pull-up bar".
    const missing = lacking.map(equipmentPhrase)
    const substitute = (EQUIPMENT_SUBSTITUTES[block.exerciseId] ?? []).find(
      ({ id }) =>
        hasEquipmentFor(id, equipment) && !blocks.some((b) => b.exerciseId === id) && !out.some((b) => b.exerciseId === id),
    )
    if (substitute) {
      const sub = EXERCISE_BY_ID[substitute.id]
      out.push({
        ...block,
        exerciseId: substitute.id,
        target:
          sub.type === 'reps' && block.target.kind === 'reps'
            ? reps(Math.max(1, Math.round(block.target.reps * substitute.repsFactor)))
            : sub.type === 'hold'
              ? hold(15)
              : reps(6),
        note: `No ${lacking.map(equipmentLabel).join(' or ').toLowerCase()} on your equipment list — ${sub.name.toLowerCase()} instead.`,
      })
      notes.push(
        `${exercise?.name ?? block.exerciseId} needs ${missing.join(' and ')}, so ${sub.name.toLowerCase()} is used instead.`,
      )
      about.push(substitute.id)
    } else {
      const name = exercise?.name ?? block.exerciseId
      // The same movement can sit in two blocks (a hang in the warm-up and the
      // cool-down); it was once listed as left out twice.
      if (left.some((entry) => entry.name === name)) continue
      left.push({ name, needs: missing.join(' and ') })
      notes.push(`${name} was left out — it needs ${missing.join(' and ')}.`)
      about.push(undefined)
    }
  }
  return { blocks: out, notes, about, left }
}

/**
 * The role a block plays, for blocks built before roles existed (templates,
 * older drafts). Generated sessions always set it explicitly.
 */
function roleOf(b: Block): BlockRole | undefined {
  if (b.role) return b.role
  if (b.section === 'main') return 'skill'
  if (b.section === 'core') return 'core'
  if (b.section === 'strength') return 'pressing'
  return undefined
}

/** Minutes under the time it was given before a session says why it is shorter. */
export const SHORTER_THAN_ASKED_MIN = 5

/** The longest time a request may ask a session to fill: two hours. */
export const MAX_REQUEST_MINUTES = 120

/**
 * A session's time budget. An explicit time — "I have 60 minutes", or a day
 * the week plan gives 60 (`WorkoutRequest.minutes`) — is the budget, from 8
 * minutes up to `MAX_REQUEST_MINUTES`; without one it is the athlete's session
 * length (`settings.sessionMinutes`). A light day keeps its 30-minute cap
 * either way. The time once only ever shortened a session: a 60-minute weekend
 * day was built as the 45 of the setup answer, while the planner had planned
 * two full parts and a short dose for it.
 */
export function sessionBudget(sessionMinutes: number, light: boolean, minutesOverride?: number): number {
  const asked = minutesOverride !== undefined ? Math.min(MAX_REQUEST_MINUTES, Math.max(8, minutesOverride)) : sessionMinutes
  return light ? Math.min(30, asked) : asked
}

/** Every set in a list of blocks. */
export function totalSetsOf(blocks: readonly Block[]): number {
  return blocks.reduce((sum, block) => sum + block.sets, 0)
}

/**
 * Trim a session to the athlete's time budget, giving up the least
 * planche-specific work first.
 *
 * The order is the point. The skill holds are the most specific thing in the
 * session and keep their sets longest. Behind them the strength work an
 * athlete asked to see at every level — the push-up version of the step,
 * pseudo planche push-ups, leans — keeps a minimum of two sets each before any
 * of it is dropped, and generic core and mobility go first. The old trimmer
 * worked by section, so at a thirty-minute budget it deleted the pressing
 * work at almost every step while keeping a second core exercise.
 *
 * Warm-up stays intact. A 15–17 minute practice may keep just one cooldown.
 * Unilateral blocks lose sets in pairs
 * so a side never goes untrained. Returns what was dropped so the session can
 * say so instead of quietly being smaller.
 */
export function fitToBudget(
  blocks: Block[],
  budgetMin: number,
  preserveCorePair = false,
  calibratedStopLatencySec = 2.3,
  phoneWithinReach = false,
): { blocks: Block[]; dropped: string[] } {
  const out = blocks.map((b) => ({ ...b }))
  const dropped: string[] = []
  const over = () => estimateMinutes(out, calibratedStopLatencySec, phoneWithinReach) > budgetMin
  const stepOf = (b: Block) => (EXERCISE_BY_ID[b.exerciseId]?.perSide ? 2 : 1)
  const isAccessory = (b: Block) => {
    const role = roleOf(b)
    return (
      role === 'backoff' ||
      role === 'assisted' ||
      role === 'balance' ||
      role === 'press' ||
      role === 'pressing' ||
      role === 'straight-arm' ||
      role === 'core'
    )
  }
  /** Remove the last block matching, newest-first so earlier work survives. */
  const dropLast = (match: (b: Block) => boolean): boolean => {
    for (let i = out.length - 1; i >= 0; i--) {
      if (!match(out[i])) continue
      dropped.push(out[i].exerciseId)
      out.splice(i, 1)
      return true
    }
    return false
  }
  /** Take a set off the last block matching, down to `floor`. */
  const shaveLast = (match: (b: Block) => boolean, floor: number): boolean => {
    for (let i = out.length - 1; i >= 0; i--) {
      const b = out[i]
      if (match(b) && b.sets - stepOf(b) >= floor) {
        b.sets -= stepOf(b)
        return true
      }
    }
    return false
  }
  /** Give up one set of a key hold's reach (`Block.reach`), last block first. */
  const shaveReach = (): boolean => {
    for (let i = out.length - 1; i >= 0; i--) {
      const b = out[i]
      if ((b.reach ?? 0) >= stepOf(b) && b.sets - stepOf(b) >= 1) {
        b.sets -= stepOf(b)
        b.reach = (b.reach ?? 0) - stepOf(b)
        return true
      }
    }
    return false
  }
  const coreProtected = (b: Block) => preserveCorePair && roleOf(b) === 'core' && b.emphasis === true
  const steps: (() => boolean)[] = [
    // 1. Optional goal mobility and the second compression hold.
    () => dropLast((b) => roleOf(b) === 'mobility' && b.section !== 'warmup' && Boolean(b.note?.includes('goal'))),
    () => dropLast((b) => b.exerciseId === 'l-sit' && !b.emphasis),
    // 2. Sets before blocks: core first, then accessories, each to two.
    () => shaveLast((b) => roleOf(b) === 'core' && !coreProtected(b), 2),
    () => shaveLast((b) => isAccessory(b) && roleOf(b) !== 'core' && !b.emphasis, 2),
    // 3. Whole blocks, least specific first.
    () => dropLast((b) => roleOf(b) === 'backoff' && b.section !== 'main'),
    () => dropLast((b) => roleOf(b) === 'balance' && !b.emphasis),
    () => dropLast((b) => roleOf(b) === 'core' && !b.emphasis),
    // The key hold's reach toward a minute of practice goes before a strength
    // block does: the leans and the push-up versions are what a short session
    // loses otherwise, and they were asked for at every level. Its kept dose
    // still waits until every accessory is gone.
    () => shaveReach(),
    () => dropLast((b) => roleOf(b) === 'straight-arm' && !b.emphasis),
    () => dropLast((b) => roleOf(b) === 'pressing' && !b.emphasis),
    () => dropLast((b) => roleOf(b) === 'assisted'),
    () => dropLast((b) => roleOf(b) === 'press' && !b.emphasis),
    // 4. The coach's limiter work, the bridge drill, the next-shape attempts,
    //    then — last of all — main sets, floor 3.
    () => shaveLast((b) => Boolean(b.emphasis) && isAccessory(b), 2),
    () => dropLast((b) => Boolean(b.emphasis) && isAccessory(b) && !coreProtected(b)),
    () => dropLast((b) => roleOf(b) === 'bridge' && b.section !== 'main'),
    () => shaveLast((b) => roleOf(b) === 'bridge' && b.section === 'main', 2),
    () => dropLast((b) => roleOf(b) === 'bridge'),
    () => shaveLast((b) => b.section === 'main' && roleOf(b) !== 'attempt' && roleOf(b) !== 'bridge', 3),
  ]
  if (budgetMin >= 15 && budgetMin < 18) {
    // Keep the preparation and the rest between efforts, including for younger
    // athletes. A brief practice can give up a second stretch, a reach at the
    // next shape, then one working set (or a left/right pair).
    steps.push(
      () => out.filter((b) => b.section === 'cooldown').length > 1 && dropLast((b) => b.section === 'cooldown'),
      () => dropLast((b) => b.section === 'main' && roleOf(b) === 'attempt' && out.some((key) => key.role === 'skill')),
      () => shaveLast((b) => b.section === 'main' && roleOf(b) === 'skill', 2),
    )
  }
  for (let guard = 0; guard < 80 && over(); guard++) {
    if (!steps.some((step) => step())) break
  }
  return { blocks: out, dropped }
}

/**
 * Warm-up scales with what the coach observed: cold, achy, or warm-up-skipping
 * athletes get general prep first. Wrist preparation is in every version —
 * as preparation, not as protection; no warm-up has been shown to prevent
 * injury in this kind of training.
 */
function warmupFor(stepId: StepId, level: WarmupLevel): Block[] {
  const step = STEP_BY_ID[stepId]
  const blocks: Block[] = []
  if (level === 'extended') {
    blocks.push(
      {
        exerciseId: 'jumping-jacks',
        sets: 1,
        target: reps(30),
        restSec: 15,
        section: 'warmup',
        note: 'Get genuinely warm before anything gets loaded.',
      },
      { exerciseId: 'arm-circles', sets: 1, target: reps(10), restSec: 10, section: 'warmup' },
      { exerciseId: 'cat-cow', sets: 1, target: reps(8), restSec: 10, section: 'warmup' },
    )
  } else if (level === 'standard') {
    blocks.push({ exerciseId: 'arm-circles', sets: 1, target: reps(10), restSec: 10, section: 'warmup' })
  }
  blocks.push(
    { exerciseId: 'wrist-circles', sets: 1, target: reps(10), restSec: 10, section: 'warmup' },
    { exerciseId: 'wrist-rocks', sets: 1, target: reps(8), restSec: 15, section: 'warmup' },
  )
  if (level !== 'short') {
    blocks.push({ exerciseId: 'scap-pushup', sets: 1, target: reps(8), restSec: 25, section: 'warmup' })
  }
  if (step.order >= 1) {
    blocks.push({
      exerciseId: 'planche-lean',
      sets: 1,
      target: hold(8),
      restSec: 40,
      section: 'warmup',
      note:
        step.order >= 5
          ? 'Primer only — keep the straight-arm lean pattern without stealing energy from longer-lever work.'
          : 'Easy primer lean — grease the pattern, save the juice.',
    })
  } else {
    blocks.push({ exerciseId: 'plank', sets: 1, target: hold(20), restSec: 40, section: 'warmup' })
  }
  return blocks
}

/**
 * A primer is easier than the work it primes. At the lean step the lean *is*
 * the key hold, and the fixed 8s primer outlasted a beginner's working sets:
 * "up to 12s" at placement gave 3×5s of work after an 8s warm-up lean — a
 * maximal effort before the first working set. Half the working hold there.
 */
function scaleLeanPrimer(blocks: Block[], stepId: StepId, workingSec: number): void {
  if (STEP_BY_ID[stepId].keyExerciseId !== 'planche-lean') return
  const primer = blocks.find((b) => b.section === 'warmup' && b.exerciseId === 'planche-lean')
  if (primer) primer.target = hold(clamp(Math.round(workingSec / 2), 2, 8))
}

const REGION_LABEL: Record<BodyRegion, string> = {
  wrist: 'wrist',
  elbow: 'elbow',
  shoulder: 'shoulder',
  'lower-back': 'lower back',
  knee: 'knee',
  hip: 'hip',
  ankle: 'ankle',
  other: 'reported area',
}

/**
 * A session for a day something hurts.
 *
 * The region matters. This used to be one fixed block list handed to everyone
 * who reported pain — which meant an athlete with a sore lower back was
 * prescribed arch holds, leg lifts and hollow holds, three movements that load
 * exactly the thing they had just flagged. Naming the region lets the session
 * avoid it and say so, instead of hoping they read the disclaimer.
 */
export function painSafeRecoveryWorkout(regions: BodyRegion[] = []): Workout {
  const blocks: Block[] = []
  const clear = (...areas: BodyRegion[]) => regions.length > 0 && !regions.includes('other') && areas.every((area) => !regions.includes(area))
  if (clear('shoulder')) blocks.push({ exerciseId: 'supported-shoulder-roll', sets: 1, target: reps(5), restSec: 30, section: 'warmup',
    note: 'Choose a seated or lying position you can reach comfortably. Leave your legs supported.' })
  if (clear('hip', 'knee', 'ankle', 'lower-back')) {
    blocks.push({ exerciseId: 'supported-heel-slide', sets: 1, target: reps(6), restSec: 30, section: 'warmup' })
    if (clear('shoulder')) blocks.push({ exerciseId: 'hollow-hold', sets: 1, target: hold(8), restSec: 45, section: 'core',
      note: 'Keep your arms resting by your sides. Skip the hold if getting down, getting up or holding the position is uncomfortable.' })
  }
  if (!blocks.length) blocks.push({ exerciseId: 'supported-rest', sets: 1, target: reps(3), restSec: 0, section: 'cooldown',
    note: 'Three easy breaths if you want them. You can also finish here.' })
  const named = regions.filter((r) => r !== 'other').map((r) => REGION_LABEL[r])
  const focus = `${named.length ? `You reported pain in your ${joinWords(named)}. ` : ''}Rest today, or choose the optional movement below if the setup and movement feel comfortable. Stop if anything hurts.`

  return {
    id: named.length ? `pain-safe-recovery-${[...regions].sort().join('-')}` : 'pain-safe-recovery',
    name: 'Pain-Safe Recovery',
    focus,
    minutes: estimateMinutes(blocks),
    kind: 'auto',
    blocks,
    strategy: 'technique',
    purpose: 'Gentle movement on a day something hurts — not treatment, and not a test of whether it still hurts.',
  }
}

/**
 * The work a budget left out, named as the athlete reads it. A movement whose
 * main sets went but whose warm-up primer stays is named as its sets: "Left out
 * to fit 25 minutes: … planche lean" once sat above a warm-up that still held an
 * 8-second primer lean.
 */
export function droppedWorkNames(dropped: readonly string[], fitted: readonly Block[]): string[] {
  const present = new Set(fitted.filter((b) => b.section !== 'warmup').map((b) => b.exerciseId))
  const primed = new Set(fitted.filter((b) => b.section === 'warmup').map((b) => b.exerciseId))
  return [...new Set(dropped)]
    .filter((id) => !present.has(id))
    .map((id) => {
      const name = EXERCISE_BY_ID[id]?.name.toLowerCase()
      return name && primed.has(id) ? `${name} sets (the warm-up primer stays)` : name
    })
    .filter((name): name is string => Boolean(name))
}

export function joinWords(words: string[]): string {
  if (words.length <= 1) return words[0] ?? ''
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`
}

/** Movements that put load through the upper body, for template scaling. */
function upperLoaded(exerciseId: string): boolean {
  const category = EXERCISE_BY_ID[exerciseId]?.category
  return (
    category === 'planche' ||
    category === 'lever' ||
    category === 'handstand' ||
    category === 'ninety' ||
    category === 'flag' ||
    category === 'push' ||
    category === 'pull' ||
    category === 'scapula' ||
    category === 'wrist'
  )
}

/**
 * Apply today's final decision to a template the athlete chose.
 *
 * This used to read the raw check-in answer and short-circuit only on
 * "pain" — so an elbow niggle, which the planner itself turns into "no
 * loading today", reached Push Strength as pseudo planche push-ups, pike
 * push-ups and dips at 80%, and a persistent complaint with a reassuring
 * answer today reached it unscaled. Choosing a template is choosing *what* to
 * train; it is never a second authority on *whether* to load.
 */
export function restrictTemplate(workout: Workout, plan: CoachPlan): Workout {
  if (plan.loadPermission === 'none') return painSafeRecoveryWorkout(plan.signals.lastCheckIn?.regions ?? [])
  const reduced = plan.loadPermission === 'reduced'
  const volume = Math.min(1, plan.volumeFactor)
  if (!reduced && volume >= 0.999) return workout

  const blocks = workout.blocks.map((block) => {
    if (!block.userPlanned && (block.section === 'warmup' || block.section === 'cooldown')) return block
    const loaded = upperLoaded(block.exerciseId)
    // Remaining rounds already reflect the previous check-in. Never compound
    // an identical adjustment, or increase a previously reduced prescription.
    const prior = block.userPlanned && workout.continuation ? block.routineAdjustment : undefined
    const factor = prior ? Math.min(1, volume / prior.volume) : volume
    const targetFactor = reduced && loaded && !prior?.reduced ? 0.8 : 1
    // Only ever lowers: a 2s hold must not become a 3s one on a reduced day.
    const target =
      block.target.kind === 'hold'
        ? hold(Math.min(block.target.sec, Math.max(1, Math.round(block.target.sec * targetFactor))))
        : reps(Math.min(block.target.reps, Math.max(1, Math.round(block.target.reps * targetFactor))))
    // New plans still use sets per side. Continuations already list individual
    // rounds. Scale complete pairs and preserve the one side still owed.
    const paired = workout.continuation && block.userPlanned && EXERCISE_BY_ID[block.exerciseId]?.perSide
    const sets = paired && block.sets > 1
      ? 2 * Math.max(1, Math.round(Math.floor(block.sets / 2) * factor)) + block.sets % 2
      : Math.max(1, Math.round(block.sets * factor))
    const routineAdjustment = { volume: Math.min(prior?.volume ?? 1, volume), reduced: reduced || !!prior?.reduced }
    return { ...block, sets, target, light: true, ...(block.userPlanned ? { routineAdjustment } : {}),
      restSec: reduced && loaded ? Math.max(block.restSec, 90) : block.restSec }
  })
  const why = reduced
    ? plan.signals.persistentComplaint
      ? `a ${plan.signals.persistentComplaint.region.replace('-', ' ')} complaint that keeps coming back`
      : plan.signals.lastCheckIn?.joints === 'niggle'
        ? 'today’s joint niggle'
        : plan.openConcern
          ? 'a joint report that has not been updated'
          : 'today’s readiness'
    : // Name the cause: every other reduced-volume day used to read "low
      // energy" — including a scheduled easy week for an athlete who had just
      // answered "Fresh".
      plan.signals.lastCheckIn?.source === 'fresh' && plan.signals.lastCheckIn.energy === 'tired'
      ? 'low energy'
      : plan.dayType === 'deload'
        ? 'this easy week'
        : plan.dayType === 'technique'
          ? 'a lighter day'
          : 'today’s plan'
  return {
    ...workout,
    id: `${workout.id}-readiness-adjusted`,
    name: workout.name.endsWith(' · Adjusted') ? workout.name : `${workout.name} · Adjusted`,
    focus: `${workout.focus} Scaled for ${why}; stop any set that worsens symptoms.`,
    minutes: estimateMinutes(blocks),
    blocks,
  }
}

/**
 * Quality practice in the key position a session aims at: about a minute.
 * Lum & Barbosa's 2019 review of isometric training recommends 30–90s of
 * high-intensity contraction a session for maximal strength, and found gains
 * tracked total contraction time per session more than per repetition
 * (ledger §1; trials on simpler movements — treating a planche working hold as
 * high-intensity is inference). Coaching practice lands in the same place:
 * Sommer's steady-state cycle builds sets around "60 seconds of quality
 * aggregate practice", and the tendon prescription in §2 adds up to a minute.
 * No trial compared session totals for a planche.
 */
export const KEY_HOLD_AGGREGATE_SEC = 60

/**
 * Main-hold sets for a working target, before the plan's volume factor.
 *
 * A hold dose is the time practised, not the number of sets. Sets add up to
 * about a minute in the position, three to six of them: past six, a hold too
 * short to reach the minute is better trained in an easier position (the lean
 * work after the main block), and fewer than three barely practises a long
 * one. The fixed four sets this replaced gave a 5–10s target 20–40s of
 * practice — a third to two thirds of the minute, at exactly the targets an
 * athlete holds for months. The strategy's set delta still shapes it either way.
 */
export function mainHoldSets(
  targetSec: number,
  setsDelta: number,
  volumeFactor: number,
  unlockQueued = false,
  aggregateSec = KEY_HOLD_AGGREGATE_SEC,
): number {
  const base = clamp(Math.ceil(aggregateSec / Math.max(1, targetSec)), 3, 6)
  return clamp(Math.max(1, Math.round(((unlockQueued ? base - 1 : base) + setsDelta) * volumeFactor)), 2, 8)
}

/**
 * The main-hold dose a short session keeps: the fixed count the minute rule
 * replaced (more sets only for holds of four seconds or less). Sets above it
 * are the reach toward the minute, and a time budget gives them up before it
 * drops any strength block — the documented order otherwise keeps main sets
 * until every accessory is gone.
 */
export function mainHoldFloorSets(
  targetSec: number,
  setsDelta: number,
  volumeFactor: number,
  unlockQueued = false,
): number {
  const base = targetSec <= 2 ? 6 : targetSec <= 4 ? 5 : 4
  return clamp(Math.max(1, Math.round(((unlockQueued ? base - 1 : base) + setsDelta) * volumeFactor)), 2, 8)
}

/**
 * Rest after a main hold, scaled to how long the hold is.
 *
 * The planned rest suits a hold of ten seconds or more. A three-second hold is
 * a far smaller effort, and two and a half minutes after each one made a
 * beginner's session — the athlete with the shortest holds and the most to
 * gain from showing up again — the longest and slowest in the app. Short holds
 * keep at least ninety seconds. A design choice, not a measured recovery time;
 * the short-rest strategy still tests shorter rests on its own.
 */
export function restAfterHold(restMainSec: number, targetSec: number): number {
  const factor = targetSec <= 5 ? 0.8 : targetSec < 10 ? 0.9 : 1
  return Math.max(Math.min(90, restMainSec), Math.round((restMainSec * factor) / 5) * 5)
}

/** Default reps for a press when nothing is logged yet: a few, done well. */
const PRESS_DEFAULT_REPS: Record<string, number> = {
  'knee-pushup': 8,
  pushup: 8,
  pppu: 6,
  'tuck-planche-pushup': 3,
  'adv-tuck-planche-pushup': 3,
  'straddle-planche-pushup': 2,
  'full-planche-pushup': 1,
}

const PLANCHE_PRESS = new Set([
  'tuck-planche-pushup',
  'adv-tuck-planche-pushup',
  'straddle-planche-pushup',
  'full-planche-pushup',
])

/** Step down the pressing ladder until the athlete owns the kit for it. */
function pressWithinKit(exerciseId: string, equipment: EquipmentId[]): string {
  let at = PRESS_LADDER.indexOf(exerciseId)
  let id = exerciseId
  while (at > 0 && !hasEquipmentFor(id, equipment)) {
    at -= 1
    id = PRESS_LADDER[at]
  }
  return id
}

/**
 * The press a full day actually programs: the step's push-up version (or the
 * one behind it), stepped down for missing kit, then swapped for an easier
 * version while the setup answers or the easier log say it is out of reach.
 * The pressing ladder marks this one "now" — it marked the step's own press,
 * and told an athlete doing push-ups that they pressed in their step's shape.
 */
export function programmedPress(
  state: AppState,
  now = Date.now(),
): { exerciseId: string; swapped: boolean; note?: string; reason: string } {
  const choice = pressingChoiceFor(state.stepId, observedCapacity(state, state.stepId, now))
  const pressId = pressWithinKit(choice.exerciseId, state.profile.equipment)
  const block: Block = {
    exerciseId: pressId,
    sets: 3,
    target: reps(PRESS_DEFAULT_REPS[pressId] ?? 5),
    restSec: 90,
    section: 'strength',
    role: 'press',
  }
  const adjusted = capacityAdjustBlocks(state, [block], now).blocks[0]
  return {
    exerciseId: adjusted.exerciseId,
    swapped: adjusted.exerciseId !== pressId,
    ...(adjusted.exerciseId !== pressId && adjusted.note ? { note: adjusted.note } : {}),
    reason: choice.reason,
  }
}

/** How a lean reads as an accessory at each stage of the road. */
function leanAccessoryNote(stepId: StepId): string {
  if (stepId === 'frog' || stepId === 'tuck') {
    return 'Straight-arm strength work — lean farther with locked elbows instead of chasing a longer stopwatch. Keep the same hand and foot position every set so the sets compare.'
  }
  return 'Straight-arm conditioning at a deep lean — shoulders well past the fingertips, elbows locked, the lean you can return from under control. It keeps feeding the position after the main work, at a load you can repeat.'
}

/** How a single-skill session is being built. */
export interface SessionBuildOptions {
  /**
   * Built as one skill's part of a mixed session: the time given is used as
   * it stands (the mixed session chooses what goes in, across its skills), and
   * anything left out is described for a session with other skills in it
   * rather than as a shortened day.
   */
  part?: boolean
  /** Another skill already has the challenge in a combined session. */
  reserveChallenge?: boolean
  deferPressing?: boolean
  deferPulling?: boolean
  /**
   * The moment the session is built for; the real clock when absent. A plan
   * made for a stated time must be turned into a session for that same time:
   * the builder once read the clock itself, so a session planned for a past
   * or simulated day sized its accessories from "recent" work measured
   * against today — and two tests built on a fixed date were due to start
   * failing a few weeks later, when their fixtures aged out of that window.
   */
  now?: number
  /** A ladder day (`WorkoutRequest.focus`): read by skills with a rep ladder, ignored by the planche. */
  focus?: 'ladder'
}

/**
 * The recommended session, assembled from the coach's plan for today.
 *
 * Every level gets the same shape, because the user-facing promise is a
 * complete planche session at every step rather than a key hold with whatever
 * survives the clock:
 *
 * 1. warm-up;
 * 2. the step's key hold (with an unlock attempt first when one is earned);
 * 3. the push-up version of the step — tuck planche push-ups at Tuck, and so
 *    on — pressed one step behind until the hold is solid enough to press in;
 * 4. pseudo planche push-ups (or pike push-ups when the press already is one);
 * 5. planche leans as straight-arm work, at every level from the frog stand up;
 * 6. core, then cooldown.
 *
 * The coach's measured limiter adds or reshapes accessory work, the strategy
 * shapes the dose, and easy days drop the loaded accessories. A short time
 * budget trims generic work first (see `fitToBudget`) and says what it cut.
 *
 * @param minutesOverride a smaller time budget for today only. The realistic
 * alternative to "I have twenty minutes" is skipping entirely, and a skipped
 * session teaches the coach nothing — so re-scoping today beats re-planning
 * the week.
 */
export function todaysSession(
  state: AppState,
  planIn?: CoachPlan,
  minutesOverride?: number,
  options: SessionBuildOptions = {},
): Workout {
  // One skill's session: the planche's is assembled here by hand; every other
  // skill's comes from its description (data/skillSession). The state says
  // which — a state viewed as the front lever is on a front lever step.
  if (skillOfStep(state.stepId) !== 'planche') return skillSession(state, planIn, minutesOverride, options)
  const stepId = state.stepId
  const step = STEP_BY_ID[stepId]
  const now = options.now ?? Date.now()
  const plan = planIn ?? buildPlan(state, now)
  if (plan.loadPermission === 'none') {
    return painSafeRecoveryWorkout(plan.signals.lastCheckIn?.regions ?? [])
  }
  const rMain = plan.restMainSec
  const rAcc = plan.restAccessorySec
  const vol = plan.volumeFactor
  const scale = (n: number) => Math.max(1, Math.round(n * vol))
  const blocks: Block[] = []
  const adjustments: string[] = []
  const equipment = state.profile.equipment
  const prefs = state.gym?.prefs
  const sharesWithLifts = Boolean(prefs && prefs.goals.skills > 0 && Math.max(prefs.goals.strength, prefs.goals.physique) >= Math.max(3, prefs.goals.skills) &&
    prefs.minutesByDay.filter((minutes) => minutes >= 20).length >= 2)

  // An extended warm-up is a coach safety rail and cannot be disabled by the
  // convenience preference.
  const youthWarm = needsYouthWarmup(state.profile, 'planche', now)
  if (state.settings.warmup || plan.warmup === 'extended' || youthWarm) {
    const base = warmupFor(stepId, plan.warmup)
    blocks.push(...(youthWarm ? youthWarmup(state.profile, 'planche', stepId, base, undefined, now) : base))
    if (youthWarm) adjustments.push(YOUTH_WARMUP_NOTE)
  }

  // Fresh and within reach → attempt the unlock while at your best. A due
  // re-test is the same single max hold at the bar, for a different reason:
  // working targets are a fraction of the last measured max, and an athlete
  // who stops at every call measures nothing. The plan only sets either when
  // today's challenge permission allows it.
  const unlockQueued = plan.queueUnlockAttempt && plan.challengeAllowed
  const retestQueued = !unlockQueued && plan.queueRetest && plan.challengeAllowed
  const attemptQueued = unlockQueued || retestQueued
  if (attemptQueued) {
    blocks.push({
      exerciseId: step.keyExerciseId,
      sets: 1,
      target: hold(step.unlockSec),
      restSec: 180,
      section: 'main',
      role: 'attempt',
      ...(unlockQueued ? {} : { retest: true }),
      // The summit has no step to open: its bar is the goal itself.
      note: unlockQueued
        ? stepAfter(stepId)
          ? `Unlock attempt — you're within reach. Hold ${step.unlockSec}s clean, film it, and pass both form confirmations. Stop the moment the shape goes; a stopped attempt is still useful.`
          : `Bar attempt — you're within reach of the ${step.unlockSec}s full planche. Hold it clean, film it, and pass both form confirmations. Stop the moment the shape goes; a stopped attempt is still useful.`
        : `Max clean hold — the coach re-measures your hold today. Hold as long as the shape stays clean and stop the moment it starts to go: every working target is set from this number. ${
            stepAfter(stepId)
              ? `Filmed and clean at ${step.unlockSec}s, it unlocks the step like any attempt.`
              : `Filmed and clean at ${step.unlockSec}s, it meets the full planche's bar.`
          }`,
    })
  }

  // ——— 2. The key hold ———
  //
  // The floor is one second, not three. A three-second floor silently raised a
  // capacity-capped one-second target back above what the athlete had shown,
  // and contradicted Full Planche's own two-second start. And no strategy may
  // push a working target past the best this athlete has actually held.
  // Built for `now`, like everything else here: read at the wall clock instead,
  // a history replayed from another date lost its "done as prescribed" floor
  // and a compliant athlete's targets fell from 12s to 3s.
  const baseTarget = cappedBase(adaptiveTarget(state, stepId, now), plan)
  const capacity = observedCapacity(state, stepId, now)
  // Shared with the coach, so what it says about the target is what it is.
  const target = cappedTarget(workingTargetSec(state, stepId, plan.targetFactor, now), baseTarget, plan)
  const surface = defaultSurface(equipment, state.profile.preferredSurface)
  const transferred = plan.signals.keySeriesTransferred
  const strategyNote =
    plan.strategy === 'technique'
      ? 'Easy targets today — careful positions, no grinding.'
      : plan.strategy === 'intensity'
        ? 'Harder clean holds. Rest fully and stop the instant elbow lock or body line goes.'
        : plan.strategy === 'density'
          ? 'Short rests on purpose, but never chase the timer past the first loss of shape.'
          : // It said "about 2s before failure" while the hold screen called
            // the target: two instructions for the same set.
            'Come down at the target call, or sooner at the first loss of shape. Quality over seconds.'
  // Whether this hold has ever been logged: "your recent holds" is not a thing
  // to say about a skill added this morning.
  const heldBefore = state.sessions.some((session) =>
    session.sets.some((set) => set.exerciseId === step.keyExerciseId && set.section === 'main' && set.value > 0 && comparableSupportSet(set, now)),
  )
  const shortNote =
    target < 3
      ? ` ${heldBefore ? 'Your recent holds are short' : 'You said this hold is short for you right now'}, so these are too — that is a real dose, not a failure. If getting into the position or balancing is the struggle rather than strength, practising ${
          stepBefore(stepId) ? EXERCISE_BY_ID[stepBefore(stepId)!.keyExerciseId].name.toLowerCase() : 'an easier lean'
        } or using a smaller lean is worth reviewing with your replay.`
      : ''
  // What to do, not what is missing: every step starts with a hold that is not
  // there yet. On the floor the way in is a smaller lean; once the feet leave
  // it (the frog stand up), a smaller lean only puts them back down, and the
  // way in is the shape before this one.
  const placedBefore = stepBefore(stepId)
  const firstExposure = step.order >= STEP_BY_ID.advtuck.order && !heldBefore && reportedHold(state.assessment?.answers, step.keyExerciseId) === 0
  let easierPractice: { step: typeof step; seconds: number; shown: number } | undefined
  if (firstExposure) {
    for (let earlier = placedBefore; earlier; earlier = stepBefore(earlier.id)) {
      const shown = capacityOn(state, earlier.id, now)
      if (shown !== undefined && shown >= 2) {
        easierPractice = { step: earlier, seconds: clamp(Math.round(shown * 0.5), 1, earlier.unlockSec - 1), shown }
        break
      }
    }
    easierPractice ??= { step: STEP_BY_ID.foundations, seconds: 3, shown: 0 }
  }
  const canTryEntry = !firstExposure || Boolean(easierPractice && easierPractice.step.id === placedBefore?.id &&
    easierPractice.shown >= easierPractice.step.unlockSec * BRIDGE_SHARE && plan.challengeAllowed)
  const placementNote =
    plan.signals.totalSessions === 0 && state.assessment?.answers[step.keyExerciseId] === 0
      ? step.order >= 2 && placedBefore
        ? ` You said you cannot hold this yet — every step starts there, and your ${EXERCISE_BY_ID[placedBefore.keyExerciseId].name.toLowerCase()} is what it is built on. Hold the shape for as long as it stays clean, even a second or two; if it will not hold at all, take a shape between your ${EXERCISE_BY_ID[placedBefore.keyExerciseId].name.toLowerCase()} and this one, and open it up as it gets controlled.`
        : ' You said you cannot hold this yet — every step starts there. Use a smaller lean, shoulders only just past the wrists, so the target is holdable, and build the lean as it gets controlled.'
      : ''
  const transferNote = transferred
    ? ` No ${surface} holds are logged yet, so this target comes conservatively from your other surface — expect the first sets to tell you more.`
    : ''
  const easyDay = plan.strategy === 'technique' || plan.dayType === 'technique' || plan.dayType === 'deload'
  // ——— The bridge to the next step ———
  //
  // Once the current hold is halfway to its bar, the next shape is practised
  // directly: a few short attempts first, while fresh, then the drill that
  // teaches the change between the two shapes. Only on a day that allows a
  // maximal effort (it is one), never beside an unlock attempt (one maximal
  // focus per day), never on an easy day. Logged as main work on the next
  // step's own exercise, so it is filmed, judged by the camera, and — held
  // clean at its opening dose — opens the next step early (lib/bridge).
  const bridge = bridgeStatus(state, stepId, now)
  const bridging = Boolean(bridge?.open) && !easyDay && plan.challengeAllowed && !attemptQueued
  if (bridging && bridge) {
    const next = bridge.next
    const nextEx = EXERCISE_BY_ID[next.keyExerciseId]
    const balance = next.keyExerciseId === 'frog-stand'
    const answer = reportedHold(state.assessment?.answers, next.keyExerciseId)
    const firstEntry = next.order >= STEP_BY_ID.advtuck.order && answer !== undefined && answer < next.startSec &&
      !state.sessions.some((s) => s.sets.some((x) => x.exerciseId === next.keyExerciseId && x.section === 'main' && x.value > 0 && comparableSupportSet(x, now)))
    // Attempts, sized like any attempt: the target is the bar they attempt —
    // the next shape's opening dose, which is also its early-promotion hold —
    // held as long as it stays clean, with the call on credited time. Sized at
    // 70% of the best recent attempt instead, an athlete who came down at each
    // call was given 2s, then 1s, for good: simulated, the advanced tuck
    // attempts never came within reach of their 5s bar, and frog stand
    // practice slid from 10s to 5s.
    const bridgeTarget = firstEntry ? Math.max(1, Math.floor(answer)) : next.startSec
    blocks.push({
      exerciseId: next.keyExerciseId,
      sets: firstEntry ? 1 : nextEx.perSide ? 2 : 3,
      target: hold(bridgeTarget),
      // Brief maximal attempts: full recovery between them, but a two-second
      // hold does not need the rest a twenty-second one does.
      restSec: balance ? rAcc : restAfterHold(Math.max(rMain, 120), bridgeTarget),
      section: 'main',
      role: 'bridge',
      note: firstEntry
        ? `At setup you reported ${answer === 0 ? 'no clean hold yet' : `a short hold`} on the ${nextEx.name.toLowerCase()}. Try one controlled entry${nextEx.perSide ? ' on each side' : ''} while fresh. Come down by the ${bridgeTarget}s call. If the full shape is out of reach today, skip it and do the working holds on your ${step.name.toLowerCase()}.`
        : conservative(state.profile, now)
        ? `Practise a controlled entry into the ${nextEx.name.toLowerCase()}. Come down by the ${bridgeTarget}s target while you still have time in reserve. Skip the entry if you cannot settle into the shape comfortably.`
        : balance
        ? `Next shape: ${nextEx.name.toLowerCase()} practice, first while you are fresh. Balance comes from the fingertips — lean until the feet get light rather than jumping, and stay up as long as you can. Film one and review it against the checklist: ${next.startSec}s reviewed opens the step early once your lean reaches ${Math.round(bridge.promotionCurrentSec)}s.`
        : `Next shape, first while you are fresh: hold the ${nextEx.name.toLowerCase()} as long as it stays clean and come down at the first loss of shape — a one-second clean hold beats five ugly ones. ${next.startSec}s${nextEx.perSide ? ' each side' : ''} clean on camera opens the step early once your ${step.name.toLowerCase()} is verified past ${Math.round(bridge.promotionCurrentSec)}s; the call comes when it will count.`,
    })
  }

  scaleLeanPrimer(blocks, stepId, target)

  // A per-side hold is two rounds a set, so it starts a set lighter: one-leg
  // sessions otherwise spent their whole budget on the key hold and every
  // accessory was trimmed away. Next-shape attempts cost a set because they
  // are maximal straight-arm efforts; frog stand practice is a bent-arm
  // balance drill, and took a quarter of a beginner's lean practice for nothing.
  const maximalBridge = bridging && bridge?.next.keyExerciseId !== 'frog-stand'
  // The minute is counted on the day's base target, before the strategy: its
  // set delta is what makes a volume day longer and an intensity day shorter,
  // and counting the minute on the strategy's own target as well doubled both.
  // A fatigue day takes its light share of the sets, like its accessories.
  const fatigueDay = plan.dayType === 'technique' || plan.dayType === 'deload'
  const doseArgs = [baseTarget, plan.setsDelta, vol * (fatigueDay ? LIGHT_DOSE_SHARE : 1), attemptQueued || maximalBridge] as const
  const sideLess = EXERCISE_BY_ID[step.keyExerciseId]?.perSide ? 1 : 0
  const mainSets = firstExposure ? 1 : Math.max(2, mainHoldSets(...doseArgs) - sideLess)
  const reach = Math.max(0, mainSets - Math.max(2, mainHoldFloorSets(...doseArgs) - sideLess))
  // While bridging, the main holds lean toward the next shape too: the change
  // between two steps is a dial, not a switch.
  const lockoutCue =
    plan.accessoryEmphasis === 'lockout'
      ? ' Lock the elbows before the feet leave the floor; the moment they soften, the set is over.'
      : ''
  const bridgeCue = !bridging
    ? ''
    : stepId === 'tuck'
      ? ' Bridge open: hold each tuck with the back a little flatter than last week — the hip meter on Home tracks the opening.'
      : stepId === 'straddle'
        ? ' Bridge open: narrow the legs a few degrees at a time, keeping the line level.'
        : stepId === 'advtuck'
          ? ' Bridge open: keep the back flat while you lean a little further each week — the one-leg shape needs both.'
          : ''
  if (canTryEntry) blocks.push({
    exerciseId: step.keyExerciseId,
    sets: mainSets,
    ...(reach > 0 ? { reach } : {}),
    target: hold(firstExposure ? 1 : target),
    restSec: restAfterHold(rMain, target),
    section: 'main',
    role: 'skill',
    note: firstExposure
      ? `You reported no clean hold of this shape yet. Try one controlled entry${sideLess ? ' on each side' : ''}, then return to your ${easierPractice!.step.name.toLowerCase()}. Log only the time you hold the full shape. If you cannot hold it today, skip the entry and practise the earlier shape.`
      : `${strategyNote}${lockoutCue}${shortNote}${placementNote}${transferNote}${bridgeCue}`,
  })

  const easy = easyDay
  // Why the day is easy decides what eases. A fatigue day — the day after a
  // max test or an RPE 9+ session, a second session today, a scheduled easy
  // week — keeps the whole session at a light dose. A form-repair day eases
  // only the key hold. Easy days used to swap the pressing and leans for a
  // frog stand and scap push-ups, and the coach turns every day into a
  // form-repair day while the camera keeps flagging the same fault — so an
  // athlete with soft elbows lost the lockout leans built for them, and all
  // their pressing, for as long as the fault lasted.
  const light = plan.dayType === 'technique' || plan.dayType === 'deload'

  // The transition drill comes after the key holds, so the main volume is
  // practised fresh and the drill still lands while the arms are warm.
  if (bridging && stepId === 'tuck') {
    blocks.push({
      exerciseId: 'tuck-open-close',
      sets: 2,
      target: reps(3),
      restSec: rAcc,
      section: 'strength',
      role: 'bridge',
      note: 'The transition itself: from your tuck, open a little toward the flat back and return. Small range, locked arms, controlled landing.',
    })
  }

  // Band-assisted straddle: the full shape rehearsed with help, long before it
  // can be held free. At the straddle, and from the one-leg step once its
  // bridge opens; only with the kit to anchor it.
  if (
    (stepId === 'straddle' || (stepId === 'oneleg' && bridging)) &&
    hasEquipmentFor('band-straddle-planche', equipment) &&
    plan.strategy !== 'intensity'
  ) {
    blocks.push({
      exerciseId: 'band-straddle-planche',
      sets: light ? 2 : 3,
      target: hold(10),
      restSec: rAcc,
      section: 'strength',
      role: 'assisted',
      ...(light ? { light: true } : {}),
      note: 'Assisted practice in the real shape — same form rules as the free hold, same band and anchor every time so sessions compare. Never counts toward the unassisted unlock.',
    })
  }

  // Balanced and volume sessions keep an owned position in the session;
  // intensity protects freshness, while density protects the short-rest
  // identity. Tuck uses loaded leans below instead of Frog Stand as its
  // back-off — the exported history showed that generic previous-step rule was
  // making nearly every Tuck session look the same without adding useful
  // straight-arm capacity.
  const prev = stepBefore(stepId)
  if (easierPractice) {
    const earlier = easierPractice.step
    const cue = earlier.id === 'foundations' ? 'Keep your feet on the floor. Use a small lean you can control.' : 'Come down while your arms and body line are still controlled.'
    blocks.push({ exerciseId: earlier.keyExerciseId, sets: 2, target: hold(easierPractice.seconds), restSec: rMain, section: 'main',
      role: canTryEntry ? 'backoff' : 'skill', note: `Do your working holds in ${earlier.name.toLowerCase()} today. ${cue}` })
    if (!canTryEntry) adjustments.push(`${step.name} is your selected step. Build today's working holds in ${earlier.name} before trying that entry.`)
  } else if (
    prev &&
    stepId !== 'tuck' &&
    stepId !== 'frog' &&
    (plan.strategy === 'balanced' || plan.strategy === 'volume') &&
    !easy
  ) {
    blocks.push({
      exerciseId: prev.keyExerciseId,
      sets: plan.strategy === 'volume' ? 3 : 2,
      target: hold(clamp(Math.round(prev.unlockSec * 0.6), 5, prev.unlockSec)),
      restSec: rAcc,
      section: 'strength',
      role: 'backoff',
      note:
        plan.strategy === 'volume'
          ? 'Capacity work on a position you already own — clean accumulation, not a second max effort.'
          : 'A small back-off dose on the position you already own.',
    })
  }

  const supportStep = easierPractice?.step ?? step
  // A second loaded session on the same day is skill work only, as its day
  // reason says: balance practice and light protraction, no pressing.
  const skillOnly = plan.dayType === 'technique' && plan.signals.daysSinceLoaded === 0
  if (skillOnly) {
    blocks.push(
      {
        exerciseId: 'frog-stand',
        sets: 2,
        target: hold(15),
        restSec: rAcc,
        section: 'strength',
        role: 'balance',
        note: 'Balance practice — a lower-load skill drill, though not a free one for wrists.',
      },
      {
        exerciseId: 'scap-pushup',
        sets: 2,
        target: reps(8),
        restSec: Math.min(60, rAcc),
        section: 'strength',
        role: 'straight-arm',
        light: true,
        note: 'Light protraction practice — crisp reps, nowhere near failure. No loaded pressing or lean volume in a second session today.',
      },
    )
  } else {
    // ——— 3. The push-up version of the step ———
    const choice = pressingChoiceFor(supportStep.id, easierPractice?.shown ?? capacity)
    // A day with a joint complaint keeps its pressing but not the hardest of
    // it: a planche push-up is a maximal, deep-wrist press, so it steps down
    // to the pseudo planche push-up until the complaint is updated. A light
    // day steps down the same way — a planche push-up is maximal however few
    // reps are asked for.
    const easedForJoints = plan.loadPermission === 'reduced' && PLANCHE_PRESS.has(choice.exerciseId)
    const easedForDay = !easedForJoints && light && PLANCHE_PRESS.has(choice.exerciseId)
    const pressId = easedForJoints || easedForDay ? 'pppu' : pressWithinKit(choice.exerciseId, equipment)
    const pressKitNote = easedForJoints
      ? ` ${EXERCISE_BY_ID[choice.exerciseId].name} is set aside today for the joint you flagged — stop any set that makes it worse.`
      : easedForDay
        ? ` ${EXERCISE_BY_ID[choice.exerciseId].name} waits for a full day; today presses lighter.`
        : pressId !== choice.exerciseId
          ? ` ${EXERCISE_BY_ID[choice.exerciseId].name} needs parallettes, so this is the closest press your kit allows.`
          : ''
    const planchePress = PLANCHE_PRESS.has(pressId)
    const pressSets =
      plan.strategy === 'volume' ? 4 : plan.strategy === 'intensity' || plan.strategy === 'density' ? 3 : 3
    const pressDefault = PRESS_DEFAULT_REPS[pressId] ?? 5
    const pressTargetReps =
      plan.strategy === 'intensity' ? Math.max(1, pressDefault - (planchePress ? 1 : 2)) : pressDefault
    blocks.push({
      exerciseId: pressId,
      sets: light || (sharesWithLifts && plan.accessoryEmphasis !== 'pressing') ? 2 : scale(pressSets + (plan.accessoryEmphasis === 'pressing' ? 1 : 0)),
      target: reps(pressTargetReps),
      restSec: planchePress || plan.strategy === 'intensity' ? Math.max(rAcc, Math.round(rMain * 0.8)) : plan.strategy === 'density' ? Math.min(60, rAcc) : rAcc,
      section: 'strength',
      role: 'press',
      ...(light ? { light: true } : plan.accessoryEmphasis === 'pressing' ? { emphasis: true } : {}),
      note: `Push-up version of this step. ${choice.reason}${pressKitNote}${
        planchePress
          ? ' Can’t press back up yet? Lower slowly over about three seconds, step out, reset at the top — log the reps you completed.'
          : ''
      }`,
    })

    // ——— 4. Pressing accessory ———
    // Pseudo planche push-ups after the planche press; when the press already
    // is the pseudo planche push-up (or a plain push-up at Foundations), a
    // different pressing angle instead of the same exercise twice. Intensity
    // keeps one press and stops, for freshness; density keeps one press so the
    // session stays compact; a light day presses once.
    if (!light && ((!sharesWithLifts && plan.strategy !== 'intensity' && plan.strategy !== 'density') || plan.accessoryEmphasis === 'pressing')) {
      const accessoryId = pressId === 'pppu' ? 'pike-pushup' : 'pppu'
      blocks.push({
        exerciseId: accessoryId,
        sets: scale(plan.strategy === 'volume' ? 3 : plan.strategy === 'density' ? 2 : 3),
        target: reps(accessoryId === 'pike-pushup' ? 8 : 6),
        restSec: plan.strategy === 'density' ? Math.min(45, rAcc) : rAcc,
        section: 'strength',
        role: 'pressing',
        ...(plan.accessoryEmphasis === 'pressing' ? { emphasis: true } : {}),
        note:
          accessoryId === 'pppu'
            ? 'Bent-arm pressing in the lean — the same lean every rep, shoulders past the hands at the top and the bottom.'
            : accessoryId === 'pike-pushup'
              ? 'A second pressing angle — overhead-leaning strength that supports the press above.'
              : undefined,
      })
    }

    // ——— 5. Straight-arm accessory ———
    // Leans at every level from the frog stand up. At Foundations and the
    // lean itself the main work already is a lean, so protraction strength
    // takes the slot instead.
    const scapulaLimiter = plan.accessoryEmphasis === 'scapula'
    if (supportStep.order <= STEP_BY_ID.lean.order || scapulaLimiter) {
      blocks.push({
        exerciseId: 'scap-pushup',
        sets: light ? (scapulaLimiter ? 3 : 2) : scale(scapulaLimiter ? 4 : 3),
        target: reps(10),
        restSec: plan.strategy === 'density' ? Math.min(45, rAcc) : rAcc,
        section: 'strength',
        role: 'straight-arm',
        ...(scapulaLimiter ? { emphasis: true } : {}),
        ...(light ? { light: true } : {}),
        note: scapulaLimiter
          ? 'Scapular control is the limiter — finish every rep by pushing the floor fully away.'
          : 'Protraction strength — the push-away every straight-arm hold depends on. Finish each rep with the upper back gently rounded.',
      })
    }
    if (step.order >= STEP_BY_ID.frog.order && stepId === 'advtuck' && bridging) {
      // Bridging to the one-leg: the lean with one foot lifted trains the
      // square hips the next shape needs, and shows any side difference.
      blocks.push({
        exerciseId: 'one-leg-lean',
        sets: scale(2),
        target: hold(8),
        restSec: rAcc,
        section: 'strength',
        role: 'straight-arm',
        note: 'Bridge to the one-leg: a deep lean with one foot lifted, hips square. Same time each side; the weaker side goes first.',
      })
    } else if (supportStep.order >= STEP_BY_ID.frog.order) {
      const lockout = plan.accessoryEmphasis === 'lockout'
      blocks.push({
        exerciseId: 'planche-lean',
        // A lockout limiter keeps its extra set even on a light day: a locked
        // lean at a depth the elbows can hold is the repair, not extra load.
        sets: light
          ? 2 + (lockout ? 1 : 0)
          : sharesWithLifts && !lockout ? 2 : scale(
              (plan.strategy === 'intensity' || plan.strategy === 'density' ? 2 : plan.strategy === 'volume' && stepId === 'tuck' ? 4 : 3) +
                (lockout ? 1 : 0),
            ),
        target: hold(stepId === 'frog' || stepId === 'tuck' ? 12 : 10),
        restSec: plan.strategy === 'density' ? Math.min(45, rAcc) : rAcc,
        section: 'strength',
        role: 'straight-arm',
        ...(lockout ? { emphasis: true } : {}),
        ...(light ? { light: true } : {}),
        note: lockout
          ? 'Lockout practice — your camera keeps seeing soft elbows. Lock first, then lean: find the deepest lean your elbows stay fully locked in and hold there. Squeeze the triceps; a shallower locked lean beats a deep bent one.'
          : leanAccessoryNote(supportStep.id),
      })
    }

    // The coach's other measured limiters.
    if (plan.accessoryEmphasis === 'balance' && stepId !== 'frog') {
      blocks.splice(blocks.findIndex((b) => b.role === 'skill') + 1, 0, {
        exerciseId: 'frog-stand',
        sets: light ? 2 : scale(3),
        target: hold(20),
        restSec: rAcc,
        section: 'strength',
        role: 'balance',
        emphasis: true,
        note: 'Balance practice gets the extra time today.',
      })
    }
    if (plan.accessoryEmphasis === 'pressing' && pressId !== 'pppu' && !light) {
      // Already has a second press; pike push-ups add the overhead angle.
      blocks.push({
        exerciseId: 'pike-pushup',
        sets: scale(3),
        target: reps(8),
        restSec: rAcc,
        section: 'strength',
        role: 'pressing',
        emphasis: true,
        note: 'Extra bent-arm pressing — a supporting option for a stalled hold, not a guaranteed fix.',
      })
    }
    if (plan.strategy === 'volume' && step.order > STEP_BY_ID.lean.order && !scapulaLimiter) {
      blocks.push({
        exerciseId: 'scap-pushup',
        sets: scale(3),
        target: reps(10),
        restSec: rAcc,
        section: 'strength',
        role: 'straight-arm',
        note: 'Capacity support — repeat crisp protraction without turning the session into another max-strength day.',
      })
    }
  }

  // ——— 6. Core ———
  // Transition-specific trunk work while bridging: the flat back of the
  // advanced tuck is held by the posterior chain, and the straddle's straight,
  // raised legs by compression.
  if (bridging && plan.accessoryEmphasis !== 'core') {
    if (stepId === 'tuck') {
      blocks.push({
        exerciseId: 'arch-hold',
        sets: 2,
        target: hold(20),
        restSec: 45,
        section: 'core',
        role: 'core',
        note: 'For the flat back the advanced tuck needs: glutes and back extensors hold the line the tuck never asked for.',
      })
    } else if (stepId === 'oneleg') {
      blocks.push({
        exerciseId: 'leg-lifts',
        sets: 2,
        target: reps(8),
        restSec: 45,
        section: 'core',
        role: 'core',
        note: 'Compression for the straddle: straight legs that lift and stay lifted.',
      })
    }
  }
  if (plan.accessoryEmphasis === 'core') {
    blocks.push(
      {
        exerciseId: 'hollow-hold',
        sets: scale(4),
        target: hold(25),
        restSec: 60,
        section: 'core',
        role: 'core',
        emphasis: true,
        note: 'Body line is the limiter — lock ribs, pelvis and legs into one unit.',
      },
      { exerciseId: 'arch-hold', sets: scale(3), target: hold(20), restSec: 60, section: 'core', role: 'core', emphasis: true },
    )
  } else if (plan.strategy === 'density') {
    blocks.push({ exerciseId: 'hollow-rocks', sets: 3, target: reps(10), restSec: Math.min(40, rAcc), section: 'core', role: 'core' })
  } else {
    // On a fatigue day the core takes the light share like the rest: a fixed
    // 20s was overwritten by the progressed dose (44s on a deload day) and
    // its sets kept moving the progression.
    blocks.push({
      exerciseId: 'hollow-hold',
      sets: plan.strategy === 'volume' ? scale(3) : scale(2),
      target: hold(30),
      restSec: 45,
      section: 'core',
      role: 'core',
      ...(light ? { light: true } : {}),
    })
    if (step.order >= STEP_BY_ID.tuck.order && !easy && plan.strategy === 'balanced') {
      blocks.push({ exerciseId: 'l-sit', sets: 2, target: hold(12), restSec: 60, section: 'core', role: 'core' })
    }
  }

  // Cooldown.
  blocks.push(
    { exerciseId: 'wrist-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' },
    { exerciseId: 'shoulder-extension-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' },
  )
  const goal = STEP_BY_ID[state.profile.goalStepId ?? 'straddle']
  if (goal.order >= STEP_BY_ID.straddle.order && step.order >= STEP_BY_ID.tuck.order) {
    blocks.push({
      exerciseId: 'pancake-stretch',
      sets: 1,
      target: hold(step.order >= 5 ? 40 : 30),
      restSec: 10,
      section: 'cooldown',
      role: 'mobility',
      note:
        step.order < 5
          ? `${goal.name} goal — range now makes a wider straddle available later. Practice time, not a measure of straddle strength.`
          : undefined,
    })
  }

  // Kit first (so a substitute is sized like everything else), then capacity,
  // then a light day's share of the dose that capacity chose.
  const kit = resolveEquipment(blocks, equipment)
  const supportState = easierPractice ? { ...state, stepId: supportStep.id } : state
  const sized = capacityAdjustBlocks(supportState, kit.blocks, now, {
    allowFirstRep: !easyDay && !attemptQueued && !bridging && !options.reserveChallenge && plan.challengeAllowed,
  })
  const lightened = sized.blocks.map((b) => (b.light ? lightDose(b) : b))
  if (lightened.some((b) => b.light)) {
    adjustments.push(
      `Easy day: pressing and leans at about ${Math.round(LIGHT_DOSE_SHARE * 100)}% of your usual dose — keep the pattern, leave the fatigue. These sets do not change your accessory targets.`,
    )
  }

  // Shorter than a full day, long enough for the whole shape at its light dose. The usual length is what "Short"
  // is measured against; an explicit time is the budget (`sessionBudget`).
  const baseBudget = sessionBudget(state.settings.sessionMinutes, light)
  // One part of a mixed session is built at whatever it is given: the mixed
  // session decides what goes in, across all of its skills.
  const budget = options.part && minutesOverride !== undefined ? minutesOverride : sessionBudget(state.settings.sessionMinutes, light, minutesOverride)
  // Sides are expanded before trimming, so the budget accounts for the fact
  // that unilateral work costs twice as long.
  const skillBlocks = options.deferPressing
    ? lightened.filter((b) => b.role !== 'press' && b.role !== 'pressing').map((b) =>
        b.section === 'strength' && b.role === 'straight-arm' && !b.emphasis ? { ...b, sets: Math.min(2, b.sets) } : b)
    : lightened
  const whole = withSides(skillBlocks)
  const fit = fitToBudget(whole, budget, plan.accessoryEmphasis === 'core', state.settings.stopLatencySec, state.settings.phoneWithinReach)
  const fitted = fit.blocks
  // Whether the budget took anything off: a block, or a set.
  const trimmed = fit.dropped.length > 0 || totalSetsOf(fit.blocks) < totalSetsOf(whole)

  // Notes about blocks the budget then removed would describe a session the
  // athlete is not getting — "pseudo planche push-ups set to 4 reps" above a
  // list with no pseudo planche push-ups in it. Warm-up primers do not count
  // as the block being present: an 8-second primer lean is not the lean work.
  const present = new Set(fitted.filter((b) => b.section !== 'warmup').map((b) => b.exerciseId))
  kit.notes.forEach((note, i) => {
    const subject = kit.about[i]
    if (subject === undefined || present.has(subject)) adjustments.push(note)
  })
  // A progression note about a light block would quote a target the block no
  // longer has ("up to 9 reps" above a set of six).
  const lightIds = new Set(lightened.filter((b) => b.light).map((b) => b.exerciseId))
  sized.notes.forEach((note, i) => {
    if (present.has(sized.about[i]) && !lightIds.has(sized.about[i])) adjustments.push(note)
  })
  const droppedNames = droppedWorkNames(fit.dropped, fitted)
  if (droppedNames.length) {
    adjustments.push(
      options.part
        ? `Left out of the planche part to make room for today's other skills: ${joinWords(droppedNames)}. They come back on a planche-only day.`
        : `Left out to fit ${budget} minutes: ${joinWords(droppedNames)}. ${
            minutesOverride !== undefined
              ? budget < baseBudget
                ? 'They come back on a full-length day.'
                : 'A longer day keeps them.'
              : 'A longer session length in Settings keeps them.'
          }`,
    )
  }

  // The *fitted* length, not the requested one. `fitToBudget` protects the
  // warm-up, the key main work and a floor of sets, so a session that is
  // already near-minimal (a deload, say) cannot always reach a small budget —
  // and promising "about 15 minutes" for a 20-minute session is the kind of
  // number this app is not allowed to invent.
  const fittedMinutes = estimateMinutes(fitted, state.settings.stopLatencySec, state.settings.phoneWithinReach)
  // "Short" is a session the time took something from, or one that could not
  // get down to it — not one whose step simply holds less than the time given
  // (a light day's 24 minutes of a 30-minute cap was called "Trimmed …
  // accessories came off first" with nothing taken off).
  const shortened =
    minutesOverride !== undefined && fittedMinutes < baseBudget && !options.part && (trimmed || fittedMinutes > budget)
  if (minutesOverride !== undefined && !options.part && !trimmed && budget - fittedMinutes >= SHORTER_THAN_ASKED_MIN) {
    adjustments.push(
      `This session holds about ${fittedMinutes} minutes: everything the ${step.name.toLowerCase()} step programs today. Nothing is added just to fill the time.`,
    )
  }
  const strategy = STRATEGY_BY_ID[plan.strategy]
  const strategyContext = `${strategy.blurb} ${plan.dayReason}`
  return {
    id: `auto-${stepId}-${plan.dayType}-${plan.strategy}${shortened ? `-${budget}m` : ''}`,
    name: `${step.name} · ${strategy.name}${shortened ? ' · Short' : ''}`,
    focus: shortened
      ? `Trimmed to about ${fittedMinutes} minutes${
          fittedMinutes > budget ? ` — as short as this day gets without cutting the work that matters` : ''
        }. The warm-up and your main ${
          EXERCISE_BY_ID[step.keyExerciseId]?.name.toLowerCase() ?? 'work'
        } are intact; accessories came off first, because a short session you actually do beats a full one you skip. ${strategyContext}`
      : plan.limiter
        ? `${strategyContext} Current limiter: ${plan.limiter.label}. ${plan.limiter.prescription}`
        : strategyContext,
    minutes: fittedMinutes,
    kind: 'auto',
    blocks: fitted,
    strategy: plan.strategy,
    baseTargetSec: baseTarget,
    // The coach must recognise its own easy week afterwards (see signals).
    ...(plan.dayType === 'deload' ? { plannedDeload: true } : {}),
    purpose: easierPractice ? `Build your working holds in ${easierPractice.step.name.toLowerCase()}${canTryEntry ? ` with one optional controlled entry into ${step.name.toLowerCase()}` : ''}.`
      : skillOnly
      ? `Practise ${EXERCISE_BY_ID[step.keyExerciseId]?.name.toLowerCase() ?? step.name} at an easy dose, with balance and protraction work only — no pressing or leans in a second session today.`
      : light
        ? `Practise ${EXERCISE_BY_ID[step.keyExerciseId]?.name.toLowerCase() ?? step.name} at an easy dose, with the pressing and lean work kept light.`
        : easy
          ? `Practise ${EXERCISE_BY_ID[step.keyExerciseId]?.name.toLowerCase() ?? step.name} at easier targets so the position stays clean, then build the strength behind it as usual.`
          : `Practise ${EXERCISE_BY_ID[step.keyExerciseId]?.name.toLowerCase() ?? step.name} at a working dose, then build the pressing and straight-arm strength behind it.`,
    ...(adjustments.length ? { adjustments } : {}),
  }
}

function formCheckCapacity(state: AppState, stepId: StepId, now: number) {
  const key = STEP_BY_ID[stepId].keyExerciseId
  const surface = defaultSurface(state.profile.equipment, state.profile.preferredSurface)
  const since = now - MEASUREMENT_FRESH_DAYS * DAY
  // A zero stopped for effort or loss of position is known even without a positive timer record.
  const recent = state.sessions.filter((s) => s.endedAt >= since && s.endedAt <= now && s.workoutKind !== 'micro' && s.workoutName !== 'Quick Log')
    .sort((a, b) => b.endedAt - a.endedAt)
  for (const session of recent) {
    const sets = session.sets.filter((s) => s.exerciseId === key && s.kind === 'hold' && s.section === 'main' &&
      (s.surface === undefined || s.surface === surface) && s.at >= since && comparableSupportSet(s, now))
    if (!sets.length) continue
    if (sets.every((s) => s.value === 0 && (s.endReason === 'effort' || s.endReason === 'technique' || s.endReason === 'balance'))) return 0
    break
  }
  const paired = capacityOn(state, stepId, now)
  if (paired !== undefined) return paired
  const sides = recentSideCapacity(state, stepId, surface, now)
  if (sides && !sides.transferred && sides.value < 2) return sides.value
  const reported = reportedHold(state.assessment?.answers, key)
  return reported === 0 ? 0 : undefined
}

/** A working hold needs room to stop early. Use a known easier step if the requested shape is still an entry. */
function formCheckStep(state: AppState, stepId: StepId, now: number) {
  let step = STEP_BY_ID[stepId]
  const shown = formCheckCapacity(state, step.id, now)
  if (shown === undefined || shown >= 2) return step
  for (let previous = stepBefore(step.id); previous; previous = stepBefore(step.id)) {
    step = previous
    if ((formCheckCapacity(state, step.id, now) ?? 0) >= 2) break
  }
  return step
}

/** A teen's form check is ordinary practice: its working target and saved kind never mark a max measurement. */
function youthFormWorkout(state: AppState, requested: StepId, plan: CoachPlan, now: number, micro = false): Workout {
  const step = formCheckStep(state, requested, now)
  const exercise = EXERCISE_BY_ID[step.keyExerciseId]
  const base = cappedBase(adaptiveTarget(state, step.id, now), plan)
  const capacity = capacityOn(state, step.id, now)
  const sec = Math.min(cappedTarget(workingTargetSec(state, step.id, Math.min(1, plan.targetFactor), now), base, plan),
    capacity === undefined ? Infinity : Math.max(1, Math.floor(capacity * 0.65)), micro ? MICRO_HOLD_SEC : Infinity)
  const warmup = step.skill === 'planche' ? warmupFor(step.id, plan.warmup) : skillWarmup(step.skill, step.id, plan.warmup, sec)
  const prep = youthWarmup(state.profile, step.skill, step.id, warmup, sec, now)
  scaleLeanPrimer(prep, step.id, sec)
  const focus = `One comfortable ${sec}s ${exercise.name.toLowerCase()} hold${exercise.perSide ? ' on each side' : ''}. Come down at the target with time in reserve, or sooner if the shape changes or anything hurts.`
  const kit = resolveEquipment(withSides([...prep, { exerciseId: step.keyExerciseId, sets: 1, target: hold(sec), restSec: plan.restMainSec,
    section: 'main', role: 'skill', skill: step.skill, note: focus }]), state.profile.equipment)
  const adjustments = [...kit.notes]
  if (step.id !== requested) adjustments.unshift(`Use ${exercise.name.toLowerCase()} today. Your log or setup says the ${STEP_BY_ID[requested].name.toLowerCase()} is still a short entry.`)
  return { id: `${micro ? 'micro-easy' : 'form-check'}-${step.id}`, name: `${micro ? 'Minimum dose' : 'Form check'} · ${step.name}`,
    kind: micro ? 'micro' : 'auto', focus, blocks: kit.blocks,
    minutes: estimateMinutes(kit.blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach),
    purpose: 'Notice whether your shape stays steady at a working hold. You can rate it yourself or film it for a replay.',
    ...(adjustments.length ? { adjustments } : {}) }
}

/** One existing working round can grow a second after three comfortable practice days.
 * The athlete may always repeat the shorter hold. Stopping at this call still records a lower bound. */
function progressYouthWorkingHold(workout: Workout, state: AppState, plan: CoachPlan, now: number): Workout {
  if (!plan.challengeAllowed || plan.signals.skillRestDays < 2 || plan.signals.noisy ||
      workout.blocks.some((b) => b.section === 'main' && (b.role === 'attempt' || b.role === 'bridge'))) return workout
  const step = STEP_BY_ID[state.stepId]
  const key = step.keyExerciseId
  const regular = workout.blocks.find((b) => b.exerciseId === key && b.role === 'skill' && b.section === 'main')
  const perSide = Boolean(EXERCISE_BY_ID[key].perSide)
  const rounds = perSide ? 2 : 1
  if (!regular || regular.target.kind !== 'hold' || regular.sets < 2 * rounds || regular.light) return workout
  const target = regular.target.sec
  const ceiling = Math.floor(step.unlockSec * 0.65)
  // A one-second increase is a large jump on a very short entry.
  if (target < 4 || target >= ceiling) return workout
  const surface = defaultSurface(state.profile.equipment, state.profile.preferredSurface)
  const days = new Map<string, number>()
  const since = now - 28 * DAY
  const visits = state.sessions.filter((s) => s.endedAt >= since && s.endedAt <= now && s.workoutKind !== 'micro' && s.workoutName !== 'Quick Log')
    .sort((a, b) => b.endedAt - a.endedAt)
  for (const session of visits) {
    const sets = session.sets.filter((s) => s.section === 'main' && s.exerciseId === key && s.kind === 'hold' &&
      (s.surface === undefined || s.surface === surface) && s.at >= since && s.at <= now)
    if (!sets.length) continue
    if (session.completion === 'partial' || sets.length < 2 * rounds || sets.some((s) => !comparableSupportSet(s, now) ||
      humanRating(s.form) !== 'clean' || (s.rpe ?? session.rpe ?? 10) > 7 || isBarAttempt(s, step.id) || !stoppedAtTarget(s, step.id))) return workout
    const best = (side?: 'left' | 'right') => Math.max(0, ...sets.filter((s) => !side || s.side === side).map((s) => s.target))
    const shown = perSide ? Math.min(best('left'), best('right')) : best()
    const date = dayKey(sets[0].at)
    days.set(date, Math.min(days.get(date) ?? Infinity, shown))
    if (days.size === 3) break
  }
  if (days.size < 3) return workout
  // Target calls are floors. A recent independent measurement or placement supplies a real ceiling.
  const history = learningSeries(state, step.id, surface, now)
  if (history.transferred) return workout
  const assessment = state.assessment
  const told = assessment && assessment.at <= now && now - assessment.at <= MEASUREMENT_FRESH_DAYS * DAY
    ? reportedHold(assessment.answers, key) : undefined
  const measured = measuredLevel(history.points, now) ?? told
  const next = Math.min(ceiling, Math.min(...days.values()) + 1, measured === undefined ? Infinity : Math.floor(measured * 0.8))
  if (next <= target) return workout
  const note = `You reached the call with clean form on three practice days. If this round still feels comfortable, come down by ${next}s with time in reserve. You can repeat ${target}s or finish earlier.`
  const blocks = workout.blocks.flatMap((b) => b !== regular ? [b] : [
    { ...b, sets: b.sets - rounds, reach: Math.max(0, (b.reach ?? 0) - rounds) },
    { ...b, sets: rounds, target: hold(next), reach: Math.min(rounds, b.reach ?? 0), note },
  ])
  return { ...workout, blocks, minutes: estimateMinutes(blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach) }
}

/** A short max-effort test on a step's key hold for an adult. */
export function maxTestWorkout(stepId: StepId): Workout {
  const step = STEP_BY_ID[stepId]
  // Unilateral tests must be even, or one side gets an extra attempt and the
  // unlock could be earned off the strong side alone.
  const perSide = EXERCISE_BY_ID[step.keyExerciseId]?.perSide
  const attempts = perSide ? 4 : 3
  const skill = SKILLS[step.skill]
  // The short warm-up for the skill being tested: wrists for a hand support,
  // a hang for a bar, and so on.
  const warmup: Block[] =
    step.skill === 'planche'
      ? [
          { exerciseId: 'wrist-circles', sets: 1, target: reps(10), restSec: 15, section: 'warmup' },
          { exerciseId: 'wrist-rocks', sets: 1, target: reps(8), restSec: 20, section: 'warmup' },
        ]
      : skillWarmup(step.skill, stepId, 'short')
  const blocks: Block[] = [
    ...warmup,
    {
      exerciseId: step.keyExerciseId,
      sets: attempts,
      target: hold(step.unlockSec),
      restSec: 180,
      section: 'main',
      skill: step.skill,
      note: 'Film the attempt. Hold only while the shape stays clean, then confirm your rating and form check. Stopping early for pain or a lost position is the right call, not a failed test.',
    },
  ]
  return {
    id: `test-${stepId}`,
    name: `Max Test · ${step.name === 'Foundations' ? `${skill.name} foundations` : step.name}`,
    focus: `${perSide ? 'Two fresh max attempts per side' : 'Three fresh max attempts'} at the ${EXERCISE_BY_ID[step.keyExerciseId].name.toLowerCase()}. Hit ${step.unlockSec}s with athlete + filmed form confirmation to ${stepAfter(stepId) ? 'unlock the next step' : `meet ${skill.words.summit}’s bar`}.`,
    minutes: estimateMinutes(blocks),
    kind: 'test',
    blocks,
    purpose: 'Answer one question — what you can hold today, cleanly — at a fresh, planned opportunity.',
  }
}

/** A minimum dose's holds: short, maximal and few. */
export const MICRO_HOLD_SEC = 3
export const MICRO_HOLDS = 5

/**
 * Why there is no minimum dose today, or null when there may be one.
 *
 * It is maximal work, so it needs everything a max test needs — which rules
 * out a lighter day and a second hard session today — and more: not while the
 * camera keeps flagging the shape (easier positions come first there), and
 * once a day at most.
 */
export function microBlockedReason(state: AppState, plan: CoachPlan, now = Date.now(), request: WorkoutRequest = { source: 'micro', skills: [plan.skill] }): string | null {
  // The max-effort gate covers pain, energy, a hard session today and every
  // lighter day; what is left is the minimum dose's own.
  const challenge = challengeBlockedReason(plan)
  if (challenge) return challenge
  if (plan.strategy === 'technique') return 'your recent holds are losing their shape, and easier positions come first'
  const today = new Date(now).toDateString()
  if (state.sessions.some((s) => s.workoutKind === 'micro' && new Date(s.startedAt).toDateString() === today)) {
    return 'you already did one today'
  }
  return maximalHoldBlockedReason(state, plan, request, now)
}

/**
 * The minimum dose: a few short, maximal holds for a day a full session will
 * not happen.
 *
 * At the hardest shape held clean — the next shape once the bridge is open,
 * otherwise the step's own hold leaned further than the working sets. Short
 * maximal holds were the stronger tendon stimulus in the one trial comparing
 * hold lengths (3 s against 12 s, ledger §2), and brief daily maximal holds
 * raised strength in small trials on simpler movements (ledger §12) — none on
 * the planche, which the copy says. It is extra, not a session: kept out of
 * the coach's learning, the frequency signal and the weekly goal, and its
 * targets never move set to set.
 */
export function microDoseWorkout(state: AppState, plan: CoachPlan, now = Date.now()): Workout {
  if (conservative(state.profile, now)) return youthFormWorkout(state, state.stepId, plan, now, true)
  const step = STEP_BY_ID[state.stepId]
  const bridge = bridgeStatus(state, step.id, now)
  const next = bridge?.open ? bridge.next : undefined
  const shape = next ?? step
  const exercise = EXERCISE_BY_ID[shape.keyExerciseId]
  const shown = capacityOn(state, shape.id, now)
  // About three seconds where the athlete has held more; never past what they
  // have shown, and a short opener on a next shape not held yet.
  const target =
    shown !== undefined
      ? clamp(Math.floor(shown), 1, MICRO_HOLD_SEC)
      : next
        ? clamp(Math.round(next.startSec * 0.4), 1, MICRO_HOLD_SEC)
        : MICRO_HOLD_SEC
  const skill = SKILLS[step.skill]
  const warmLevel: WarmupLevel = plan.warmup === 'extended' ? 'extended' : 'short'
  const blocks: Block[] = [
    // Wrists and a primer lean are the warm-up three-second holds need; a coach
    // that asked for the extended one (skipped warm-ups, a cold start) gets it.
    ...(step.skill === 'planche' ? warmupFor(step.id, warmLevel) : skillWarmup(step.skill, step.id, warmLevel, adaptiveTarget(state, step.id, now))),
    {
      exerciseId: shape.keyExerciseId,
      // A per-side hold is a pair of rounds a set.
      sets: exercise.perSide ? 3 : MICRO_HOLDS,
      target: hold(target),
      restSec: 40,
      section: 'main',
      role: next ? 'bridge' : 'skill',
      note: next
        ? `Short, hard holds at the ${exercise.name.toLowerCase()} — the shape you are building toward. About ${target}s each, and stop the moment the shape goes. Filmed and held clean, they count like any other attempt.`
        : step.skill === 'planche'
          ? `Short, hard holds: lean further than in your working sets, until about ${target}s is all you could hold clean. Stop the moment the shape goes — a held position, not a struggle.`
          : `Short, hard holds: the hardest version of the position you can keep clean for about ${target}s. Stop the moment the shape goes — a held position, not a struggle.`,
    },
    step.skill === 'planche' || !skill.program?.cooldown[0]
      ? { exerciseId: 'wrist-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' }
      : {
          exerciseId: skill.program.cooldown[0].exerciseId,
          sets: 1,
          target: hold(skill.program.cooldown[0].amount),
          restSec: 10,
          section: 'cooldown',
        },
  ]
  scaleLeanPrimer(blocks, step.id, adaptiveTarget(state, step.id, now))
  const kit = resolveEquipment(blocks, state.profile.equipment)
  const sided = withSides(kit.blocks)
  return {
    id: `micro-${step.id}`,
    name: `${step.name === 'Foundations' ? `${skill.name} foundations` : step.name} · Minimum dose`,
    focus: `A few short, maximal holds for a day a full session will not happen — it does not replace your sessions. Brief maximal holds raised strength in small trials on simpler movements; none tested the ${skill.name.toLowerCase()}.`,
    minutes: estimateMinutes(sided, state.settings.stopLatencySec, state.settings.phoneWithinReach),
    kind: 'micro',
    blocks: sided,
    // Counted the way the block is: a per-side shape is three a side.
    purpose: `${exercise.perSide ? '3 short, hard holds each side' : `${MICRO_HOLDS} short, hard holds`} ${
      next ? 'at the next shape' : 'at the hardest version of your hold you can keep clean'
    }, then done.`,
    ...(kit.notes.length ? { adjustments: kit.notes } : {}),
  }
}

function template(w: Omit<Workout, 'minutes' | 'kind'> & { kind?: Workout['kind'] }): Workout {
  // Minutes come from the blocks, not a hand-typed label: "Quick Ten" must not
  // claim ten minutes it does not fit in.
  return { ...w, kind: 'template', minutes: estimateMinutes(w.blocks) }
}

export const TEMPLATES: Workout[] = [
  template({
    // Id kept so history and links still resolve; the old name ("Armor") and
    // "your future self says thanks" promised protection no routine provides.
    id: 'wrist-armor',
    name: 'Wrist Prep',
    focus:
      'Wrist preparation: controlled range, then light loading. Preparation, not treatment — it does not make a sore wrist safe to load.',
    purpose: 'Prepare wrists for straight-arm loading.',
    blocks: [
      { exerciseId: 'wrist-circles', sets: 2, target: reps(10), restSec: 15, section: 'main' },
      { exerciseId: 'wrist-rocks', sets: 3, target: reps(10), restSec: 30, section: 'main' },
      { exerciseId: 'palm-lifts', sets: 3, target: reps(10), restSec: 30, section: 'main' },
      { exerciseId: 'ppp-hold', sets: 2, target: hold(15), restSec: 60, section: 'main' },
      { exerciseId: 'wrist-stretch', sets: 2, target: hold(30), restSec: 20, section: 'cooldown' },
    ],
  }),
  template({
    id: 'push-strength',
    name: 'Push Strength',
    focus: 'Bent-arm pressing volume for the days you want to build supporting strength, not test the skill.',
    purpose: 'Bent-arm pressing support, kept separate from straight-arm skill time.',
    blocks: [
      { exerciseId: 'wrist-circles', sets: 1, target: reps(10), restSec: 15, section: 'warmup' },
      { exerciseId: 'scap-pushup', sets: 2, target: reps(10), restSec: 30, section: 'warmup' },
      { exerciseId: 'pppu', sets: 4, target: reps(6), restSec: 150, section: 'main' },
      { exerciseId: 'pike-pushup', sets: 4, target: reps(8), restSec: 120, section: 'main' },
      { exerciseId: 'dip', sets: 3, target: reps(8), restSec: 120, section: 'strength' },
      { exerciseId: 'pushup', sets: 2, target: reps(15), restSec: 90, section: 'strength' },
      { exerciseId: 'shoulder-extension-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' },
    ],
  }),
  template({
    id: 'pull-strength',
    name: 'Pull Strength',
    focus: 'Pulling volume for the days you want to build the base under a front lever or a flag, not test the skill.',
    purpose: 'Bent-arm pulling support, kept separate from straight-arm lever time.',
    blocks: [
      { exerciseId: 'arm-circles', sets: 1, target: reps(10), restSec: 15, section: 'warmup' },
      { exerciseId: 'dead-hang', sets: 1, target: hold(20), restSec: 30, section: 'warmup' },
      { exerciseId: 'scap-pull', sets: 3, target: reps(8), restSec: 60, section: 'main' },
      { exerciseId: 'pullup', sets: 4, target: reps(5), restSec: 150, section: 'main' },
      { exerciseId: 'inverted-row', sets: 2, target: reps(8), restSec: 90, section: 'strength' },
      { exerciseId: 'hanging-knee-raise', sets: 3, target: reps(8), restSec: 75, section: 'core' },
      { exerciseId: 'lat-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' },
    ],
  }),
  template({
    id: 'setup-practice',
    name: 'Setup Practice',
    focus:
      'Learn one repeatable lean setup: the same hand position, foot position and lean every set, entered and left under control. Success is a setup you can reproduce, not a longer hold.',
    purpose: 'Learn a repeatable setup, so later sets are comparable.',
    blocks: [
      { exerciseId: 'wrist-circles', sets: 1, target: reps(10), restSec: 15, section: 'warmup' },
      { exerciseId: 'wrist-rocks', sets: 1, target: reps(8), restSec: 20, section: 'warmup' },
      {
        exerciseId: 'scap-pushup',
        sets: 2,
        target: reps(8),
        restSec: 45,
        section: 'main',
        note: 'Teaching reps — on your knees is fine. Elbows and trunk stay still; only the shoulder blades move.',
      },
      {
        exerciseId: 'planche-lean',
        sets: 4,
        target: hold(6),
        restSec: 75,
        section: 'main',
        note: 'Mark your hand and foot positions. Lean only as far as you can return from with straight arms, and film one set side-on.',
      },
      { exerciseId: 'wrist-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' },
    ],
  }),
  template({
    id: 'balance-skill',
    name: 'Balance & Skill',
    focus: 'Lower-fatigue hand-balance practice: frog stand, wall line work, easy leans.',
    purpose: 'Balance and position practice.',
    blocks: [
      { exerciseId: 'wrist-circles', sets: 1, target: reps(10), restSec: 15, section: 'warmup' },
      { exerciseId: 'wrist-rocks', sets: 2, target: reps(8), restSec: 20, section: 'warmup' },
      { exerciseId: 'frog-stand', sets: 5, target: hold(20), restSec: 90, section: 'main' },
      { exerciseId: 'wall-handstand', sets: 3, target: hold(20), restSec: 120, section: 'main' },
      { exerciseId: 'planche-lean', sets: 3, target: hold(10), restSec: 90, section: 'strength' },
      { exerciseId: 'wrist-stretch', sets: 1, target: hold(30), restSec: 10, section: 'cooldown' },
    ],
  }),
  template({
    id: 'core-compression',
    name: 'Core & Compression',
    focus: 'Hollow, L-sit and pike compression — trunk and compression support for holding a flat line.',
    purpose: 'Trunk and compression support.',
    blocks: [
      { exerciseId: 'hollow-hold', sets: 3, target: hold(30), restSec: 60, section: 'main' },
      { exerciseId: 'hollow-rocks', sets: 3, target: reps(12), restSec: 60, section: 'main' },
      { exerciseId: 'l-sit', sets: 4, target: hold(12), restSec: 90, section: 'main' },
      { exerciseId: 'leg-lifts', sets: 3, target: reps(10), restSec: 60, section: 'strength' },
      { exerciseId: 'arch-hold', sets: 3, target: hold(20), restSec: 60, section: 'strength' },
      { exerciseId: 'pancake-stretch', sets: 2, target: hold(40), restSec: 30, section: 'cooldown' },
    ],
  }),
  template({
    id: 'deload',
    name: 'Deload Flow',
    focus:
      'Lower volume and easy targets for a lighter week. Periodic easy weeks are common practice; trials have not shown they add strength, so treat this as a choice rather than a requirement.',
    purpose: 'A deliberately lighter session.',
    blocks: [
      { exerciseId: 'wrist-circles', sets: 2, target: reps(10), restSec: 20, section: 'warmup' },
      { exerciseId: 'wrist-rocks', sets: 2, target: reps(8), restSec: 30, section: 'warmup' },
      { exerciseId: 'scap-pushup', sets: 2, target: reps(8), restSec: 45, section: 'main' },
      { exerciseId: 'planche-lean', sets: 3, target: hold(8), restSec: 90, section: 'main', note: 'Gentle lean, well shy of max.' },
      { exerciseId: 'hollow-hold', sets: 2, target: hold(20), restSec: 60, section: 'core' },
      { exerciseId: 'wrist-stretch', sets: 2, target: hold(30), restSec: 20, section: 'cooldown' },
      { exerciseId: 'shoulder-extension-stretch', sets: 1, target: hold(40), restSec: 10, section: 'cooldown' },
    ],
  }),
  template({
    id: 'quick-ten',
    name: 'Quick Ten',
    focus: 'A short session: brief preparation and a small amount of familiar main work. Shortened by removing work, never by cutting rest short.',
    purpose: 'A genuinely short session.',
    blocks: [
      { exerciseId: 'wrist-circles', sets: 1, target: reps(10), restSec: 10, section: 'warmup' },
      { exerciseId: 'planche-lean', sets: 3, target: hold(10), restSec: 60, section: 'main' },
      { exerciseId: 'pppu', sets: 2, target: reps(5), restSec: 60, section: 'main' },
    ],
  }),
]

export const TEMPLATE_BY_ID: Record<string, Workout> = Object.fromEntries(TEMPLATES.map((t) => [t.id, t]))

/**
 * The skills a focused session serves; a template not listed serves everyone.
 * Most of these were written for the planche — leans, frog stands, planche
 * push-ups — and offering "Quick Ten: planche leans" to someone training only
 * the front lever is offering them another athlete's session.
 */
export const TEMPLATE_SKILLS: Record<string, SkillId[]> = {
  'wrist-armor': ['planche', 'handstand', 'ninety'],
  'push-strength': ['planche', 'handstand', 'ninety'],
  'pull-strength': ['frontlever', 'flag'],
  'setup-practice': ['planche'],
  'balance-skill': ['planche', 'handstand'],
  deload: ['planche'],
  'quick-ten': ['planche'],
}

/**
 * The focused sessions worth offering this athlete: those that serve a skill
 * they train, and whose main work they have the kit for. A template started
 * some other way (an old link, a saved request) still resolves by id.
 */
export function templatesFor(state: Pick<AppState, 'profile'>): Workout[] {
  const skills = state.profile.skills?.length ? state.profile.skills : (['planche'] as SkillId[])
  return TEMPLATES.filter((t) => {
    const serves = TEMPLATE_SKILLS[t.id]
    if (serves && !serves.some((skill) => skills.includes(skill))) return false
    const main = t.blocks.filter((block) => block.section === 'main')
    return main.some((block) => (EXERCISE_BY_ID[block.exerciseId]?.requires ?? []).every((id) => ownsKit(state.profile.equipment, id)))
  })
}

/**
 * Why a maximal test is not on today, in the athlete's words — or null when it is.
 */
export function challengeBlockedReason(plan: CoachPlan): string | null {
  if (plan.challengeAllowed) return null
  if (plan.loadPermission === 'none') return 'what you reported means no loaded work today'
  if (plan.signals.persistentComplaint) return 'a joint complaint keeps coming back'
  if (plan.openConcern && plan.loadPermission === 'reduced') {
    // By how old the report is, not by how it reached the plan: an answer
    // given a minute ago is stored like any other, and Home then said "a joint
    // report has not been updated" straight after the update.
    const age = plan.signals.daysSinceCheckIn
    if (age === 0) return 'you flagged a joint today'
    if (age !== null && age <= 7) return `you flagged a joint ${age === 1 ? 'yesterday' : `${age} days ago`}`
    return 'a joint report has not been updated'
  }
  if (plan.loadPermission === 'reduced') return 'today’s readiness calls for reduced loading'
  // The latest answer was "good", so none of the joint reasons above apply:
  // what holds maximal work back is the first loaded session after the report.
  if (plan.signals.returningFromPain) return 'this is your first session back after a pain report'
  if (plan.gapReturn) return `this is your first session back after ${plan.gapReturn.days} days without a log`
  if (plan.insideRest) return `today sits inside your ${plan.insideRest.ruleHours} h rest rule`
  if (plan.signals.daysSinceLoaded === 0) return 'you already trained hard today'
  if (plan.dayType === 'deload') return 'this is a scheduled easy week'
  if (plan.dayType === 'technique' || plan.dayType === 'recovery') return 'today is set up as a lighter day'
  return 'you reported low energy'
}

/** A queued test uses the equipment still present where the athlete will take it. */
function maximalRequestAt(state: AppState, request: WorkoutRequest, now: number): WorkoutRequest {
  const savedPlace = request.placeId && state.gym?.locations.some((place) => place.id === request.placeId)
  return atPlanPlace(state, savedPlace ? { ...request, kit: undefined } : request, request.placeId, now)
}

/** The tested shape, its equipment and shared recovery must all be available today. */
export function maximalHoldBlockedReason(stateIn: AppState, planIn: CoachPlan, request: WorkoutRequest, now = Date.now()): string | null {
  const state = wholeState(stateIn)
  const skill = lineupFor(state, request, now)[0].skill
  const view = skillView(state, skill)
  const plan = planIn.skill === skill ? planIn : buildPlan(view, now)
  const readiness = challengeBlockedReason(plan)
  if (readiness) return readiness
  const placed = maximalRequestAt(state, request, now)
  const step = request.stepId ?? view.stepId
  const youth = conservative(state.profile, now)
  const bridge = request.source === 'micro' && !youth ? bridgeStatus(view, step, now) : undefined
  const shape = youth ? formCheckStep(withRequestKit(view, placed), step, now).id : bridge?.open ? bridge.next.id : step
  const needs = missingKit(skill, placed.kit ?? state.profile.equipment, shape)
  if (needs.length) {
    const place = state.gym?.locations.find((location) => location.id === placed.placeId)
    return `the ${STEP_BY_ID[shape].name.toLowerCase()} needs ${kitNeedsPhrase(needs)}${place ? ` at ${place.name}` : ' here'}`
  }
  const rest = request.insideRest ?? holdRestWindow(state, skill, now)
  return rest ? `today sits inside your ${rest.ruleHours} h rest rule` : null
}

/**
 * The one way a workout is built for an athlete to start.
 *
 * Every entry point — today's session, a short version, a template, a max test,
 * and the rebuild after a readiness answer — comes through here, so the final
 * decision is made once, with the latest answers, the current date, the
 * athlete's equipment and their measured capacity:
 *
 * - no-load days become the pain-safe session whatever was requested;
 * - a max test needs today's challenge permission, otherwise it becomes an
 *   ordinary session and says why;
 * - a template is scaled by the plan's decision, never by the raw answer;
 * - a requested short version survives the readiness re-plan.
 *
 * Nothing may widen what this allows; later steps can only choose within it.
 */
export function finalizeWorkout(
  state: AppState,
  request: WorkoutRequest,
  freshCheckIn?: CheckIn,
  now = Date.now(),
): Workout {
  return finalizeWorkoutWithPlan(state, request, freshCheckIn, now).workout
}

/** `finalizeWorkout`, plus the plan it was decided from (for the check-in question). */
export function finalizeWorkoutWithPlan(
  state: AppState,
  request: WorkoutRequest,
  freshCheckIn?: CheckIn,
  now = Date.now(),
): { workout: Workout; plan: CoachPlan; lineup: LineupEntry[] } {
  const built = withRequestKit(wholeState(state), request, now)
  return finalizeFromPlan(state, request, planForToday(built, now, freshCheckIn, request), now, freshCheckIn)
}

/** A personal plan specifies working sets itself. Apply today's readiness once, before expanding sides. */
function personalSession(state: AppState, request: WorkoutRequest, plan: CoachPlan, now: number): Workout {
  const routine = readSkillRoutine(request.routine)
  const work = routine?.items.map(routineBlock) ?? []
  const kit = state.profile.equipment
  if (!routine || !work.length || work.some((b) => !hasEquipmentFor(b.exerciseId, kit))) {
    return { ...painSafeRecoveryWorkout(), adjustments: ['Check the exercises and equipment in your saved routine before starting it.'] }
  }
  const skills = [...new Set(work.flatMap((block) => block.skill ? [block.skill] : []))]
  const warmup: Block[] = []
  const notes: string[] = []
  const extended = plan.warmup === 'extended'
  const required = skills.some((s) => needsYouthWarmup(state.profile, s, now))
  if (routine.warmup || extended || required) {
    for (const skill of skills) {
      const first = work.find((b) => b.skill === skill)!
      const step = stepForKeyExercise(first.exerciseId)?.id ?? stepOfSkill(state, skill)
      const seconds = first.target.kind === 'hold' ? first.target.sec : undefined
      const prep = skill === 'planche' ? warmupFor(step, plan.warmup) : skillWarmup(skill, step, plan.warmup, seconds)
      if (skill === 'planche' && seconds) scaleLeanPrimer(prep, step, seconds)
      for (const b of youthWarmup(state.profile, skill, step, prep, seconds, now)) {
        if (!hasEquipmentFor(b.exerciseId, kit)) continue
        // Very short personal holds can fall below the standard primer's minimum.
        if (b.target.kind === 'hold') {
          const matching = work.find((w) => w.exerciseId === b.exerciseId)
          if (matching?.target.kind === 'hold') b.target = hold(Math.min(b.target.sec, Math.ceil(matching.target.sec / 2)))
        }
        const prior = warmup.find((w) => w.exerciseId === b.exerciseId)
        if (prior) prior.sets = Math.max(prior.sets, b.sets)
        else warmup.push(b)
      }
    }
    if (!warmup.length) warmup.push(
      { exerciseId: 'arm-circles', section: 'warmup', sets: 1, target: reps(10), restSec: 10 },
      { exerciseId: 'wrist-circles', section: 'warmup', sets: 1, target: reps(10), restSec: 10 },
    )
    if (!routine.warmup) notes.push(required ? 'Skill preparation stays in this session for your age setting.' : 'Today’s check-in calls for a longer warm-up.')
  }
  const title = ['Quick Log', 'Deload Flow'].includes(routine.name) ? routine.name + ' · Custom' : routine.name
  const original: Workout = { id: 'personal-session', name: title, kind: 'template', skills, minutes: 0,
    focus: 'Your exercises in your order. Keep each set controlled and stop if it hurts.', blocks: [...warmup, ...work] }
  const scaled = restrictTemplate(original, plan)
  if (scaled.id !== original.id) notes.push(plan.insideRest
    ? 'Recent training calls for lighter practice. The saved routine keeps its original targets.'
    : 'The coach adjusted today’s practice for readiness. Your saved routine stays the same.')
  const blocks = withSides(scaled.blocks)
  return { ...scaled, blocks, adjustments: notes,
    minutes: estimateMinutes(blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach) }
}

/**
 * The kit available for this build (`WorkoutRequest.kit`): when it names
 * anything it REPLACES the athlete's own list for this build only, with the
 * floor always there. A gym opener is therefore built from the gym's kit, never
 * from a home wall or dip bars that are not in the room. Nothing is stored.
 * A request without kit (absent or empty) returns the very same state, so it
 * builds exactly what it always built.
 */
export function withRequestKit(state: AppState, request: WorkoutRequest, now = Date.now()): AppState {
  if (!request.kit?.length && !request.placeId && !request.surface) return state
  const equipment = skillWorkoutKit(state, request)
  const preferredSurface = skillWorkoutSurface(state, request, now)
  return { ...state, profile: { ...state.profile, equipment, preferredSurface } }
}

/** What a request tells the plan beyond the log: a pick made inside the rest rule. */
function planContext(request: WorkoutRequest): PlanContext | undefined {
  return request.insideRest ? { insideRest: request.insideRest } : undefined
}

/** Whether a plan was built for the same rest-rule note a request carries. */
function sameInsideRest(plan: CoachPlan, context: PlanContext | undefined): boolean {
  const built = plan.insideRest
  const asked = context?.insideRest
  if (!built || !asked) return !built && !asked
  return built.hours === asked.hours && built.ruleHours === asked.ruleHours
}

/**
 * The plan for the skill that leads a session — what the screens show as
 * "today". For an athlete training the planche alone this is `buildPlan(state)`;
 * with several skills it is the plan of whichever leads the line-up.
 */
export function planForToday(
  stateIn: AppState,
  now = Date.now(),
  freshCheckIn?: CheckIn,
  request: WorkoutRequest = { source: 'auto' },
): CoachPlan {
  const state = wholeState(stateIn)
  const lead = lineupFor(state, request, now, freshCheckIn)[0].skill
  return buildPlan(skillView(state, lead), now, freshCheckIn, planContext(request))
}

/**
 * The strategy that shaped a workout's lead skill: the planche's sits at the
 * top level, every other skill's in its own notes.
 */
export function leadStrategy(workout: Pick<Workout, 'strategy' | 'skills' | 'skillMeta'>): StrategyId | undefined {
  const lead = workout.skills?.[0]
  if (!lead || lead === 'planche') return workout.strategy
  return workout.skillMeta?.[lead]?.strategy
}

/**
 * Put a single-skill workout's coaching record where its skill's lives: the
 * planche's at the top level (where it has always been), any other skill's in
 * `skillMeta` — so a front lever day is never read as a planche strategy trial.
 */
function recordFor(workout: Workout, skill: SkillId): Workout {
  if (workout.skills) return workout
  if (skill === 'planche') return { ...workout, skills: ['planche'] }
  const { strategy, baseTargetSec, ...rest } = workout
  const retest = workout.blocks.some((b) => b.retest)
  // The pain-safe session carries a strategy label for display only; it was
  // not shaped for this skill and records nothing against it.
  const shaped = workout.kind === 'auto' && !workout.id.startsWith('pain-safe-recovery')
  return {
    ...rest,
    skills: [skill],
    ...(shaped
      ? {
          skillMeta: {
            [skill]: {
              ...(strategy ? { strategy } : {}),
              ...(baseTargetSec !== undefined ? { baseTargetSec } : {}),
              ...(retest ? { retest: true } : {}),
            },
          },
        }
      : {}),
  }
}

/**
 * The same decision from a plan already built for this state and moment —
 * for screens that preview several requests at once (one plan, many cards).
 * The plan must come from `planForToday(state, now)`; a plan built for a skill
 * other than the one that leads this request is rebuilt rather than trusted.
 *
 * With several skills in the line-up the session is a mixed one: each skill's
 * part is built from its own plan, and the rails are the body's — a no-load
 * day is a no-load day for every skill.
 */
export function finalizeFromPlan(
  stateIn: AppState,
  request: WorkoutRequest,
  planIn: CoachPlan,
  now = Date.now(),
  freshCheckIn?: CheckIn,
): { workout: Workout; plan: CoachPlan; lineup: LineupEntry[] } {
  const original = wholeState(stateIn)
  const maximal = request.source === 'test' || request.source === 'micro'
  if (maximal) request = maximalRequestAt(original, request, now)
  const whole = withRequestKit(original, request, now)
  if (request.source === 'template' && request.routine) {
    const blocks = readSkillRoutine(request.routine)?.items.map(routineBlock) ?? []
    const skills = [...new Set(blocks.flatMap((b) => b.skill ? [b.skill] : []))]
    const recoverySkills = new Set<SkillId>()
    for (const b of blocks) {
      const category = EXERCISE_BY_ID[b.exerciseId].category
      const family = restFamilyOf(b) ?? category
      const skill = family === 'push' ? 'planche' : family === 'pull' ? 'frontlever' : b.skill
      if (skill) recoverySkills.add(skill)
    }
    const recovery = [...recoverySkills].flatMap((skill) => holdRestWindow(original, skill, now) ?? [])
      .sort((a, b) => a.hours - b.hours)[0]
    request = { ...request, skills, insideRest: recovery }
  }
  const lineup = lineupFor(whole, request, now, freshCheckIn)
  const lead = lineup[0].skill
  if (maximal) {
    const rest = holdRestWindow(original, lead, now)
    if (rest) request = { ...request, insideRest: rest }
  }
  const state = skillView(whole, lead)
  const context = planContext(request)
  // A plan built without the request's rest-rule note is rebuilt with it: the
  // screens preview many requests from one plan, and a picked day inside the
  // rest rule must not borrow an ordinary day's.
  const surface = defaultSurface(whole.profile.equipment, whole.profile.preferredSurface)
  const plan = planIn.skill === lead && planIn.trainingSurface === surface && sameInsideRest(planIn, context)
    ? planIn : buildPlan(state, now, freshCheckIn, context)
  /** Today's coach-built session: one skill, or the line-up mixed. */
  const coachSession = (): Workout => {
    if (lineup.length === 1) return todaysSession(state, plan, request.minutes, { now, deferPressing: request.deferPressing, deferPulling: request.deferPulling, ...(request.focus ? { focus: request.focus } : {}) })
    const plans: Partial<Record<SkillId, CoachPlan>> = { [lead]: plan }
    for (const entry of lineup) {
      plans[entry.skill] ??= buildPlan(skillView(whole, entry.skill), now, freshCheckIn, context)
    }
    const reserveChallenge = Object.values(plans).some((p) => p.challengeAllowed && (p.queueUnlockAttempt || p.queueRetest))
    return mixedSession(whole, lineup, plans, (view, p, minutes) => todaysSession(view, p, minutes, { part: true, reserveChallenge, now }), request.minutes)
  }
  const adjustments: string[] = []
  let workout: Workout

  if (plan.loadPermission === 'none') {
    workout = painSafeRecoveryWorkout(plan.signals.lastCheckIn?.regions ?? [])
    if (request.source !== 'auto') {
      adjustments.push(
        `You asked for ${
          request.source === 'test' ? (conservative(state.profile, now) ? 'a form check' : 'a max test') : (TEMPLATE_BY_ID[request.templateId ?? '']?.name ?? 'a session')
        }, but no loaded work is appropriate today — this is the pain-safe session instead.`,
      )
    }
  } else if (request.source === 'test') {
    const blocked = maximalHoldBlockedReason(original, plan, request, now)
    if (blocked) {
      workout = coachSession()
      adjustments.push(conservative(state.profile, now) ? `Your form check waits because ${blocked}. Follow today’s adjusted session.`
        : `No max test today because ${blocked} — this is an ordinary session instead, with no maximal attempt.`)
    } else if (conservative(state.profile, now)) {
      workout = youthFormWorkout(state, request.stepId ?? state.stepId, plan, now)
    } else {
      const test = maxTestWorkout(request.stepId ?? state.stepId)
      const kit = resolveEquipment(test.blocks, state.profile.equipment)
      adjustments.push(...kit.notes)
      workout = { ...test, blocks: kit.blocks, minutes: estimateMinutes(kit.blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach) }
    }
  } else if (request.source === 'template' && request.routine) {
    workout = personalSession(whole, request, plan, now)
  } else if (request.source === 'template') {
    const chosen = TEMPLATE_BY_ID[request.templateId ?? '']
    if (!chosen) {
      workout = coachSession()
    } else {
      const kit = resolveEquipment(chosen.blocks, state.profile.equipment)
      const sized = capacityAdjustBlocks(state, kit.blocks, now, {
        mainStrength: ['push-strength', 'pull-strength', 'core-compression'].includes(chosen.id),
        allowFirstRep: plan.challengeAllowed,
      })
      // Apply readiness to the athlete's actual dose. Reading history after
      // the reduction could restore the full target on a sore or tired day.
      const restricted = restrictTemplate({ ...chosen, blocks: sized.blocks }, plan)
      const blocks = withSides(restricted.blocks)
      adjustments.push(...kit.notes)
      if (restricted.id === chosen.id) adjustments.push(...sized.notes)
      workout = { ...restricted, blocks, minutes: estimateMinutes(blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach) }
    }
  } else if (request.source === 'micro') {
    const blocked = microBlockedReason(original, plan, now, request)
    if (blocked) {
      workout = coachSession()
      adjustments.push(`No minimum dose today because ${blocked} — this is an ordinary session instead.`)
    } else {
      workout = microDoseWorkout(state, plan, now)
    }
  } else {
    workout = coachSession()
  }

  if (request.source === 'auto' && request.focus !== 'ladder' && !request.gymAfter && conservative(state.profile, now)) {
    const progressed = progressYouthWorkingHold(workout, state, plan, now)
    if (progressed.minutes <= Math.max(request.minutes ?? state.settings.sessionMinutes, workout.minutes)) workout = progressed
  }

  if (request.source === 'auto' && request.focus !== 'ladder' && whole.gym?.sessions.length) {
    const support = (b: Block) => {
      if (b.section !== 'strength' || b.light) return undefined
      const pattern = equivalentGymExercise(b.exerciseId)?.pattern
      if (pattern && ['horizontal-press', 'incline-press', 'vertical-press', 'dip'].includes(pattern)) return 'push' as const
      if (pattern && ['horizontal-pull', 'vertical-pull', 'straight-arm-pull'].includes(pattern)) return 'pull' as const
      if (b.role === 'press' || b.role === 'pressing') return (b.skill ?? lead) === 'frontlever' || (b.skill ?? lead) === 'flag' ? 'pull' as const : 'push' as const
    }
    if (workout.blocks.some(support)) {
      const recent = recentGymWork(whole, now)
      const resting = new Set<'push' | 'pull'>()
      const blocks = workout.blocks.filter((b) => {
        const f = support(b)
        if (!f || !recent[f]) return true
        resting.add(f)
        return false
      })
      if (resting.size && blocks.some((b) => b.section === 'main')) {
        const removed = workout.blocks.filter((b) => !blocks.some((kept) => kept.exerciseId === b.exerciseId)).map((b) => EXERCISE_BY_ID[b.exerciseId]?.name)
        const notes = workout.adjustments?.filter((line) => !removed.some((name) => name && line.startsWith(name + ' set to ')))
        const purpose = lineup.length === 1 && !blocks.some((b) => b.role === 'press' || b.role === 'pressing')
          ? `Practise ${EXERCISE_BY_ID[blocks.find((b) => b.role === 'skill')?.exerciseId ?? '']?.name.toLowerCase() ?? 'your current hold'} while the muscles from your last lifting session recover.` : workout.purpose
        workout = { ...workout, blocks, purpose, adjustments: notes, minutes: estimateMinutes(blocks, state.settings.stopLatencySec, state.settings.phoneWithinReach) }
        for (const f of resting) {
          const last = recent[f]!
          const day = new Date(last.at).toLocaleDateString(undefined, { weekday: 'long' })
          const movement = f === 'push' ? 'pressing' : 'pulling'
          adjustments.push(`You logged ${last.sets} ${movement} sets on ${day}. Today keeps the skill practice and leaves out the extra ${movement} work.`)
        }
      }
    }
  }
  const all = [...(workout.adjustments ?? []), ...adjustments]
  // A template is not any one skill's session; everything else is the lead's.
  let recorded = workout.kind === 'template' ? workout : recordFor(workout, lead)
  if (recorded.blocks.some((block) => EXERCISE_BY_ID[block.exerciseId]?.perSide)) {
    const sides = unilateralPractice(whole.sessions, now, surface)
    if (sides.size) recorded = { ...recorded, blocks: recorded.blocks.map((block) => {
      const practice = sides.get(block.exerciseId)
      return practice && !block.firstSide ? { ...block, firstSide: practice.firstSide } : block
    }) }
  }
  // The line-up handed back describes the session handed back. It was once
  // whatever had been planned before the rails ran: Home listed three skills
  // for "today's session" above a Start button that built the pain-safe one.
  const trains: LineupEntry[] =
    isPainSafe(workout) || workout.kind === 'template' ? [] : ((workout.lineup as LineupEntry[] | undefined) ?? lineup.slice(0, 1))
  return { workout: { ...recorded, request, ...(all.length ? { adjustments: all } : {}) }, plan, lineup: trains }
}

/**
 * Whether a request is the plain recommended session: nothing chosen, no time
 * budget. Only then may a screen show the session it already built for
 * "today" instead of building the request. Train's preview once did that for
 * every `auto` request without `minutes`, so "Choose today's skills" previewed
 * the recommended session and Start then ran a different one.
 */
export function isRecommendedRequest(request: WorkoutRequest): boolean {
  return request.source === 'auto' && !request.minutes && !request.skills?.length
}

/** The no-load session a pain day gets, whatever was asked for. */
export function isPainSafe(workout: Pick<Workout, 'id'>): boolean {
  return workout.id.startsWith('pain-safe-recovery')
}

/**
 * The request a workout came from. Drafts saved before requests existed carry
 * none, so it is reconstructed from the workout — never a time budget, which
 * an old fitted estimate cannot honestly supply.
 */
export function requestFor(workout: Workout): WorkoutRequest {
  if (workout.request) return workout.request
  if (workout.kind === 'test') {
    const stepId = workout.id.replace(/^test-/, '') as StepId
    return { source: 'test', ...(STEP_BY_ID[stepId] ? { stepId } : {}) }
  }
  if (workout.kind === 'micro') return { source: 'micro' }
  if (workout.kind === 'template') {
    const id = workout.id.replace(/-readiness-adjusted$/, '')
    return TEMPLATE_BY_ID[id] ? { source: 'template', templateId: id } : { source: 'auto' }
  }
  return { source: 'auto' }
}

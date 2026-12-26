import { type Joint, type Muscle, type Pattern } from '../../data/gym/catalog'
import { addDays, dayKey, weekStart } from '../time'
import { setsPerMuscle } from '../plan/load'
import { athleticDomain, GYM_EXERCISE_BY_ID, jointsToRest, volumeShare, type AthleticDomain, type GymExercise, type IntensityTier } from '../../data/gym/exercises'
import { availableAt, canDoHere, preferenceRank, RATING_ORDER } from './availability'
import { rotateSlot } from './rotation'
import { gymWarmUpMinutes } from './warmUp'
import { performedAt } from './performedVisits'
import { catchUpLine, catchUpMuscles, type CatchUpContext, type OverdueMuscle } from './catchUp'
import { hasBodyweightGate, readyForBodyweight, strictPracticeDose, type BodyweightCapacity } from './bodyweight'
import { legPracticeAt, LEG_VARIATIONS, preparesFor, unassistedDose, UNASSISTED_LIFTS } from './bodyweightSteps'
import { canPairExercises, savedPairSeconds } from './pairedSets'
import { gateTier, isHardBodyweight, liftTrend, outgrownReplacement, plyoGate, repPlanFor, STALL_SESSIONS, suggestLoad, TIER_RANK, useStallVariation, type LoadSuggestion, type RepPlan } from './progression'
import type { GoalWeights, GymLocation, GymRoutine, GymSession, Rating } from './types'
import { maxKgFor } from './units'
import { curlWorkDue, directArmRested, fitsGymFocus, FOCUS_LABEL, isLongHeadExtension, longHeadWorkDue, lowerBodyMovement, muscleFitsGymFocus, splitCoverage, type GymFocus } from './focus'
export { FOCUS_LABEL, type GymFocus } from './focus'

/**
 * The movements a gym day is named for: a push day presses, a pull day pulls,
 * a lower day squats, lunges or hinges. Steering a day off a muscle the week
 * already has plenty of (`spare`) may change which of them go in and how many
 * sets, never take them all out.
 */
export const NAMED_PATTERNS: Record<GymFocus, Pattern[][]> = {
  push: [['horizontal-press', 'incline-press']],
  pull: [['horizontal-pull'], ['vertical-pull']],
  lower: [['squat', 'lunge', 'hinge']],
  upper: [
    ['horizontal-press', 'incline-press'],
    ['vertical-pull', 'horizontal-pull'],
  ],
  full: [
    ['squat', 'lunge', 'hinge'],
    ['horizontal-press', 'incline-press', 'dip'],
    ['vertical-pull', 'horizontal-pull'],
  ],
  athletic: [],
}

/** The movement groups a day keeps whatever the steer says (`NAMED_PATTERNS`): a Push day's overhead press too, except beside a push skill (`lightPress`). */
export function namedGroups(focus: GymFocus, lightPress = false): Pattern[][] {
  return focus === 'push' && !lightPress ? [...NAMED_PATTERNS.push, ['vertical-press']] : NAMED_PATTERNS[focus]
}

/** A named group in the athlete's words. */
export function namedGroupLabel(group: readonly Pattern[]): string {
  if (group.some((p) => p === 'squat' || p === 'lunge' || p === 'hinge')) return 'squat, lunge or hinge'
  if (group.includes('vertical-pull')) return group.includes('horizontal-pull') ? 'pull' : 'pull-up or pulldown'
  if (group.includes('horizontal-pull')) return 'row'
  return group.includes('vertical-press') ? 'overhead press' : 'press'
}

function withBothPulls(groups: Pattern[][]): Pattern[][] {
  return [...groups.filter((group) => !group.includes('vertical-pull')), ['vertical-pull'], ['horizontal-pull']]
}

/** A constrained mixed day keeps lower/push/pull first. Once there is room, train both pulling directions. */
function mainGroups(focus: GymFocus, minutes: number, lightPress: boolean): Pattern[][] {
  const groups = namedGroups(focus, lightPress)
  if (minutes >= 30 && (focus === 'upper' || focus === 'full')) return withBothPulls(groups)
  if (minutes >= 30 && focus === 'lower') return [['squat', 'lunge'], ['hinge']]
  return groups
}

const listed = (words: string[]) => words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`

/** Movements that press (a push skill's family): the light-pressing rail keeps them out. */
const PRESSING_PATTERNS: ReadonlySet<Pattern> = new Set<Pattern>(['horizontal-press', 'incline-press', 'vertical-press', 'dip'])

/** Movements that pull (a pull skill's family). */
const PULLING_PATTERNS: ReadonlySet<Pattern> = new Set<Pattern>(['vertical-pull', 'horizontal-pull', 'straight-arm-pull'])
const UPPER_ISOLATION = new Set<Pattern>(['lateral-raise', 'front-raise', 'rear-delt', 'biceps', 'wrist', 'triceps', 'chest-fly', 'shrug'])

/**
 * Working sets each main compound of a Push or Pull day (the rows and pull-ups, the presses) reaches before an
 * isolation movement is given any time (the athlete's rule; "about four" is a coaching convention, CONSENSUS).
 */
export const MAIN_COMPOUND_SETS = 4
/**
 * Lifting is fitted to at most this many minutes, whatever time is free (the athlete's rule; a coaching convention,
 * not a measured limit): past it the accessories and finishers go first, never a main compound.
 */
export const MAX_LIFTING_MIN = 60
/** An easier version of a movement follows it as a finisher of at most this many sets. */
export const FINISHER_SETS = 2
/** A harder version of a movement already in the session goes in with at most this many sets. */
export const HARDER_VARIANT_SETS = 2
/** About two isolation exercises for one muscle in a session: a third angle adds little (the athlete's rule). */
export const ISOLATION_PER_MUSCLE = 2
/**
 * At most two separate exercises of one movement pattern in a session, compound or not: a third hinge beside two
 * Romanian deadlifts is the same movement again (the athlete's duplicate rule, applied to every pattern; a coaching
 * convention, not a measured limit). A finisher is part of the movement it finishes.
 */
export const PATTERN_LIMIT = 2
/** The chin-up is the pull-up's occasional variation: at most one vertical-pull day in this many uses it. */
export const CHIN_UP_EVERY = 3
/** How far the pull-up leads the other vertical pulls when nothing else separates them (one notch and a half of rating). */
const PULL_UP_DEFAULT = 1.5
/** How far the chin-up trails while the pull-up itself can be done: never the default, only a variation. */
const CHIN_UP_VARIATION = 3

const workingSet = (set: { warmup?: boolean; reps: number }) => !set.warmup && set.reps > 0

/**
 * Whether the chin-up may be picked today: none of the athlete's last `CHIN_UP_EVERY - 1` days with a vertical pull
 * (any session, any place) included one. Days are calendar days, so an opener and its lifts are one day.
 */
export function chinUpAllowed(sessions: readonly GymSession[], now: number): boolean {
  const days = new Map<string, { at: number; chin: boolean }>()
  for (const s of sessions) {
    if (s.startedAt >= now) continue
    const pulls = s.exercises.filter((row) => GYM_EXERCISE_BY_ID[row.exerciseId]?.pattern === 'vertical-pull' && row.sets.some(workingSet))
    if (!pulls.length) continue
    const key = dayKey(s.startedAt)
    const day = days.get(key) ?? { at: s.startedAt, chin: false }
    day.chin ||= pulls.some((row) => row.exerciseId === 'chin-up')
    day.at = Math.max(day.at, s.startedAt)
    days.set(key, day)
  }
  return ![...days.values()].sort((a, b) => b.at - a.at).slice(0, CHIN_UP_EVERY - 1).some((d) => d.chin)
}

/** Every curl: the elbow-flexion pattern (a reverse curl too). Wrist curls are their own pattern, forearm work. */
const isBicepsIsolation = (ex: GymExercise) => ex.pattern === 'biceps'
const isBackCompound = (ex: GymExercise) => ex.compound && (ex.pattern === 'vertical-pull' || ex.pattern === 'horizontal-pull')

/**
 * Pull days: curls and hammer curls together never get more working sets than the rows and pull-ups (the
 * athlete's rule). The last curl gives up sets first; one left with none is removed (and named in `dropped`, if given).
 */
export function capBicepsIsolation<T extends { exerciseId: string; sets: number }>(items: T[], dropped: string[] = []): T[] {
  const back = items.reduce((n, it) => n + (isBackCompound(GYM_EXERCISE_BY_ID[it.exerciseId]) ? it.sets : 0), 0)
  let curls = items.reduce((n, it) => n + (isBicepsIsolation(GYM_EXERCISE_BY_ID[it.exerciseId]) ? it.sets : 0), 0)
  for (let i = items.length - 1; i >= 0 && curls > back; i--) {
    const ex = GYM_EXERCISE_BY_ID[items[i].exerciseId]
    if (!isBicepsIsolation(ex)) continue
    const cut = Math.min(items[i].sets, curls - back)
    items[i].sets -= cut
    curls -= cut
    if (items[i].sets <= 0) {
      items.splice(i, 1)
      dropped.push(ex.name)
    }
  }
  return items
}

/** Trunk work: every lift braces on it, so it is never tired first (all of it is isolation work in the catalogue). */
const isCoreWork = (ex: GymExercise) => ex.pattern === 'core-flexion' || ex.pattern === 'core-anti-rotation'

/**
 * Order matters: the first movements get the freshest effort, and an isolation exercise done before a compound that
 * leans on the same muscle tires it for the compound — curls before pull-ups shortchange the pull-ups. Each
 * isolation movement goes after the last compound that works one of its main muscles, and trunk work after the last
 * compound of all, since every lift braces on it (a priority dead bug once came second, between two squats);
 * nothing else moves. Speed and power work is never moved: it stays first while fresh.
 */
export function fatigueOrder<T extends { exerciseId: string }>(items: T[]): T[] {
  for (let i = 0; i < items.length; i++) {
    const ex = GYM_EXERCISE_BY_ID[items[i].exerciseId]
    if (!ex || ex.compound || ex.explosive) continue
    let last = -1
    for (let j = i + 1; j < items.length; j++) {
      const other = GYM_EXERCISE_BY_ID[items[j].exerciseId]
      if (other?.compound && !other.explosive && (isCoreWork(ex) || ex.primary.some((m) => volumeShare(other, m) > 0))) last = j
    }
    if (last > i) {
      const [moved] = items.splice(i, 1)
      items.splice(last, 0, moved)
      i--
    }
  }
  return items
}

function recentMovementWork(sessions: GymSession[], now: number) {
  const trained = { quads: 0, hamstrings: 0, chest: 0, lats: 0, rows: 0, verticalPulls: 0, knee: 0, hip: 0 }
  const from = addDays(now, -7)
  for (const session of sessions) {
    if (session.startedAt >= now || session.endedAt < from) continue
    for (const row of session.exercises) {
      const ex = GYM_EXERCISE_BY_ID[row.exerciseId]
      if (!ex) continue
      const sets = row.sets.filter((s) => workingSet(s) && (s.at ?? session.startedAt) >= from && (s.at ?? session.startedAt) <= now).length
      if (ex.compound && ex.pattern === 'vertical-pull') trained.verticalPulls += sets
      if (ex.compound && ex.pattern === 'horizontal-pull') trained.rows += sets
      if (ex.pattern === 'squat' || ex.pattern === 'lunge') trained.knee += sets
      if (ex.pattern === 'hinge') trained.hip += sets
      for (const muscle of ['quads', 'hamstrings', 'chest', 'lats'] as const) {
        trained[muscle] += sets * (ex.primary.includes(muscle) ? 1 : ex.secondary.includes(muscle) ? 0.5 : 0)
      }
    }
  }
  return trained
}

/** A two-lift visit starts with the movements that received less work across recent visits. */
function briefSlots(focus: 'full' | 'lower' | 'upper', trained: ReturnType<typeof recentMovementWork>, pull: Pattern[]): Pattern[][] {
  const knee: Pattern[] = ['squat', 'lunge', 'knee-extension']
  const hip: Pattern[] = ['hinge', 'knee-flexion']
  const press: Pattern[] = ['horizontal-press', 'incline-press', 'dip']
  const lower = trained.quads <= trained.hamstrings ? [knee, hip] : [hip, knee]
  const upper = trained.chest <= trained.lats ? [press, pull] : [pull, press]
  if (focus === 'lower') return [...lower, ['calf'], ['core-flexion', 'core-anti-rotation']]
  if (focus === 'upper') return [...upper, ['vertical-press'], ['rear-delt', 'lateral-raise'], ['biceps', 'triceps']]
  return [lower[0], ...upper, lower[1], ['core-flexion', 'core-anti-rotation']]
}

/**
 * What a day adds with spare time. The planner counts a session's pressing or pulling sets as a hard session of
 * that family (the straight-arm rest rule), so time does not buy more of either family than the day is named for:
 * a push day adds pressing, a pull day pulling, an upper day both, and no other day either.
 */
const FILL_FAMILIES: Record<GymFocus, ReadonlySet<Pattern>[]> = {
  push: [PRESSING_PATTERNS],
  pull: [PULLING_PATTERNS],
  upper: [PRESSING_PATTERNS, PULLING_PATTERNS],
  full: [],
  lower: [],
  athletic: [],
}

export interface PlannedExercise {
  exerciseId: string
  catchUp?: OverdueMuscle
  pairedWith?: string
  sets: number
  plan: RepPlan
  suggestion: LoadSuggestion
  restSec: number
  /** This movement is being built up from a small number of unassisted reps. */
  practice?: { easierId?: string }
  /**
   * A drop-set finisher: an easier version of the movement directly before it (`of`), one or two sets to finish that
   * movement off. An easier version of a movement in the session is never a separate exercise.
   */
  finisher?: { of: string }
  /**
   * Planned in place of this lift because it reached the heaviest weight here with every set at the top of its range
   * (`LoadSuggestion.alternative`): the draft links the two (`swappedFrom`, `swapReason: 'outgrown'`).
   */
  inPlaceOf?: string
}

export interface GymPlan {
  name: string
  focus: GymFocus
  items: PlannedExercise[]
  /** Exercises left out of the final workout, by name. */
  dropped: string[]
  estimatedMin: number
  /** Maximum working sets for someone starting or building back up. */
  setLimit?: number
  /** The lifting minutes the plan was fitted to, when the time asked for was over the cap (`MAX_LIFTING_MIN`). */
  cappedAt?: number
  /**
   * False when the time asked for cannot hold even one block (warm-up
   * included): nothing is built then, rather than inventing minutes.
   */
  fits: boolean
  /** Why a pick is not the usual one (a stalled lift's variation), in the athlete's words. */
  notes: string[]
}

/**
 * The muscles each focus is for. A focus is worth a session only while more
 * than half of them are switched on: with the quads, glutes and hamstrings off
 * a "Lower" day once came out as a single set of cable crunches.
 */
const FOCUS_MAIN: Record<GymFocus, Muscle[]> = {
  full: [],
  upper: ['chest', 'lats', 'upper-back', 'front-delts', 'triceps', 'biceps'],
  lower: ['quads', 'glutes', 'hamstrings'],
  push: ['chest', 'front-delts', 'triceps'],
  pull: ['lats', 'upper-back', 'biceps'],
  athletic: ['quads', 'glutes', 'hamstrings'],
}

/** The muscles a focus is for (a full-body day is for none in particular). */
export function focusMain(focus: GymFocus): readonly Muscle[] {
  return FOCUS_MAIN[focus]
}

export function focusOpen(focus: GymFocus, musclesOff: readonly Muscle[] = []): boolean {
  const main = FOCUS_MAIN[focus]
  if (!main.length) return true
  return main.filter((m) => !musclesOff.includes(m)).length * 2 > main.length
}

/** What a closed focus falls back to, nearest first. Full body is always open. */
const FOCUS_FALLBACK: Record<GymFocus, GymFocus[]> = {
  full: [],
  upper: ['push', 'pull', 'lower'],
  lower: ['upper', 'push', 'pull'],
  push: ['pull', 'upper', 'lower'],
  pull: ['push', 'upper', 'lower'],
  athletic: ['lower', 'upper'],
}

/** Rest between sets (CONSENSUS ranges): longer for heavy compound work. */
export function restFor(ex: GymExercise, plan: RepPlan): number {
  if (ex.dose) return ex.dose.restSec
  if (ex.explosive) return 120
  if (!ex.compound) return 75
  return plan.range[1] <= 6 ? 180 : 120
}

/** Minutes a block takes: each set's work plus the rest after it. */
function blockMinutes(sets: number, restSec: number, workSec = 40): number {
  return (sets * (workSec + restSec)) / 60
}

/** What liking a movement at this place is worth in its slot: one rating notch, so a loved movement elsewhere still wins. */
const FAVOURITE_HERE_BONUS = 1

/** Minutes the added movements leave unspent: changing plates and finding a machine run over the estimate, and a harder day needs room for its extra sets. */
const FILL_HEADROOM_MIN = 4
/** The most sets of credit one muscle gets in a session through the added movements (the app's own ceiling). */
const FILL_MUSCLE_SETS = 10
/** ...and the most working sets a whole session reaches this way: a long day is not a reason for an endless one. */
const FILL_SESSION_SETS = 30

export type Emphasis = 'strength' | 'muscle' | 'endurance' | 'power'

/**
 * The rep-range kind goals ask of a movement: compounds follow strength or
 * endurance when those lead, isolation work follows endurance or physique.
 * Shared with the player so a movement added mid-session reads the same goals.
 */
export function goalEmphasisFor(goals: GoalWeights | undefined, ex: GymExercise): 'strength' | 'muscle' | 'endurance' {
  if (!goals) return 'muscle'
  if (ex.compound) return goals.endurance > Math.max(goals.strength, goals.physique) ? 'endurance' : goals.strength > goals.physique ? 'strength' : 'muscle'
  return goals.endurance > goals.physique ? 'endurance' : 'muscle'
}

/** Sets a movement is given on a day at this volume factor: the usual three, scaled, never under two. */
export function setsForFactor(factor: number, priority = false, prescribed?: number): number {
  return Math.max(2, Math.round((prescribed ?? (priority ? 4 : 3)) * factor))
}

/** Which focus comes next: the part of the body trained longest ago at the gym, among the ones still switched on. */
export function nextFocus(sessions: GymSession[], now = Date.now(), musclesOff: readonly Muscle[] = []): GymFocus {
  const recent = sessions.filter((s) => s.startedAt < now).slice(-6)
  const last = recent[recent.length - 1]
  const name = last?.routine?.focus ?? last?.name.toLowerCase() ?? ''
  const wanted: GymFocus = name.startsWith('upper')
    ? 'lower'
    : name.startsWith('lower')
      ? 'upper'
      : name.startsWith('push')
        ? 'pull'
        : name.startsWith('pull')
          ? 'lower'
          : 'full'
  return [wanted, ...FOCUS_FALLBACK[wanted]].find((f) => focusOpen(f, musclesOff)) ?? 'full'
}

/**
 * Today's gym session for a location and a time budget. Every pick can be
 * done here; avoided movements are never chosen while another fills the slot;
 * loved ones win ties; anything marked hard to do here comes last. Under 18,
 * a movement that needs coaching is only picked when nothing else fills the
 * slot or the athlete loves it.
 */
interface GymSessionInput {
  routine?: GymRoutine
  location: GymLocation | undefined
  catchUp?: CatchUpContext
  capacity?: BodyweightCapacity
  minutes: number
  focus?: GymFocus
  sessions: GymSession[]
  ratings?: Record<string, Rating>
  youth?: boolean
  emphasis?: 'strength' | 'muscle' | 'endurance' | 'power'
  /** Goal weights: set the compound and isolation rep ranges, and put explosive work first when power matters. */
  goals?: GoalWeights
  /** All muscles excluded today, including any protected around sport. */
  musclesOff?: Muscle[]
  /** Which exclusions came from the athlete's own settings. Earlier callers supply just those in musclesOff. */
  athleteMusclesOff?: readonly Muscle[]
  /** Lagging muscles: movements that train them win their slot and get an extra set. */
  priority?: Muscle[]
  /** The athlete's own selections, ahead of the week's automatic suggestions when time is short. */
  athletePriority?: readonly Muscle[]
  /** Muscles still below their weekly targets after the planner priced each visit. */
  weeklyPriority?: readonly Muscle[]
  /**
   * Muscles the week already has far past target (the planner's steer). A movement built on one gives its slot to
   * one that is not, and a slot only such movements fill is left out — except the movements the day is named for
   * (`NAMED_PATTERNS`), which keep one movement at two sets: a push day still presses. Unlike `musclesOff`, which is
   * the athlete's own switch and always keeps a movement out.
   */
  spare?: Muscle[]
  /** Joints to keep load off today (a pain report or a niggle). */
  avoidJoints?: Joint[]
  /** Below 1 on a lighter day: fewer sets, stopping a rep further from failure. */
  volumeFactor?: number
  /** Minutes of warm-up in the budget; the default is the usual one (the lifts after a skill opener need only a couple). */
  warmUpMin?: number
  /** Where each movement is liked best (`gym.favoriteAt`): it wins its slot at that place. */
  favoriteAt?: Record<string, string>
  now?: number
}

/** Said when a slot gives a movement the athlete has never done its turn (`rotateSlot`). */
export function exploringNote(e: Pick<GymExercise, 'name'>): string {
  return `${e.name} is new to you: now and then the plan tries an exercise you have not done yet. Rate it afterwards to set how often it comes back.`
}

/** Fit and sequence the movements. A week compares many candidate sessions before anyone needs load suggestions. */
export function planGymExercises(input: GymSessionInput) {
  const { location, sessions, ratings = {}, youth = false, now = Date.now() } = input
  const focus = input.focus ?? input.routine?.focus ?? nextFocus(sessions, now, input.musclesOff)
  const routine = input.routine?.focus === focus ? input.routine : undefined
  const fixed = new Map((routine?.anchors ?? []).map((id, index) => [id, index]))
  // Lifting is fitted to about an hour at most (`MAX_LIFTING_MIN`); a speed and power session keeps its own dose.
  const minutes = focus === 'athletic' ? input.minutes : Math.min(input.minutes, MAX_LIFTING_MIN)
  const cappedAt = minutes < input.minutes ? minutes : undefined
  const split = focus === 'pull' || focus === 'push'
  const musclesOff = new Set(input.musclesOff ?? [])
  const ownOff = new Set(input.athleteMusclesOff ?? musclesOff)
  const priority = new Set(input.priority?.filter((m) => muscleFitsGymFocus(focus, m)))
  const requested = new Set(input.athletePriority?.filter((m) => muscleFitsGymFocus(focus, m)))
  const combinedGoals = (input.goals?.skills ?? 0) > 0 && (input.goals?.physique ?? 0) >= 3
  const weeklyAccessories = minutes >= 35 || combinedGoals
    ? [...priority].filter((m) => !requested.has(m) && (m === 'chest' || m === 'lats' || m === 'side-delts' || (combinedGoals && (m === 'hamstrings' || m === 'quads')))) : []
  const priorityExercises = new Set([...requested, ...weeklyAccessories])
  // A muscle the athlete asked for is not spared: a movement built on a priority muscle keeps its slot whatever
  // the week's steer says about the other muscles it leans on, and a muscle on both lists counts as priority.
  // One exception is a recovery rail, not a steer: with the pressing pair spared (the planner's light pressing
  // beside a push skill, `LIGHT_PRESS_SPARE`) nothing built on either of them comes back for a priority — the
  // week is lighter on them because the skill days carry them.
  const spare = new Set(input.spare ?? [])
  const lightPress = spare.has('front-delts') && spare.has('triceps')
  // Every vertical pull works the upper back. The catalogue lists it among the pull-up's main muscles and the
  // chin-up's assisting ones, and a steer off the upper back must not turn that listing into a change of grip.
  const overlap = (e: GymExercise) => e.primary.filter((m) => spare.has(m) && !(e.pattern === 'vertical-pull' && m === 'upper-back')).length +
    (PRESSING_PATTERNS.has(e.pattern) || (e.compound && e.pattern === 'triceps') ? 0.5 * e.secondary.filter((m) => spare.has(m)).length : 0)
  const spareIn = (e: GymExercise) => {
    const held = lightPress && e.primary.some((m) => m === 'front-delts' || m === 'triceps')
    if (!held && e.primary.some((m) => requested.has(m) ? !cleanCoverage.has(m) : !input.athletePriority && priority.has(m))) return 0
    return overlap(e)
  }
  const avoid = new Set(input.avoidJoints ?? [])
  const factor = input.volumeFactor ?? 1
  const goalEmphasis = input.goals ? { power: input.goals.power >= 3 } : null
  const emphasisOf = (e: GymExercise) => input.emphasis ?? goalEmphasisFor(input.goals, e)
  const chinUps = chinUpAllowed(sessions, now)
  const usable = (e: GymExercise) =>
    (e.id !== 'chin-up' || chinUps) &&
    readyForBodyweight(e.id, input.capacity) &&
    !(e.technical && !e.tier && ratings[e.id] !== 'love' && (youth || (input.capacity && isHardBodyweight(e) && !input.capacity.practiced.has(e.id)))) &&
    !e.primary.some((m) => musclesOff.has(m)) &&
    (!avoid.size || !jointsToRest(e.id).some((j) => avoid.has(j))) &&
    ratings[e.id] !== 'avoid' &&
    // Speed and power work is built up to, never started at the top (see plyoGate).
    plyoGate(e, sessions, youth, now).allowed
  const legPractice = legPracticeAt(sessions, location?.id, now)
  const introductory = Boolean(input.capacity?.introductory && focus !== 'athletic')
  const armPriority = requested.has('triceps') || requested.has('triceps-long')
  // Full body shares one optional arm slot with curls. Give the athlete's own priorities first claim there.
  const dueExtension = !lightPress && !spare.has('triceps') && !spare.has('triceps-long') && factor >= 1 &&
    (focus === 'push' || focus === 'upper' || (focus === 'full' && (armPriority || !requested.size))) &&
    (armPriority || (input.goals?.physique ?? 3) > 0) &&
    longHeadWorkDue(sessions, now)
  // The first four movements on a mixed day establish the main patterns. Once that fits, an extension
  // which has had no direct work this week competes ahead of optional second presses and shoulder raises.
  const reserveExtension = dueExtension && (focus === 'push' || (!introductory && minutes >= 30 &&
    (armPriority || !combinedGoals || !requested.size)))
  const reserveCurl = focus === 'pull' && factor >= 1 && !spare.has('biceps') &&
    (requested.has('biceps') || (input.goals?.physique ?? 3) > 0) && curlWorkDue(sessions, now)
  const dueArm = (e: GymExercise) => (reserveExtension && isLongHeadExtension(e)) || (reserveCurl && isBicepsIsolation(e))
  const fullPriorityDose = !introductory && factor >= 1 && (input.goals?.physique ?? 0) >= 3 &&
    (input.goals?.skills ?? 0) > 0 && requested.size > 0
  const here = availableAt(location).filter((e) => fitsGymFocus(focus, e))
  const cleanCoverage = new Set<Muscle>()
  if (spare.size && requested.size) {
    for (const e of here) {
      if (e.explosive || !e.primary.some((m) => requested.has(m)) || overlap(e) || !usable(e)) continue
      for (const m of e.primary) cleanCoverage.add(m)
    }
  }
  const used = new Set<string>()
  const movement = (e: GymExercise) => e.variantOf ?? e.id
  const items: Omit<PlannedExercise, 'suggestion'>[] = []
  const warm = gymWarmUpMinutes(focus, input.warmUpMin)
  let pair: [string, string] | undefined
  /** Movements whose dose is capped to keep the rest of the week's workouts available. */
  const steered = new Set<string>()
  const protectSets = new Set<string>()
  const firstForPriority = new Set<string>()
  const anchors = new Set<string>()
  const notes: string[] = []
  /**
   * Notes about one pick (a stalled lift's stand-in, a movement tried for the first time) say what the plan holds only
   * while that movement is in it: the time fit, a lighter day or a practice dose can still take it out, and a note
   * naming a movement the session does not have once survived all three.
   */
  const pickNotes: { about: string; text: string }[] = []
  /** Lifts a stall set aside for a variation this session: they do not come back as another lift's back-off either. */
  const setAside = new Set<string>()
  // One read of the history for the outgrown switch below: lifts a switch has replaced somewhere, and lifts logged here
  // at the heaviest weight this place lists for them. Most histories have neither, and then nothing more is read.
  const outgrownFrom = new Set<string>()
  const atTopHere = new Set<string>()
  for (const visit of sessions) for (const log of visit.exercises) {
    if (log.swapReason === 'outgrown' && log.swappedFrom) outgrownFrom.add(log.swappedFrom)
    if (!location || visit.locationId !== location.id || atTopHere.has(log.exerciseId)) continue
    const known = GYM_EXERCISE_BY_ID[log.exerciseId]
    const topKg = known ? maxKgFor(known, location) : undefined
    if (topKg !== undefined && log.sets.some((set) => !set.warmup && (set.kg ?? 0) >= topKg - 0.01)) atTopHere.add(log.exerciseId)
  }
  // The day each movement was last logged, so rotation prefers what was done longest ago.
  const lastLogged = new Map<string, number>()
  for (const s of sessions) {
    if (s.startedAt >= now) continue
    for (const log of s.exercises) if (log.sets.length) lastLogged.set(log.exerciseId, Math.max(lastLogged.get(log.exerciseId) ?? 0, s.startedAt))
  }
  const staleness = (e: GymExercise) => ((lastLogged.get(e.id) ?? 0) === 0 ? -0.2 : -Math.min(0.2, (now - (lastLogged.get(e.id) ?? now)) / (60 * 86_400_000)))
  const isPriority = (e: GymExercise) => e.primary.some((m) => priority.has(m))
  const makeItem = (pick: GymExercise, wantsExplosive: boolean, sets?: number) => {
    const base = repPlanFor(pick, wantsExplosive ? 'power' : emphasisOf(pick), youth)
    const plan = introductory || input.capacity?.introductoryEffort ? { ...base, targetRpe: Math.min(7, base.targetRpe) }
      : factor < 1 ? { ...base, targetRpe: Math.max(6, base.targetRpe - 1) } : base
    return {
      exerciseId: pick.id,
      // The usual dose: a light or hard day is made from the fitted session below, so it cannot lose to the time fit.
      sets: introductory ? 2 : sets ?? 3 + (isPriority(pick) ? 1 : 0),
      plan,
      restSec: restFor(pick, plan),
    }
  }
  // A movement the athlete likes best at this very place wins its slot there.
  const favouriteHere = (e: GymExercise) => (location !== undefined && input.favoriteAt?.[e.id] === location.id ? FAVOURITE_HERE_BONUS : 0)
  // A movement that needs coaching is never a first pick: last for under-18s, and for anyone who has
  // not logged it yet, unless they rated it love.
  const technicalPenalty = (e: GymExercise) =>
    e.technical && ratings[e.id] !== 'love' && (youth || !lastLogged.has(e.id)) ? 5 : 0
  const earnedTrial = (e: GymExercise) => {
    if (e.id === 'pull-up' && (input.capacity?.tryPullup || input.capacity?.reportedPullups)) return 1.5
    const practice = legPractice.get(e.id)
    return practice?.baseReps || practice?.working ? 1 : 0
  }
  const scoreOf = (e: GymExercise, extra = 0) =>
    preferenceRank(e.id, ratings, location) +
    technicalPenalty(e) +
    (e.compound ? 0 : 0.25) -
    (isPriority(e) ? 1 : 0) -
    favouriteHere(e) - earnedTrial(e) +
    extra
  // The ladder is climbed from the bottom: the lowest rung never logged comes
  // first; once every rung has been done, the one done longest ago.
  const climb = (a: GymExercise, b: GymExercise) => {
    const aNew = !lastLogged.has(a.id)
    const bNew = !lastLogged.has(b.id)
    if (aNew !== bNew) return aNew ? -1 : 1
    if (aNew && bNew) return (a.rung ?? 0) - (b.rung ?? 0) || scoreOf(a) - scoreOf(b)
    return scoreOf(a, staleness(a)) - scoreOf(b, staleness(b)) || (a.rung ?? 0) - (b.rung ?? 0)
  }
  const hardHere = (e: GymExercise) => (location?.hardHere?.includes(e.id) ? 1 : 0)
  const routinePick = (options: readonly GymExercise[]) => {
    for (const id of fixed.keys()) {
      const ex = options.find((e) => e.id === id && !hardHere(e) && !spareIn(e))
      if (ex) return ex
    }
  }
  const ladder = (a: GymExercise, b: GymExercise) => hardHere(a) - hardHere(b) || climb(a, b)

  const exOf = (it: { exerciseId: string }) => GYM_EXERCISE_BY_ID[it.exerciseId]
  /** Harder versions of a movement already in the session: in small volume only (`HARDER_VARIANT_SETS`). */
  const smallDose = new Set<string>()
  /**
   * How a movement may join the session beside what is already in it (`LADDERS`): as a separate exercise; as a
   * harder version of one, in small volume; as an easier version of one, only as that movement's finisher; or not
   * at all, when the same rung is already there (a hanging knee raise beside a hanging leg raise adds nothing).
   */
  const rungRole = (e: GymExercise): { role: 'standalone' | 'harder' | 'finisher' | 'blocked'; of?: string } => {
    if (e.ladder) {
      for (const it of items) {
        const x = exOf(it)
        if (it.finisher || !x.ladder || x.ladder.id !== e.ladder.id) continue
        if (e.ladder.level === x.ladder.level) return { role: 'blocked' }
        return e.ladder.level < x.ladder.level ? { role: 'finisher', of: x.id } : { role: 'harder', of: x.id }
      }
    }
    return { role: 'standalone' }
  }
  /** A harder version only when the athlete has shown it: logged it before, or passed its starting gate on their own evidence. */
  const shownHarder = (e: GymExercise) =>
    lastLogged.has(e.id) || (input.capacity !== undefined && hasBodyweightGate(e.id) && readyForBodyweight(e.id, input.capacity))
  /** Isolation exercises already aimed at a muscle (each exercise's first main muscle), finishers aside. */
  const isolationFor = (m: Muscle) => items.filter((it) => !it.finisher && !exOf(it).compound && exOf(it).primary[0] === m).length
  /** Whether a movement can go in as a separate exercise: never a rung already there or below it, about two isolation exercises a muscle. */
  const joinable = (e: GymExercise) => {
    const { role } = rungRole(e)
    if (role === 'blocked' || role === 'finisher' || (role === 'harder' && !shownHarder(e))) return false
    if (items.filter((it) => !it.finisher && exOf(it).pattern === e.pattern).length >= PATTERN_LIMIT) return false
    return e.compound || isolationFor(e.primary[0]) < ISOLATION_PER_MUSCLE
  }
  /** The most sets of credit one muscle gets in a session (the app's own ceiling; more for the athlete's priorities). */
  const ceilingOf = (m: Muscle) => requested.has(m) || (!input.athletePriority && priority.has(m)) ||
    (focus === 'pull' && m === 'upper-back') ? FILL_MUSCLE_SETS + 2 : FILL_MUSCLE_SETS
  /**
   * The sets that aim at a muscle so far: the movements it is a main muscle of, at their share (`volumeShare`). A
   * muscle that only assists — the lats in a hanging leg raise — is not what the ceiling guards.
   */
  const creditOf = (m: Muscle) => items.reduce((n, it) => n + (exOf(it).primary.includes(m) ? it.sets * volumeShare(exOf(it), m) : 0), 0)
  /** The sets a movement can add before one of its main muscles passes its ceiling. */
  const roomFor = (e: GymExercise) => Math.min(...e.primary.map((m) => Math.floor((ceilingOf(m) - creditOf(m)) / volumeShare(e, m) + 1e-9)))
  /** Pull days: the sets the curls can still take before they outnumber the rows and pull-ups. */
  const curlRoom = () => focus !== 'pull' ? Infinity : items.reduce((n, it) => n + (isBackCompound(exOf(it)) ? it.sets : 0), 0) -
    items.reduce((n, it) => n + (isBicepsIsolation(exOf(it)) ? it.sets : 0), 0)
  /**
   * A short visit that rotates its main movements across visits (`briefSlots`): two lifts this time, the others next
   * time. Every other day keeps one set of each movement it is named for before any of them is left out.
   */
  let rotating = false
  /**
   * No muscle past its ceiling for the session (`ceilingOf`; a harder day raises it by its own factor, `scale`): the
   * sets aimed at it come off the movements the day is not named for first — the athlete's priorities last among
   * them, the latest first, speed and power work and set doses included — a set at a time down to two, then their
   * place, and only then off the named movements, the largest first, down to one set. A rule, not the clock: nothing
   * it removes is listed as left out for time. The ceiling once held only where spare time added work, so a
   * priority's extra set on every movement that trains it put twelve glute sets on a full-body day, and a chest
   * priority sixteen chest sets on an upper day.
   */
  const holdCeilings = (scale = 1) => {
    for (;;) {
      const over = [...new Set(items.flatMap((it) => exOf(it).primary))].find((m) => creditOf(m) > Math.round(ceilingOf(m) * scale) + 1e-9)
      if (!over) return
      const givers = items.filter((it) => volumeShare(exOf(it), over) > 0 && exOf(it).primary.includes(over)).reverse()
      const optional = [...givers.filter((it) => !anchors.has(it.exerciseId) && !protectSets.has(it.exerciseId)),
        ...givers.filter((it) => !anchors.has(it.exerciseId) && protectSets.has(it.exerciseId))]
      const trim = optional.find((it) => it.sets > 2)
      if (trim) {
        trim.sets--
        continue
      }
      const drop = optional[0]
      if (drop && items.length > 1) {
        items.splice(items.indexOf(drop), 1)
        for (let i = items.length - 1; i >= 0; i--) if (items[i].finisher?.of === drop.exerciseId) items.splice(i, 1)
        continue
      }
      const named = givers.filter((it) => it.sets > 1).sort((a, b) => b.sets - a.sets)[0]
      if (!named) return
      named.sets--
    }
  }

  if (focus === 'athletic') {
    // Fresh and fast first, strength last: drills, then jumps, then runs and throws, then one lift.
    const take = (e: GymExercise | undefined, sets?: number) => {
      if (!e) return
      used.add(movement(e))
      items.push(makeItem(e, false, sets))
    }
    const fromDomain = (domain: AthleticDomain, patterns: Pattern[], cap: IntensityTier) => {
      const pool = here.filter(
        (e) => !used.has(movement(e)) && patterns.includes(e.pattern) && athleticDomain(e) === domain && usable(e) && TIER_RANK[gateTier(e)!] <= TIER_RANK[cap],
      )
      if (!pool.length) return undefined
      const anchor = routinePick(pool)
      if (anchor) return anchor
      // The highest tier allowed today; inside it the ladder is climbed in order.
      const top = Math.max(...pool.map((e) => TIER_RANK[gateTier(e)!]))
      return pool.filter((e) => TIER_RANK[gateTier(e)!] === top).sort(ladder)[0]
    }
    // A lighter day has no maximal or high-impact work.
    let cap: IntensityTier = factor < 1 ? 'medium' : 'high'
    const dose = (e: GymExercise | undefined) => (e?.dose ? e.dose.sets : undefined)
    // Warm-up drills: one gentle, one at the highest tier allowed (never above medium).
    const drillPool = here.filter((e) => e.pattern === 'drill' && usable(e))
    const gentlePool = drillPool.filter((e) => e.tier === 'low').sort(ladder)
    const gentle = routinePick(gentlePool) ?? gentlePool[0]
    take(gentle, 2)
    const upperPool = drillPool.filter((e) => e.tier === 'medium' && !used.has(movement(e))).sort(ladder)
    const upper = routinePick(upperPool) ?? upperPool[0]
    take(upper ?? drillPool.filter((e) => !used.has(movement(e))).sort(ladder)[0], 2)
    // Only one high-intensity block a session: jumps first, then it is spent.
    const jump = fromDomain('jump', ['jump'], cap)
    if (jump && gateTier(jump) === 'high') cap = 'medium'
    take(jump, dose(jump))
    const sprint = fromDomain('sprint', ['sprint'], cap)
    if (sprint && gateTier(sprint) === 'high') cap = 'medium'
    take(sprint, dose(sprint))
    const thrown = fromDomain('throw', ['throw'], cap)
    take(thrown, dose(thrown))
    // One strength movement: the slot nothing explosive filled, lower body first unless the legs are off.
    const strengthAnchor = routine && routinePick(here.filter((e) => !e.explosive && !athleticDomain(e) && usable(e)))
    if (strengthAnchor) take(strengthAnchor)
    for (const slot of strengthAnchor ? [] : [['squat', 'lunge', 'hinge'], ['horizontal-pull', 'vertical-pull'], ['horizontal-press', 'vertical-press']] as Pattern[][]) {
      const options = here
        .filter((e) => slot.includes(e.pattern) && !used.has(movement(e)) && !e.explosive && !athleticDomain(e) && usable(e))
        .map((e) => ({ e, score: scoreOf(e, staleness(e)) + slot.indexOf(e.pattern) * 0.5 }))
        .sort((a, b) => a.score - b.score)
      if (options.length) {
        take(routinePick(options.map(({ e }) => e)) ?? options[0].e)
        break
      }
    }
  } else {
    // If four two-set compound blocks cannot fit, rotate the knee/hip and
    // push/pull work across visits before spending time on a second angle.
    const warmUp = warm
    const brief = minutes >= 15 && (minutes < 20 || (minutes - warmUp < 4 * blockMinutes(2, 120) &&
      !here.some((ex) => PULLING_PATTERNS.has(ex.pattern) && usable(ex))))
    const briefFocus = brief && (focus === 'full' || focus === 'lower' || focus === 'upper') ? focus : undefined
    rotating = briefFocus !== undefined
    let slots = splitCoverage(focus).map((group) => [...group])
    // On a tightly budgeted visit, reserve places for the athlete's own priorities. A second pull still has
    // a slot, but it can yield to a chosen muscle or to the leg work sharing the visit with a skill.
    const onlyArms = [...requested].every((m) => m === 'triceps' || m === 'triceps-long' || m === 'biceps')
    const reservePriorities = focus === 'full' && requested.size > 0 && !(onlyArms && minutes >= 30) &&
      (introductory || input.capacity?.buildUpSetLimit !== undefined || minutes <= 35 || combinedGoals)
    if (reservePriorities) slots.splice(3, 0, slots.splice(4, 1)[0])
    // A first visit has four slots; a short one may have even fewer. If only one lower action or one pulling
    // direction fits, start with the one the athlete has done less of. Warm-ups and future sets do not vote.
    if (briefFocus || focus === 'full' || (focus === 'upper' && (introductory || minutes < 30))) {
      const trained = recentMovementWork(sessions, now)
      // If one pulling slot must serve two purposes, a row can also train a rear-delt deficit.
      // A previously undertrained direction still comes first, and a scapular drill cannot settle the tie.
      const rowForRearDelts = trained.rows === trained.verticalPulls && priority.has('rear-delts') && !priority.has('lats') &&
        here.some((e) => e.pattern === 'horizontal-pull' && e.compound && volumeShare(e, 'rear-delts') > 0 && usable(e) && !spareIn(e))
      const pulls: Pattern[] = trained.rows < trained.verticalPulls || rowForRearDelts ? ['horizontal-pull', 'vertical-pull'] : ['vertical-pull', 'horizontal-pull']
      if (briefFocus) {
        const preferred = pulls.find((p) => here.some((e) => e.pattern === p && e.compound && usable(e)))
        slots = briefSlots(briefFocus, trained, preferred ? [preferred] : pulls)
      } else {
        const pullSlots = slots.filter((s) => s.includes('vertical-pull') || s.includes('horizontal-pull'))
        pullSlots.forEach((s, i) => { s[0] = pulls[i] })
        if (focus === 'full' && !reservePriorities && trained.knee > trained.hip) {
          const hip = slots.findIndex((s) => s.includes('hinge'))
          const knee = slots[0]
          slots[0] = slots[hip]
          slots[hip] = knee
        }
      }
    }
    // A week with plenty of back work (for example, front-lever practice) can be short on chest work instead.
    // Use the second pressing slot for that deficit and, on a short visit, before a second pulling angle.
    const chestBehind = priority.has('chest') || priority.has('chest-upper')
    const balancedStarterUpper = focus === 'upper' && introductory && !lightPress && !requested.size
    const chestAfterOpener = balancedStarterUpper && !brief && combinedGoals && warmUp <= 2 && !priority.has('lats')
    const chestFirst = introductory && (focus === 'push' || chestAfterOpener) && !requested.size && !lightPress &&
      (input.weeklyPriority?.[0] === 'chest' || input.weeklyPriority?.[0] === 'chest-upper')
    // If the skill week leaves chest furthest behind, spend the optional fourth movement on it.
    // The first press, the overhead press and a compound pull still have first claim on the visit.
    if (chestAfterOpener && chestFirst) slots.push(['chest-fly', 'horizontal-press'])
    if (!brief && focus === 'upper' && !lightPress && !balancedStarterUpper && chestBehind && !priority.has('lats')) {
      slots[3] = ['horizontal-press', 'dip', 'vertical-press']
      if (minutes < 30 || introductory) slots.splice(2, 0, slots.splice(3, 1)[0])
    }
    if (focus === 'push' && chestBehind && !lightPress) {
      const incline = slots.findIndex((s) => s[0] === 'incline-press')
      if (chestFirst) slots[incline] = ['horizontal-press', 'incline-press', 'dip']
      slots.splice(2, 0, slots.splice(incline, 1)[0])
    }
    const splitPriority = (split: 'upper' | 'lower') => here.some((ex) =>
      fitsGymFocus(split, ex) && !ex.pattern.startsWith('core') && ex.primary.some((m) => requested.has(m)) && usable(ex))
    const starterBudget = introductory || (input.capacity?.buildUpSetLimit ?? Infinity) <= 8
    const pullAfterOpener = !starterBudget && warmUp <= 2 && (requested.has('upper-back') || requested.has('lats')) && !chestBehind
    const shortMixed = focus === 'full' && combinedGoals && minutes <= (pullAfterOpener ? 30 : 25) && splitPriority('upper') && splitPriority('lower')
    if (shortMixed) {
      // On the only short lifting visit of a skill week, leave room for an upper
      // priority and both leg actions. The priority pass supplies the upper lift.
      slots.splice(0, slots.length, ['squat', 'lunge', 'knee-extension'], ['knee-flexion', 'hinge'])
    }
    // On a brief leg visit, buy knee and hip sets before an unrequested calf or trunk accessory.
    const shortLegs = combinedGoals && focus === 'lower' && minutes <= 25 && !requested.has('calves') && !requested.has('abs')
    if (shortLegs) slots.splice(2, slots.length - 2, here.some((e) => e.pattern === 'knee-extension' && usable(e)) ? ['knee-extension'] : ['lunge'])
    if (focus === 'lower' && avoid.has('ankles')) slots.push(['abduction'], ['adduction'])
    // A hinge and a knee curl give a hamstring priority two distinct movements on
    // a full-body visit. A longer session can also carry a second chest exercise.
    if (focus === 'full' && combinedGoals && (minutes >= 35 || (starterBudget && minutes >= 25 && !shortMixed))) {
      if (requested.has('hamstrings')) slots.push(['knee-flexion'])
      if (requested.has('chest') || requested.has('chest-upper')) slots.push(['chest-fly', 'incline-press'])
    }
    // A lower visit can fit both straight- and bent-knee calf work alongside its squat and hinge in less time
    // than a full-body visit. The usual equipment, set and time filters still decide what fits.
    const calfRoom = focus === 'lower' ? minutes - warmUp >= 2 * blockMinutes(2, 120) + 2 * blockMinutes(2, 75) : focus === 'full' && minutes >= 45
    const calfAngles = !introductory && combinedGoals && requested.has('calves') && calfRoom
    if (calfAngles) {
      if (!slots.some((slot) => slot.includes('calf'))) slots.push(['calf'])
      slots.push(['calf'])
    }
    const lateralAccessory = requested.has('side-delts') && fitsGymFocus(focus, { pattern: 'lateral-raise', primary: ['side-delts'] }) && !slots.some((slot) => slot.includes('lateral-raise'))
    if (lateralAccessory) slots.push(['lateral-raise'])
    // Explosive work goes first, fresh, when power is a goal (and the legs are on).
    if (goalEmphasis?.power && focus !== 'pull' && !musclesOff.has('quads')) slots.unshift(['jump', 'throw'])
    // What the day is named for, still to be filled: each group keeps one movement whatever the steer says.
    // Anchors can ask for a compatible pattern away from the default menu (for example a shrug on Pull),
    // or two different rowing angles. Every extra slot still faces the same duplicate, time and volume rules.
    if (routine) {
      const counts = new Map<Pattern, number>()
      for (const id of fixed.keys()) {
        const e = GYM_EXERCISE_BY_ID[id]
        if (!e || !fitsGymFocus(focus, e) || e.explosive || !usable(e) || !canDoHere(id, location)) continue
        const n = (counts.get(e.pattern) ?? 0) + 1
        counts.set(e.pattern, n)
        if (slots.filter((slot) => slot.includes(e.pattern)).length < n) slots.push([e.pattern])
      }
    }
    // On a Push day the overhead press is a main compound as well (`splitMains`): the week's steer may change which
    // press goes in, never leave it out. A light-pressing day is the exception: its rail keeps pressing to one movement.
    const named = [...(reservePriorities ? namedGroups(focus, lightPress) : mainGroups(focus, minutes, lightPress))]
    if (balancedStarterUpper || (focus === 'upper' && reserveExtension && !requested.size && !priority.size)) named.push(['vertical-press'])
    // Beyond the four-movement introduction, a full-body visit that can fund five basic movements keeps the
    // squat and hinge separately too. This matters later when a heavy deadlift no longer covers the quads.
    if (focus === 'full' && (!combinedGoals || !requested.size) && !introductory && minutes >= 35 && (input.capacity?.buildUpSetLimit ?? Infinity) >= 10) {
      named.splice(0, 1, ['squat', 'lunge'], ['hinge'])
    }
    // If the skill plan already calls for light pressing and the athlete pressed
    // yesterday, keep one practice set in a named pressing slot.
    const yesterday = addDays(new Date(now).setHours(0, 0, 0, 0), -1)
    const recentPress = lightPress && sessions.some((s) => s.endedAt >= yesterday && s.startedAt < now &&
      s.exercises.some((log) => PRESSING_PATTERNS.has(GYM_EXERCISE_BY_ID[log.exerciseId]?.pattern) &&
        log.sets.filter((set) => !set.warmup && set.reps > 0 && performedAt(s, set) >= yesterday && performedAt(s, set) <= now).length >= 2))
    const unfilled = (slot: Pattern[]) => named.some((group) => group.some((p) => slot.includes(p)) && !items.some((it) => group.includes(GYM_EXERCISE_BY_ID[it.exerciseId].pattern)))
    for (const slot of slots) {
      const wantsExplosive = slot.includes('jump') || slot.includes('throw')
      // Avoided means avoided: a slot nothing else can fill is left out.
      const firstCalf = calfAngles && slot.includes('calf') && items.find((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'calf')
      const fit = here.filter((e) => slot.includes(e.pattern) && !used.has(movement(e)) && (wantsExplosive ? e.explosive : !e.explosive) && usable(e) &&
        joinable(e) && (!firstCalf || e.id.startsWith('seated-') !== firstCalf.exerciseId.startsWith('seated-')))
      // A muscle the week has plenty of steers the slot to a movement not built on it. When every movement of the
      // slot is, the slot goes — unless it is what the day is named for: then the movement that leans on the spare
      // muscles least goes in, at two sets.
      const free = fit.filter((e) => spareIn(e) === 0)
      const spared = free.length === 0 && fit.length > 0
      if (spared && !unfilled(slot)) continue
      const candidates = spared ? fit : free
      const comfortable = fixed.size ? candidates.filter((e) => !fixed.has(e.id) || !hardHere(e)) : candidates
      const available = comfortable.length ? comfortable : candidates
      // A short scapular drill can prepare for a pull-up. When a trained row or pulldown is possible here,
      // give that movement the main pulling slot, even if the athlete likes the drill.
      const mainPulls = slot.every((p) => p === 'vertical-pull' || p === 'horizontal-pull')
        ? available.filter(isBackCompound) : []
      const tricepsSlot = slot.includes('triceps') && (slot.length === 1 || dueExtension || armPriority)
      const direct = tricepsSlot ? available.filter((e) => e.pattern === 'triceps' && !e.compound) : []
      const extensions = dueExtension || requested.has('triceps-long') ? direct.filter((e) =>
        isLongHeadExtension(e) && !technicalPenalty(e) && ratings[e.id] !== 'dislike') : []
      const chest = chestFirst && slot.includes('dip') ? available.filter((e) => e.primary.includes('chest')) : []
      const options = [mainPulls, extensions, direct, chest].find((pool) => pool.length) ?? available
      const anchor = routinePick(mainPulls.length ? mainPulls : available)
      // The pull-up is the vertical pull by default; the chin-up is its occasional variation (`CHIN_UP_EVERY`).
      const pullUpHere = slot.includes('vertical-pull') && options.some((e) => e.id === 'pull-up')
      const defaultPick = (e: GymExercise) => !slot.includes('vertical-pull') ? 0
        : e.id === 'pull-up' ? -PULL_UP_DEFAULT : e.id === 'chin-up' && pullUpHere ? CHIN_UP_VARIATION : 0
      const scored = options
        .map((e) => ({
          e,
          score:
            preferenceRank(e.id, ratings, location) +
            technicalPenalty(e) -
            favouriteHere(e) - earnedTrial(e) +
            // Within a slot the earlier-listed pattern is the one the slot is for.
            slot.indexOf(e.pattern) * 0.5 +
            (e.unilateral && fullPriorityDose && warmUp <= 2 && minutes <= 30 ? 0.35 : 0) +
            (e.compound ? 0 : 0.25) -
            (isPriority(e) ? 1 : 0) +
            // The brief knee or hip slot may be the week's only one.
            (brief && slot.includes('knee-flexion') && !e.primary.includes('hamstrings') ? 1.5 : 0) +
            (brief && slot.includes('squat') && !e.primary.includes('quads') && !e.primary.some((m) => requested.has(m)) ? 2 : 0) +
            // Without a tier ladder to climb, prefer the gentler jump or throw.
            (e.tier ? TIER_RANK[gateTier(e)!] * 0.25 : 0) +
            spareIn(e) * 0.5,
        }))
      const ranked = [...scored].sort((a, b) => a.score + defaultPick(a.e) - (b.score + defaultPick(b.e)))
      const first = ranked[0]
      if (!first) continue
      let pick = anchor ?? first.e
      // An accessory slot is shared out by the athlete's ratings, with a new movement tried now and then
      // (`rotateSlot`). The movements the day is named for stay put, so their progress stays comparable.
      if (!anchor && !wantsExplosive && !named.some((group) => group.some((p) => slot.includes(p)))) {
        const turn = rotateSlot({ ranked: ranked.map((r) => ({ exercise: r.e, fit: r.score + defaultPick(r.e) - RATING_ORDER[ratings[r.e.id] ?? 'unrated'] })), ratings, sessions, now })
        if (turn && turn.pick !== first.e) {
          pick = turn.pick
          if (turn.explored) pickNotes.push({ about: pick.id, text: exploringNote(pick) })
        }
      }
      const learned = legPractice.get(pick.id)?.working
      if (learned && !anchor && factor >= 1 && !wantsExplosive && ratings[pick.id] !== 'love') {
        const variation = GYM_EXERCISE_BY_ID[learned.id]
        if (canDoHere(variation.id, location) && usable(variation) && joinable(variation) && !used.has(movement(variation)) &&
            !hardHere(variation) && spareIn(variation) <= spareIn(pick)) {
          used.add(movement(pick))
          pick = variation
        }
      }
      // A lift that has stopped progressing lends its slot to a variation of
      // the same movement for a while: a change of exercise is a common way to
      // restart progress (CONSENSUS). Only a close fit — never one that is
      // hard to do here, or coached-only under 18 — and never a favourite.
      if (!anchor && pick === first.e && sessions.length > STALL_SESSIONS && !wantsExplosive && ratings[pick.id] !== 'love' && !earnedTrial(pick) && useStallVariation(sessions, pick, now, location?.id)) {
        // The variation is the closest movement on its own merits (the pull-up's default lead set aside), so a
        // stalled pull-up can lend its slot to the chin-up — on the days `chinUpAllowed` leaves it in.
        const alt = [...scored].sort((a, b) => a.score - b.score).find(
          (r) => r.e.id !== first.e.id && r.e.pattern === first.e.pattern && r.score <= first.score + 1.5 && liftTrend(sessions, r.e.id, now, location?.id).status !== 'stalled',
        )
        if (alt) {
          pickNotes.push({
            about: alt.e.id,
            text: `${first.e.name} has not beaten its best in its last ${STALL_SESSIONS} sessions, so ${alt.e.name} takes its place for now — changing the variation is a common way to restart progress (a coaching convention, not a proven rule). Swap back any time.`,
          })
          used.add(movement(first.e))
          setAside.add(first.e.id)
          pick = alt.e
        }
      }
      // A lift at the heaviest weight here with every set at the top of its range goes on as a movement that does the
      // same job on other equipment here and can keep getting heavier, when the coach picks the switch, and stays
      // switched at this place until the athlete goes back to it. A favourite or a saved routine's pick stays put; the
      // Next time line still offers the switch.
      let inPlaceOf: string | undefined
      if (!anchor && !wantsExplosive && ratings[pick.id] !== 'love') {
        const from = pick
        // Only a lift logged here at the heaviest weight this place lists can have outgrown it.
        const outgrownBy = (outgrownFrom.has(from.id) ? outgrownReplacement(sessions, from.id, now, location?.id) : undefined) ??
          (atTopHere.has(from.id) ? (() => {
            const s = suggestLoad({ exerciseId: from.id, location, sessions, plan: makeItem(from, false).plan, youth, now, ratings })
            return s.progressBy === 'switch' ? s.alternative?.exerciseId : undefined
          })() : undefined)
        const next = outgrownBy ? scored.find((r) => r.e.id === outgrownBy)?.e : undefined
        if (next && !used.has(movement(next)) && !hardHere(next)) {
          pickNotes.push({
            about: next.id,
            text: `${from.name} has reached the heaviest weight here with every set at the top of its range, so ${next.name} takes its place: its weight can keep going up. Swap back any time.`,
          })
          used.add(movement(from))
          setAside.add(from.id)
          inPlaceOf = from.id
          pick = next
        }
      }
      used.add(movement(pick))
      const extraLateral = lateralAccessory && pick.pattern === 'lateral-raise'
      const limitAccessory = extraLateral && !fullPriorityDose
      const item = { ...makeItem(pick, wantsExplosive, spared || limitAccessory ? 2 : shortLegs && !items.length ? 4 : undefined), ...(inPlaceOf ? { inPlaceOf } : {}) }
      if (focus !== 'full' && pick.pattern.startsWith('core-') && !pick.primary.some((m) => requested.has(m))) item.sets = Math.min(3, item.sets)
      if (spared && recentPress && PRESSING_PATTERNS.has(pick.pattern)) item.sets = 1
      if (rungRole(pick).role === 'harder') {
        item.sets = Math.min(item.sets, HARDER_VARIANT_SETS)
        smallDose.add(pick.id)
      }
      items.push(item)
      if (anchor) protectSets.add(anchor.id)
      if (spared || limitAccessory) steered.add(pick.id)
    }
    // Keep the first compound(s) that define the day, then protect a direct exercise
    // for each requested muscle before spending time on another angle of the same lift.
    if (priorityExercises.size) {
      for (const muscle of priorityExercises) {
        let candidates = items.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].primary.includes(muscle))
        if (!candidates.length && !musclesOff.has(muscle)) {
          // Fill a missing priority with an isolation move that belongs on this day.
          const options = here.filter((e) => !used.has(movement(e)) && (!e.compound || (shortMixed && requested.has(muscle))) && !e.explosive && !e.dose &&
            e.primary.includes(muscle) && usable(e) && joinable(e) && rungRole(e).role === 'standalone' && !spareIn(e) && !technicalPenalty(e))
          const sorted = options.sort((a, b) => scoreOf(a) - scoreOf(b) || a.primary.length - b.primary.length)
          // The priority's own movement is shared out by the ratings like any accessory slot.
          const turn = rotateSlot({ ranked: sorted.map((e) => ({ exercise: e, fit: scoreOf(e) - RATING_ORDER[ratings[e.id] ?? 'unrated'] })), ratings, sessions, now })
          const best = turn?.pick ?? sorted[0]
          if (turn?.explored && best) pickNotes.push({ about: best.id, text: exploringNote(best) })
          if (best) {
            const addition = makeItem(best, false, fullPriorityDose && requested.has(muscle) ? 4 : 3)
            items.push(addition)
            used.add(movement(best))
            steered.add(best.id)
            candidates = [addition]
          }
        }
        const isolation = candidates.find((it) => (muscle === 'triceps' || muscle === 'triceps-long')
          ? exOf(it).pattern === 'triceps' && !exOf(it).compound : exOf(it).primary.length === 1)
        const useFirst = (muscle === 'quads' || (combinedGoals && muscle === 'chest')) && (focus === 'lower' || focus === 'full')
        const best = useFirst ? candidates[0] : isolation ?? candidates[0]
        if (best) {
          protectSets.add(best.exerciseId)
          if (requested.has(muscle)) firstForPriority.add(best.exerciseId)
        }
        if (calfAngles && muscle === 'calves') for (const it of candidates) protectSets.add(it.exerciseId)
        if (focus === 'full' && minutes >= 35 && combinedGoals && muscle === 'hamstrings' && requested.has(muscle) &&
            !sessions.some((s) => s.startedAt >= weekStart(now) && s.startedAt < now && s.exercises.some((row) =>
              GYM_EXERCISE_BY_ID[row.exerciseId]?.primary.includes(muscle) && row.sets.some((set) => !set.warmup && set.reps > 0)))) {
          for (const it of candidates) if (GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'hinge') protectSets.add(it.exerciseId)
        }
      }
    }
    if (focus === 'upper' && combinedGoals && minutes < 30 && warmUp <= 2 && !lightPress && requested.has('chest') &&
        priority.has('chest') && !priority.has('lats') && (input.capacity?.buildUpSetLimit ?? Infinity) <= 8) {
      const secondPress = items.find((it) => !protectSets.has(it.exerciseId) && exOf(it).primary.includes('chest') && !steered.has(it.exerciseId))
      if (secondPress) protectSets.add(secondPress.exerciseId)
    }
    // Two starter visits can serve both an upper and a lower priority inside their set cap. If there is a
    // second movement for either, give the less-trained priority that slot before an unrequested accessory.
    if (focus === 'full' && combinedGoals && minutes >= 25 && requested.size === 2 && (introductory || (input.capacity?.buildUpSetLimit ?? Infinity) <= 10) &&
        splitPriority('upper') && splitPriority('lower')) {
      const credit = setsPerMuscle([], sessions, weekStart(now), now)
      for (const muscle of [...requested].sort((a, b) => (credit[a] ?? 0) - (credit[b] ?? 0))) {
        const second = items.find((it) => !protectSets.has(it.exerciseId) && !exOf(it).explosive && exOf(it).primary.includes(muscle))
        if (!second) continue
        protectSets.add(second.exerciseId)
        break
      }
    }
    const groups: Pattern[][] = focus === 'push'
      ? [['horizontal-press', 'incline-press', 'dip'], ['vertical-press']] : named
    // The movement a group is named by: its first compound, else its first movement. A scapular pull-up listed before
    // the row once stood for an upper day's pull, so a lighter day cut the row to one set and kept the drill at two.
    const namedIn = (group: Pattern[]) => {
      const inGroup = items.filter((it) => group.includes(GYM_EXERCISE_BY_ID[it.exerciseId].pattern))
      return inGroup.find((it) => GYM_EXERCISE_BY_ID[it.exerciseId].compound) ?? inGroup[0]
    }
    if (!split && !priorityExercises.size && !reserveExtension && !fixed.size) {
      // Every day keeps the movements it is named for: the time fit trims them last (`lowestPriorityIndex`). Without
      // this a 30-minute full-body day dropped its only pull for a power drill, and a 20-minute upper day ended as one
      // incline press.
      for (const group of groups) {
        const first = namedIn(group)
        if (first) anchors.add(first.exerciseId)
      }
    }
    if (split || priorityExercises.size || reserveExtension || fixed.size) {
      // Protect the first lift for each main action before considering another
      // pressing angle or isolation work.
      for (const group of groups) {
        const inGroup = items.filter((it) => group.includes(GYM_EXERCISE_BY_ID[it.exerciseId].pattern))
        const first = split ? namedIn(group)
          : inGroup.find((it) => protectSets.has(it.exerciseId) && GYM_EXERCISE_BY_ID[it.exerciseId].compound) ?? namedIn(group)
        if (first) anchors.add(first.exerciseId)
      }
      // A week of pressing skill practice can leave just one short upper-body
      // visit for the back. Keep a row beside a pulldown before an optional raise.
      if (focus === 'upper' && combinedGoals && !requested.size && input.weeklyPriority?.[0] === 'lats') {
        const row = items.find((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'horizontal-pull')
        if (row) anchors.add(row.exerciseId)
      }
      // A short full-body block can pair a leg compound with the requested upper
      // movement. Requiring two upper compounds first would spend the whole visit.
      if (focus === 'full' && (minutes <= 25 || starterBudget) && combinedGoals && requested.size > 1) {
        const isLeg = (id: string) => fitsGymFocus('lower', GYM_EXERCISE_BY_ID[id]) &&
          !GYM_EXERCISE_BY_ID[id].pattern.startsWith('core')
        const direct = [...protectSets].filter((id) => GYM_EXERCISE_BY_ID[id].primary.some((m) => requested.has(m)))
        if (direct.some(isLeg) && direct.some((id) => !isLeg(id))) {
          const upperAnchor = introductory && !direct.some((id) => !isLeg(id) && GYM_EXERCISE_BY_ID[id].compound)
            ? [...anchors].find((id) => !isLeg(id)) : undefined
          for (const id of anchors) if (!isLeg(id) && !direct.includes(id) && id !== upperAnchor) anchors.delete(id)
        }
      }
      // Use the week's extra priorities to break ties when movements compete for time.
      const rankExtraPriority = split && (input.athletePriority === undefined || total() > minutes)
      const rank = (id: string) => {
        const ex = GYM_EXERCISE_BY_ID[id]
        if (ex.explosive || anchors.has(id) || (focus === 'lower' && ex.pattern === 'hinge')) return 0
        if (fixed.has(id)) return 0.5
        if (protectSets.has(id) && ex.primary.some((m) => requested.has(m))) return 1
        if (dueArm(ex)) return 2
        // The named press and extension still get their places. When the week is short on chest,
        // the fourth pair of beginner sets can train another chest angle before an optional raise.
        if (chestFirst && ex.primary.includes('chest')) return 3
        if (protectSets.has(id)) return 4
        if (ex.primary.some((m) => requested.has(m))) return 5
        return rankExtraPriority && isPriority(ex) ? 6 : 7
      }
      const weeklyOrder = input.weeklyPriority ?? []
      const priorityOrder = (it: (typeof items)[number]) => {
        const index = weeklyOrder.findIndex((m) => requested.has(m) && exOf(it).primary.includes(m))
        return index >= 0 ? index : weeklyOrder.length
      }
      items.sort((a, b) => {
        const aRank = rank(a.exerciseId)
        const difference = aRank - rank(b.exerciseId)
        if (!difference && aRank === 0.5) return fixed.get(a.exerciseId)! - fixed.get(b.exerciseId)!
        if (difference || split || aRank !== 1) return difference
        // Give each selected muscle one direct exercise before buying a second angle for any of them.
        return Number(firstForPriority.has(b.exerciseId)) - Number(firstForPriority.has(a.exerciseId)) || priorityOrder(a) - priorityOrder(b)
      })
    }
  }
  // Core and rear-delt drills can accompany a Pull visit. A focus with none of its actual pulls or presses
  // routes back to the place/focus choices instead of starting an accessory workout under the split's name.
  if (split && !items.some((it) => (focus === 'pull' ? PULLING_PATTERNS : PRESSING_PATTERNS).has(exOf(it).pattern))) items.length = 0
  if (introductory && items.length) {
    items.splice(4)
    notes.push('Start with up to four movements and one or two sets each. Leave about three reps in reserve. The next step opens after two days with several manageable sets across at least two lifts.')
  }
  // Fit the time strictly: trim sets on isolation work, then on compounds,
  // down to two; then give up the last slots, down to one block. A block that
  // cannot fit even alone is reported, never built on invented minutes.
  const dropped: string[] = []
  /**
   * The order the session runs in, whatever order it was built in: on a Push or Pull day as it was funded — speed and
   * power work while fresh, the main compounds (an easier back-off right behind its lift), any other compound, the
   * isolation work in the athlete's order, then core work nobody asked for — then, on any lifting day, the fatigue
   * order (`fatigueOrder`); a pair is done as one block, and a finisher straight after the movement it finishes.
   * Reorders `list` in place and returns it.
   */
  function putInOrder<T extends Omit<PlannedExercise, 'suggestion'>>(list: T[]): T[] {
    if (split && !introductory) {
      const backoffs = new Set(list.flatMap((it) => it.practice?.easierId ? [it.practice.easierId] : []))
      const stage = (it: T) => {
        const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
        if (ex.explosive) return -1
        if (anchors.has(ex.id) || backoffs.has(ex.id)) return 0
        if (ex.compound) return 1
        return ex.pattern.startsWith('core-') && !isPriority(ex) ? 3 : 2
      }
      list.sort((a, b) => stage(a) - stage(b))
    }
    if (focus !== 'athletic') fatigueOrder(list)
    if (pair) {
      const first = list.find((it) => it.exerciseId === pair![0]), second = list.find((it) => it.exerciseId === pair![1])
      // The reorder above never parts a pair: the earlier one joins the later one, so neither moves ahead of a
      // compound it was placed after.
      if (first && second && list.indexOf(second) !== list.indexOf(first) + 1) {
        if (list.indexOf(first) < list.indexOf(second)) {
          list.splice(list.indexOf(first), 1)
          list.splice(list.indexOf(second), 0, first)
        } else {
          list.splice(list.indexOf(second), 1)
          list.splice(list.indexOf(first) + 1, 0, second)
        }
      }
    }
    for (const finisher of list.filter((it) => it.finisher)) {
      list.splice(list.indexOf(finisher), 1)
      const parent = list.findIndex((it) => it.exerciseId === finisher.finisher!.of)
      if (parent >= 0) list.splice(parent + 1, 0, finisher)
    }
    return list
  }
  /**
   * The session's minutes, its last set's rest read from the order it will run in (`putInOrder`): read from the order
   * it was built in, a fit once came out a minute over when a shorter-rest movement moved to the end.
   */
  function total() {
    const blocks = items.reduce((m, it) => m + blockMinutes(it.sets, it.restSec, GYM_EXERCISE_BY_ID[it.exerciseId].dose?.workSec), 0)
    // A brief visit finishes at its last set. Longer visits keep the usual
    // allowance to change equipment, rerack weights and record the workout.
    const brief = minutes >= 15 && minutes < 20
    const short = !brief && combinedGoals && Boolean(priorityExercises.size || input.capacity) && minutes <= 30
    // Only these visits save the last rest, so only they need the order (sorting on every call slowed the planner).
    const lastRest = (brief || short) && items.length ? putInOrder([...items]).at(-1)?.restSec ?? 0 : 0
    const finalRest = brief ? lastRest / 60 : short ? Math.max(0, lastRest - 30) / 60 : 0
    let saved = 0
    if (pair) {
      const [a, b] = pair
      const first = items.find((it) => it.exerciseId === a), second = items.find((it) => it.exerciseId === b)
      if (first && second) saved = savedPairSeconds(first.sets, second.sets, first.restSec) / 60
    }
    return warm + blocks - finalRest - saved
  }
  // Push and Pull days spend their time in the athlete's order (`allocateSplitDay`).
  const splitDose = split && !introductory
  // Use a single station. Basic strength work and a pair's own recovery stay intact.
  if (!splitDose && fullPriorityDose && !avoid.size && focus !== 'athletic' && minutes >= 15 && minutes <= 35 && total() > minutes) {
    const choices = items.filter((it) => protectSets.has(it.exerciseId) && !anchors.has(it.exerciseId) &&
      GYM_EXERCISE_BY_ID[it.exerciseId].primary.some((m) => requested.has(m)))
    for (const first of choices) {
      const second = choices.find((it) => it.restSec === first.restSec && canPairExercises(first.exerciseId, it.exerciseId))
      if (!second) continue
      pair = [first.exerciseId, second.exerciseId]
      items.splice(items.indexOf(second), 1)
      items.splice(items.indexOf(first) + 1, 0, second)
      break
    }
  }
  const mainLift = anchors.values().next().value
  const lowestPriorityIndex = () => {
    const lastFirst = [...items].reverse()
    if (!split) {
      // A rotating short visit and a speed and power session give up their last movement. Any other day gives up
      // what it is not named for first — a goal's speed and power work last among those — and its named movements
      // only after them (`anchors`).
      if (rotating || focus === 'athletic') return items.length - 1
      const cut = lastFirst.find((it) => !anchors.has(it.exerciseId) && !exOf(it).explosive)
        ?? lastFirst.find((it) => !anchors.has(it.exerciseId)) ?? lastFirst[0]
      return items.indexOf(cut)
    }
    const cut = lastFirst.find((it) => !anchors.has(it.exerciseId))
      ?? lastFirst.find((it) => it.exerciseId !== mainLift)
      ?? lastFirst[0]
    return items.indexOf(cut)
  }
  let trimmed = false
  // The day's main compounds (the row and the vertical pull, the press and the overhead press), most important first.
  const splitMains = splitDose
    ? (focus === 'push' ? [['horizontal-press', 'incline-press', 'dip'], ['vertical-press']] as Pattern[][] : NAMED_PATTERNS[focus])
      .flatMap((group) => items.filter((it) => anchors.has(it.exerciseId) && group.includes(GYM_EXERCISE_BY_ID[it.exerciseId].pattern)).slice(0, 1))
    : []
  const buildUpLimit = input.capacity?.buildUpSetLimit
  const armMuscle = focus === 'pull' ? 'biceps' : 'triceps'
  const cappedArm = splitDose && buildUpLimit !== undefined && minutes >= 30 && factor >= 1 && !lightPress && !spare.has(armMuscle) &&
    ((input.goals?.physique ?? 3) > 0 || requested.has(armMuscle) || (focus === 'push' && armPriority)) && directArmRested(sessions, now, armMuscle)
    ? items.find((it) => dueArm(exOf(it))) ?? items.find((it) => !exOf(it).compound && exOf(it).pattern === armMuscle && !steered.has(it.exerciseId)) : undefined
  // At a recent-volume ceiling, preserve two sets of each main lift and the athlete's eligible routine anchors
  // before reserving a direct arm slot. A normal split with a larger allowance still brings the main lifts to four.
  const protectedSplit = new Set([...splitMains.map((it) => it.exerciseId), ...items.filter((it) => fixed.has(it.exerciseId)).map((it) => it.exerciseId)])
  if (cappedArm) protectedSplit.add(cappedArm.exerciseId)
  const setAllowance = buildUpLimit ?? Infinity
  if (!cappedArm || setAllowance < protectedSplit.size * 2) protectedSplit.clear()
  const mainSetTarget = protectedSplit.size && splitMains.length
    ? Math.min(MAIN_COMPOUND_SETS, Math.floor((setAllowance - 2 * (protectedSplit.size - splitMains.length)) / splitMains.length)) : MAIN_COMPOUND_SETS
  /** A light-pressing day's presses keep the dose the steer gave them: a recovery rail beside a push skill, not a time fit. */
  const heldMain = (it: (typeof items)[number]) => lightPress && steered.has(it.exerciseId)
  /**
   * Push and Pull days (the athlete's rules): the main compounds get the time first and are raised a set at a time,
   * in turn, to `MAIN_COMPOUND_SETS` each; only then does any other movement go in — the athlete's priority muscles
   * first, then the week's, then the day's own order — each at its usual sets, or as few as two, before the next.
   * Trimming runs the other way: the other movements go before a main compound loses a set, and a main compound
   * is dropped only when not even one set of each fits.
   */
  const allocateSplitDay = () => {
    const mainMuscles = new Set(splitMains.flatMap((it) => exOf(it).primary))
    const armSlot = reserveExtension && (input.capacity?.buildUpSetLimit ?? Infinity) <= 12 && items.some((it) => isLongHeadExtension(exOf(it)))
    const priorityRank = (it: (typeof items)[number]) => {
      const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
      if (fixed.has(ex.id)) return -1
      const own = ex.primary.filter((m) => requested.has(m))
      // A main lift already delivers the selected muscle's first four sets. When capacity will only fund
      // one more exercise, a due extension comes before a third press that repeats those same targets.
      const thirdPress = PRESSING_PATTERNS.has(ex.pattern) || ex.pattern === 'chest-fly'
      if (it === cappedArm && mainSetTarget < MAIN_COMPOUND_SETS) return 0
      if (own.length && (!armSlot || !thirdPress || own.some((m) => !mainMuscles.has(m)))) return 0
      return dueArm(ex) ? 1 : own.length ? 2 : isPriority(ex) ? 3 : 4
    }
    // Speed and power work a power goal puts first keeps its place ahead of the lifts, fresh (`goalEmphasis`).
    const power = items.filter((it) => !splitMains.includes(it) && GYM_EXERCISE_BY_ID[it.exerciseId].explosive)
    const others = items.filter((it) => !splitMains.includes(it) && !power.includes(it))
      .map((it, index) => ({ it, index }))
      .sort((a, b) => priorityRank(a.it) - priorityRank(b.it) ||
        (fixed.get(a.it.exerciseId) ?? 0) - (fixed.get(b.it.exerciseId) ?? 0) || a.index - b.index)
      .map(({ it }) => it)
    const mainsInOrder = items.filter((it) => splitMains.includes(it))
    items.length = 0
    items.push(...power, ...mainsInOrder)
    for (const it of splitMains) if (!heldMain(it)) it.sets = Math.min(it.sets, 3, mainSetTarget)
    while (total() > minutes) {
      const fast = power.filter((it) => items.includes(it)).reverse()
      const shorter = fast.find((it) => it.sets > 2)
      if (shorter) {
        shorter.sets--
        continue
      }
      if (fast.length) {
        items.splice(items.indexOf(fast[0]), 1)
        dropped.unshift(GYM_EXERCISE_BY_ID[fast[0].exerciseId].name)
        continue
      }
      const lastFirst = [...splitMains].reverse().filter((it) => items.includes(it))
      const cut = lastFirst.find((it) => it.sets > 2) ?? lastFirst.find((it) => it.sets > 1)
      if (cut) {
        cut.sets--
        continue
      }
      if (items.length <= 1) break
      items.splice(items.indexOf(lastFirst[0]), 1)
      dropped.unshift(GYM_EXERCISE_BY_ID[lastFirst[0].exerciseId].name)
    }
    for (let grew = true; grew;) {
      grew = false
      for (const it of splitMains) {
        if (!items.includes(it) || heldMain(it) || it.sets >= mainSetTarget) continue
        it.sets++
        if (total() > minutes) it.sets--
        else grew = true
      }
    }
    const mainsFull = splitMains.every((it) => !items.includes(it) || heldMain(it) || it.sets >= mainSetTarget)
    for (const it of others) {
      // No muscle past its ceiling for the session (`ceilingOf`), and on a Pull day no more curl sets than back sets:
      // a movement with no room for two sets is not needed today (not a cut for time, so not listed as one).
      const ex = exOf(it)
      const room = Math.min(roomFor(ex), isBicepsIsolation(ex) ? curlRoom() : Infinity)
      if (room < 2) continue
      items.push(it)
      let sets = Math.min(it.sets, room)
      for (; sets >= 2; sets--) {
        it.sets = sets
        if (total() <= minutes) break
      }
      if (!mainsFull || sets < 2) {
        items.pop()
        dropped.push(GYM_EXERCISE_BY_ID[it.exerciseId].name)
      }
    }
    trimmed = dropped.length > 0
  }
  if (splitDose) allocateSplitDay()
  // Push and Pull days hold the ceilings while they are funded (`allocateSplitDay`); every other day before its time fit.
  else if (focus !== 'athletic') holdCeilings()
  for (const trimPriority of splitDose ? [] : priorityExercises.size ? [false, true] : [false]) {
    if (trimPriority && focus !== 'athletic') {
      for (let i = items.length - 1; i > 0 && items.length > 3 && total() > minutes; i--) {
        const ex = GYM_EXERCISE_BY_ID[items[i].exerciseId]
        const solePriority = ex.primary.some((m) => requested.has(m) &&
          !items.some((it, j) => j !== i && GYM_EXERCISE_BY_ID[it.exerciseId].primary.includes(m)))
        if (protectSets.has(ex.id) || anchors.has(ex.id) || solePriority ||
          (focus === 'lower' && ['hinge', 'knee-flexion'].includes(ex.pattern))) continue
        if (ex.compound && !items.slice(0, i).some((other) => {
          const earlier = GYM_EXERCISE_BY_ID[other.exerciseId]
          return earlier.compound && earlier.primary.some((m) => ex.primary.includes(m))
        })) continue
        dropped.unshift(ex.name)
        items.splice(i, 1)
        trimmed = true
      }
    }
    for (const compound of [false, true]) {
      for (let i = items.length - 1; i >= 0 && total() > minutes; i--) {
        const ex = GYM_EXERCISE_BY_ID[items[i].exerciseId]
        if (protectSets.has(ex.id) !== trimPriority) continue
        if (Boolean(ex.compound) === compound && items[i].sets > 2) {
          const setMinutes = blockMinutes(1, items[i].restSec, ex.dose?.workSec)
          const remove = priorityExercises.size ? Math.ceil((total() - minutes) / setMinutes) : items[i].sets
          items[i] = { ...items[i], sets: Math.max(2, items[i].sets - remove) }
          trimmed = true
        }
      }
    }
  }
  while (!splitDose && items.length && total() > minutes) {
    const cut = lowestPriorityIndex()
    const last = items[cut].exerciseId
    if ((split || !rotating) && anchors.has(last)) {
      // Only the movements the day is named for remain. Keep a set of each while they fit.
      const extra = [...items].reverse().find((it) => it.sets > 1)
      if (extra) {
        extra.sets--
        trimmed = true
        continue
      }
    }
    if (items.length === 1) break
    // Before dropping the second pulling direction entirely, see whether one introductory set fits
    // alongside the other lifts, with the normal rest. The first working angle keeps its dose.
    const extra = items[cut]
    const extraPull = introductory && factor >= 1 && !steered.has(last) && (focus === 'upper' || focus === 'full') && extra.sets === 2 &&
      !anchors.has(last) && !protectSets.has(last) && isBackCompound(exOf(extra)) &&
      items.some((it) => isBackCompound(exOf(it)) && exOf(it).pattern !== exOf(extra).pattern)
    if (extraPull) {
      extra.sets = 1
      if (total() <= minutes) { trimmed = true; break }
      extra.sets = 2
    }
    if (protectSets.has(last) && (!requested.size || GYM_EXERCISE_BY_ID[last].primary.some((m) => requested.has(m)))) {
      // On a very short day a single accessory set can keep a chosen muscle in the program.
      const spareSet = [...items].reverse().find((it) => it.sets > 1 && !anchors.has(it.exerciseId) && !protectSets.has(it.exerciseId))
        ?? items.find((it) => it.sets > 1 && !anchors.has(it.exerciseId))
      if (spareSet) {
        spareSet.sets--
        trimmed = true
        continue
      }
    }
    items.splice(cut, 1)
    dropped.unshift(GYM_EXERCISE_BY_ID[last].name)
    trimmed = true
  }
  if (!splitDose && combinedGoals && trimmed && !introductory && factor >= 1 && total() <= minutes) {
    // Dropping the final movement can free several minutes after sets have already
    // been reduced. Spend those minutes on the athlete's selected lifts first.
    for (const item of items) {
      const ex = GYM_EXERCISE_BY_ID[item.exerciseId]
      if (ex.dose || ex.explosive || spareIn(ex) || !protectSets.has(ex.id) || !ex.primary.some((m) => requested.has(m))) continue
      while (item.sets < 4) {
        item.sets++
        if (total() > minutes) { item.sets--; break }
      }
    }
  }
  const fits = items.length === 0 || total() <= minutes
  if (!fits) {
    for (const it of items) dropped.unshift(GYM_EXERCISE_BY_ID[it.exerciseId].name)
    items.length = 0
  }
  // A long day uses its minutes: when the focus's own slots are placed and time is still there (a few minutes are
  // left unspent, and nothing was trimmed to fit), movements are added for the muscles the session gives least to —
  // the athlete's priorities first, then the focus's own muscles, then the rest of what its slots train. Spared and
  // switched-off muscles, avoided joints and kit all hold, no more pressing or pulling is added than the day is
  // named for, and a short day, which has no such room, builds exactly what it always did.
  let fillNotes = () => {}
  if (focus !== 'athletic' && !introductory && fits && items.length && (splitDose || !trimmed)) {
    const slotPatterns = new Set<Pattern>(splitCoverage(focus).flat())
    const fullHour = minutes >= MAX_LIFTING_MIN
    if ((focus === 'pull' || focus === 'upper') && (fullHour || priority.has('traps'))) slotPatterns.add('shrug')
    if (fullHour) {
      slotPatterns.add('core-anti-rotation')
      slotPatterns.add('core-flexion')
    }
    const main = new Set<Muscle>(FOCUS_MAIN[focus])
    const credit = new Map<Muscle, number>()
    // The same shares as weekly volume (`volumeShare`): a pull-up's sets are part, not all, of a biceps dose.
    const addCredit = (ex: GymExercise, sets: number) => {
      for (const m of new Set([...ex.primary, ...ex.secondary])) credit.set(m, (credit.get(m) ?? 0) + sets * volumeShare(ex, m))
    }
    for (const it of items) addCredit(GYM_EXERCISE_BY_ID[it.exerciseId], it.sets)
    const added: GymExercise[] = []
    const limit = ceilingOf
    const differentAccessory = (ex: GymExercise) => {
      if (ex.pattern.startsWith('core-')) {
        const chosen = ex.primary.some((m) => requested.has(m) || (!input.athletePriority && priority.has(m)))
        const core = items.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern.startsWith('core-'))
        return (chosen || fullHour || !core.length) &&
          core.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === ex.pattern).length < (chosen ? 2 : 1)
      }
      if (!UPPER_ISOLATION.has(ex.pattern)) return true
      const chosen = ex.primary.some((m) => requested.has(m) || (!input.athletePriority && priority.has(m)))
      const count = items.filter((it) => GYM_EXERCISE_BY_ID[it.exerciseId].pattern === ex.pattern).length
      return count < (chosen ? 2 : 1)
    }
    // A harder day (factor above 1) keeps room above the usual ceiling for its extra sets.
    const ceiling = Math.round(FILL_SESSION_SETS * Math.max(1, factor))
    // Spare time first raises the session's own exercises, a set at a time in the order they were funded, to four
    // sets each (the athlete's rule) — a dose the week's steer, a harder version or a set dose fixed stays as it is,
    // no muscle passes its ceiling, and on a Pull day the curls never outnumber the rows and pull-ups. Only then does
    // a new movement go in.
    for (let grew = true; grew;) {
      grew = false
      for (const it of items) {
        const ex = exOf(it)
        if (it.sets >= MAIN_COMPOUND_SETS || it.finisher || ex.dose || ex.explosive || steered.has(ex.id) || smallDose.has(ex.id)) continue
        if (items.reduce((n, x) => n + x.sets, 0) + 1 > ceiling) break
        if (ex.primary.some((m) => creditOf(m) + volumeShare(ex, m) > limit(m) + 1e-9)) continue
        if (isBicepsIsolation(ex) && curlRoom() < 1) continue
        it.sets++
        if (total() > minutes) {
          it.sets--
          continue
        }
        addCredit(ex, 1)
        grew = true
      }
    }
    /**
     * How a new movement may join: as its own exercise (a new angle, within about two isolation exercises a muscle),
     * as a harder version in small volume, or — an easier version of a movement in the session — only as that
     * movement's one finisher. Never the same rung twice.
     */
    const fillRole = (e: GymExercise) => {
      const r = rungRole(e)
      if (r.role === 'finisher') return items.some((it) => it.finisher?.of === r.of) ? null : r
      if (!joinable(e) || (r.role === 'standalone' && !differentAccessory(e))) return null
      return r
    }
    for (;;) {
      if (trimmed) break
      const room = minutes - FILL_HEADROOM_MIN - total()
      const setsSoFar = items.reduce((n, it) => n + it.sets, 0)
      if (setsSoFar + 2 > ceiling) break
      const candidates = here
        .filter(
          (e) =>
            !used.has(movement(e)) &&
            // The chin-up only ever stands in for the pull-up, never beside it.
            e.id !== 'chin-up' &&
            slotPatterns.has(e.pattern) &&
            !e.explosive &&
            (![PRESSING_PATTERNS, PULLING_PATTERNS].some((f) => f.has(e.pattern)) || FILL_FAMILIES[focus].some((f) => f.has(e.pattern))) &&
            usable(e) &&
            spareIn(e) === 0 &&
            technicalPenalty(e) === 0 &&
            e.primary.every((m) => creditOf(m) < limit(m)) &&
            fillRole(e) !== null,
        )
        .map((e) => {
          const tier = isPriority(e) ? 0 : e.primary.some((m) => (main.size ? main.has(m) : true)) ? 1 : 2
          const least = Math.min(...e.primary.map((m) => credit.get(m) ?? 0))
          return { e, score: tier * 1000 + least * 10 + hardHere(e) * 3 + scoreOf(e, staleness(e)) }
        })
        .sort((a, b) => a.score - b.score)
      let placed = false
      for (const { e } of candidates) {
        const role = fillRole(e)!
        const cap = role.role === 'finisher' ? FINISHER_SETS : role.role === 'harder' ? HARDER_VARIANT_SETS : Infinity
        const want = Math.min(cap, 3 + (isPriority(e) ? 1 : 0))
        const rest = restFor(e, makeItem(e, false, 2).plan)
        const muscleRoom = Math.min(...e.primary.map((m) => (limit(m) - creditOf(m)) / volumeShare(e, m)), isBicepsIsolation(e) ? curlRoom() : Infinity)
        const smallest = role.role === 'standalone' ? 2 : 1
        const sets = [...new Set([want, 3, 2, 1])].find((n) => n >= smallest && n <= want && n <= muscleRoom && setsSoFar + n <= ceiling &&
          blockMinutes(n, rest, e.dose?.workSec) <= room)
        if (sets === undefined) continue
        used.add(movement(e))
        const item: (typeof items)[number] = makeItem(e, false, sets)
        if (role.role === 'finisher') {
          item.finisher = { of: role.of! }
          items.splice(items.findIndex((it) => it.exerciseId === role.of) + 1, 0, item)
        } else items.push(item)
        if (role.role === 'harder') smallDose.add(e.id)
        addCredit(e, sets)
        added.push(e)
        placed = true
        break
      }
      if (!placed) break
    }
    // Said once the day's factor and caps have had their say (`fillNotes`): only what the plan still holds.
    fillNotes = () => {
      const addedNow = added.filter((e) => items.some((it) => it.exerciseId === e.id))
      if (addedNow.length) {
        notes.push(
          `There was time left in the ${minutes} minutes, so ${addedNow.map((e) => e.name).join(', ')} ${addedNow.length === 1 ? 'was' : 'were'} added. These give ${[...new Set(addedNow.flatMap((e) => e.primary))].map((m) => m.replaceAll('-', ' ')).join(', ')} more work on this ${FOCUS_LABEL[focus].toLowerCase()} day.`,
        )
      }
    }
  }
  // The day's factor works on the fitted session, so it changes the sets and not only the effort:
  // a lighter day keeps about that share of the usual working sets (taken off the lifts first, then
  // the last lifts), and a harder one adds a set at a time while the minutes allow — never fewer.
  const setCount = () => items.reduce((n, it) => n + it.sets, 0)
  if (items.length && factor < 1) {
    const target = Math.max(1, Math.floor(setCount() * factor + 0.25))
    // Finishers are the first thing a lighter day gives up.
    for (let i = items.length - 1; i >= 0 && setCount() > target; i--) {
      if (items[i].finisher) dropped.unshift(GYM_EXERCISE_BY_ID[items.splice(i, 1)[0].exerciseId].name)
    }
    while (splitDose && setCount() > target) {
      // A lighter Push or Pull day gives up the other movements' sets first, down to two, then those movements from
      // the last; only then the main compounds' sets, the larger and later first, and never the first of them.
      const lastFirst = [...items].reverse()
      const other = lastFirst.find((it) => !anchors.has(it.exerciseId) && it.sets > 2) ?? lastFirst.find((it) => !anchors.has(it.exerciseId))
      if (other && other.sets > 2) other.sets--
      else if (other) {
        items.splice(items.indexOf(other), 1)
        dropped.unshift(GYM_EXERCISE_BY_ID[other.exerciseId].name)
      } else {
        // Most important first (`splitMains`): the last of them gives up a set on a tie, and goes first.
        const mains = splitMains.map((m) => items.find((it) => it.exerciseId === m.exerciseId)).filter((it) => it !== undefined).reverse()
        if (!mains.length) break
        const main = mains.reduce((a, b) => (b.sets > a.sets ? b : a))
        if (main.sets > 1) main.sets--
        else if (items.length > 1) {
          items.splice(items.indexOf(mains[0]), 1)
          dropped.unshift(GYM_EXERCISE_BY_ID[mains[0].exerciseId].name)
        } else break
      }
    }
    // A saved accessory can get its usual place on a lighter routine. Its extra set still gives way
    // before a split's actual press, pull or leg movement is cut to one set.
    const routineMains = new Set<string>()
    if (routine && focus !== 'athletic' && minutes >= 30) {
      const ordered = putInOrder([...items])
      for (const group of namedGroups(focus, lightPress)) {
        const matching = ordered.filter((it) => !it.finisher && group.includes(exOf(it).pattern))
        const main = matching.find((it) => exOf(it).compound) ?? matching[0]
        if (main) routineMains.add(main.exerciseId)
      }
    }
    while (setCount() > target) {
      let cut = -1
      let best = -Infinity
      items.forEach((it, i) => {
        const ex = GYM_EXERCISE_BY_ID[it.exerciseId]
        if (it.sets <= 1) return
        // The movements the day is named for give up sets after the rest (a lighter full-body day once cut its only
        // pull to one set while two chest isolation movements kept two each). Speed and power work a goal put first is
        // an addition, like an accessory: a priority muscle's protection is for its volume, not for a drill that trains it.
        // (A speed and power day is all drills, and keeps its own order.)
        const drill = Boolean(ex.explosive) && focus !== 'athletic'
        const keepTwo = it.sets === 2 && routineMains.has(it.exerciseId)
        const score = it.sets - (isPriority(ex) && !drill ? 1 : 0) - (anchors.has(it.exerciseId) ? 1 : 0) - (keepTwo ? 2 : 0) + (ex.compound && !drill ? 0 : 0.3) + i * 0.01
        if (score > best) {
          best = score
          cut = i
        }
      })
      if (cut >= 0) items[cut] = { ...items[cut], sets: items[cut].sets - 1 }
      else if (items.length > 1) {
        const [removed] = items.splice(lowestPriorityIndex(), 1)
        dropped.unshift(GYM_EXERCISE_BY_ID[removed.exerciseId].name)
      }
      else break
    }
  }
  // A Push or Pull day's priorities change its order and sets inside `allocateSplitDay`; they never take a main compound's sets.
  if (!split && !introductory && factor >= 1 && !avoid.size && focus !== 'athletic' && input.weeklyPriority?.length) {
    const behind = input.weeklyPriority.filter((m) => requested.has(m) ||
      (combinedGoals && ((m === 'chest' || m === 'lats') && (focus === 'upper' || focus === 'full') ||
        (m === 'quads' || m === 'hamstrings') && (focus === 'lower' || focus === 'full'))))
    if (combinedGoals && (focus === 'upper' || focus === 'lower') && minutes >= 35) {
      const found = [...requested].filter((m) => !behind.includes(m) && items.some((it) => {
        const ex = exOf(it)
        return !ex.compound && ex.primary.length === 1 && ex.primary[0] === m && !spareIn(ex)
      }))
      if (found.length) {
        // A skill projection can fill the weekly shortlist even if this is the athlete's only lifting
        // visit for a chosen isolation. Their actual logged work decides whether it still needs time.
        const logged = setsPerMuscle([], sessions, weekStart(now), now)
        behind.unshift(...found.filter((m) => (logged[m] ?? 0) < 4))
      }
    }
    const withinBudget = () => total() <= minutes && setCount() <= Math.min(FILL_SESSION_SETS, buildUpLimit ?? Infinity)
    const fund = (muscle: Muscle) => {
      if (withinBudget()) return true
      for (let i = items.length - 1; i >= 0; i--) {
        const donor = items[i]
        const e = GYM_EXERCISE_BY_ID[donor.exerciseId]
        if (e.primary.includes(muscle) || e.explosive) continue
        const chosen = e.primary.filter((m) => requested.has(m))
        if (chosen.length && requested.has(muscle)) continue
        const before = donor.sets
        const optional = !e.compound && !anchors.has(e.id) && !['knee-flexion', 'knee-extension'].includes(e.pattern)
        // When a basic lift has fewer than four sets, a priority that already
        // has a full dose can lend a set while keeping its first four.
        const surplus = chosen.map((m) => items.reduce((n, it) => n + (GYM_EXERCISE_BY_ID[it.exerciseId].primary.includes(m) ? it.sets : 0), 0) - 4)
        const floor = Math.max(optional ? 0 : 2, before - Math.min(...surplus))
        while (donor.sets > floor) {
          donor.sets--
          if (!donor.sets) items.splice(i, 1)
          if (withinBudget()) return true
        }
        if (!donor.sets) items.splice(i, 0, donor)
        donor.sets = before
      }
      return false
    }
    let selectedAdded = 0
    let otherAdded = 0
    for (const m of behind) {
      let added = requested.has(m) ? selectedAdded : otherAdded
      const working = items.filter((it) => {
        const e = GYM_EXERCISE_BY_ID[it.exerciseId]
        return e.primary.includes(m) && !e.dose && !e.explosive && !spareIn(e) && !steered.has(e.id)
      })
      let direct = items.reduce((n, it) => n + (GYM_EXERCISE_BY_ID[it.exerciseId].primary.includes(m) ? it.sets : 0), 0)
      for (const it of working) {
        const target = requested.has(m) ? 6 : 4
        while (direct < target && it.sets < 5 && added < (requested.has(m) ? 3 : 2)) {
          it.sets++
          if (!fund(m)) { it.sets--; break }
          direct++
          added++
        }
      }
      if (requested.has(m) && combinedGoals && direct >= 3 && direct < 6 && working.length === 1 && added < 3) {
        const movements = new Set(items.map((it) => movement(GYM_EXERCISE_BY_ID[it.exerciseId])))
        const options = here.filter((e) => !e.compound && !e.dose && !e.explosive && !movements.has(movement(e)) &&
          e.primary.includes(m) && usable(e) && joinable(e) && rungRole(e).role === 'standalone' && !technicalPenalty(e) && !spareIn(e))
        const pick = options.sort((a, b) => scoreOf(a) - scoreOf(b))[0]
        if (pick) {
          const item = makeItem(pick, false, 2)
          const moved = Math.max(0, direct + item.sets - 6)
          working[0].sets -= moved
          items.push(item)
          if (fund(m)) added += item.sets - moved
          else { items.pop(); working[0].sets += moved }
        }
      }
      if (requested.has(m)) selectedAdded = added
      else otherAdded = added
    }
  }
  // Fund the week's priorities at the normal dose first. Adding a hard-day set before that exchange could
  // buy one long-rest compound by removing two accessory sets, leaving a harder visit with fewer sets.
  if (factor > 1 && !introductory) {
    for (const item of items) {
      if (setCount() >= (buildUpLimit ?? Infinity)) break
      const ex = exOf(item)
      if (item.sets >= MAIN_COMPOUND_SETS + 1 || ex.dose || steered.has(ex.id) || smallDose.has(ex.id) || item.finisher) continue
      if (total() + blockMinutes(1, item.restSec) <= minutes) item.sets++
    }
  }
  const capped = buildUpLimit !== undefined && focus !== 'athletic' && setCount() > buildUpLimit
  if (capped) {
    const chosen = (id: string) => protectSets.has(id) && GYM_EXERCISE_BY_ID[id].primary.some((m) => requested.has(m))
    for (let i = items.length - 1; i >= 0 && setCount() > buildUpLimit; i--) {
      if (items[i].finisher) items.splice(i, 1)
    }
    while (splitDose && items.length && setCount() > buildUpLimit) {
      // Extra sets and optional movements give way before a funded arm slot or a named main is removed.
      const lastFirst = [...items].reverse()
      const other = lastFirst.find((it) => !anchors.has(it.exerciseId) && it.sets > 2) ??
        lastFirst.find((it) => !anchors.has(it.exerciseId) && !protectedSplit.has(it.exerciseId))
      const mains = splitMains.map((m) => items.find((it) => it.exerciseId === m.exerciseId)).filter((it) => it !== undefined).reverse()
      // A harder day's extra main set (above `MAIN_COMPOUND_SETS`) goes before a movement is removed for fewer sets than
      // it has: removing a two-set movement to lose one set once left a harder day a set under the usual one.
      const extraMain = mains.filter((it) => it.sets > MAIN_COMPOUND_SETS).sort((a, b) => b.sets - a.sets)[0]
      if (other && other.sets > 2) other.sets--
      else if (other && extraMain && setCount() - other.sets < buildUpLimit) extraMain.sets--
      else if (other) {
        items.splice(items.indexOf(other), 1)
        dropped.unshift(GYM_EXERCISE_BY_ID[other.exerciseId].name)
      } else {
        if (!mains.length) break
        const main = mains.reduce((a, b) => (b.sets > a.sets ? b : a))
        if (main.sets > 1) main.sets--
        else if (items.length > 1) {
          items.splice(items.indexOf(mains[0]), 1)
          dropped.unshift(GYM_EXERCISE_BY_ID[mains[0].exerciseId].name)
        } else break
      }
    }
    while (items.length && setCount() > buildUpLimit) {
      const lastFirst = [...items].reverse()
      const ordinary = lastFirst.filter((it) => !chosen(it.exerciseId))
      const extra = ordinary.find((it) => it.sets > 3) ?? ordinary.find((it) => it.sets > 2)
      if (extra) { extra.sets--; continue }
      // Keep a direct lift for each chosen muscle and the movements the visit
      // is named for. A second angle or an optional accessory can give up its
      // place before every priority lift spends weeks at two sets.
      const prioritySet = lastFirst.find((it) => chosen(it.exerciseId) && it.sets > 2)
      const accessory = prioritySet && items.length > 4 && ordinary.find((it) => !anchors.has(it.exerciseId) &&
        !((focus === 'full' || focus === 'lower') && GYM_EXERCISE_BY_ID[it.exerciseId].pattern === 'hinge'))
      if (accessory) {
        if (setCount() - accessory.sets >= buildUpLimit) items.splice(items.indexOf(accessory), 1)
        else accessory.sets -= setCount() - buildUpLimit
      } else if (prioritySet) prioritySet.sets--
      else {
        // Only the excess comes off: removing a two-set movement to lose one set left the usual day a set under its
        // limit, and under the lighter day built from the same request.
        const cut = items[lowestPriorityIndex()]
        const excess = setCount() - buildUpLimit
        if (cut.sets > excess) cut.sets -= excess
        else items.splice(items.indexOf(cut), 1)
      }
    }
    notes.push(`Your recent lifting supports up to ${buildUpLimit} working sets this visit. Completing that amount comfortably on two days helps build up the next sessions.`)
  }
  // At a recent-volume limit, an optional isolation can lend a set to a chosen muscle that is behind this
  // week. A lone accessory set can yield on a short shared Upper day if that completes the chosen dose.
  if (!introductory && buildUpLimit !== undefined && setCount() === buildUpLimit && !split && focus !== 'athletic' && factor >= 1) {
    for (const m of input.weeklyPriority ?? []) {
      if (!requested.has(m) || creditOf(m) >= 6) continue
      const target = items.find((it) => exOf(it).primary.includes(m) && !it.finisher && !exOf(it).dose && !exOf(it).explosive &&
        !steered.has(it.exerciseId) && !smallDose.has(it.exerciseId) && it.sets < MAIN_COMPOUND_SETS && roomFor(exOf(it)) > 0)
      const single = focus === 'upper' && minutes < 30 && warm <= 2 && creditOf(m) >= 4 && input.weeklyPriority?.[0] === m
      const donor = [...items].reverse().find((it) => (it.sets >= 2 || single) && !anchors.has(it.exerciseId) && !exOf(it).compound &&
        !exOf(it).dose && !exOf(it).explosive && !it.finisher && !exOf(it).primary.some((muscle) => requested.has(muscle)))
      if (!target || !donor) continue
      const at = items.indexOf(donor)
      const moved = single ? Math.min(donor.sets, MAIN_COMPOUND_SETS - target.sets, Math.ceil(6 - creditOf(m))) : 1
      donor.sets -= moved
      if (!donor.sets) items.splice(at, 1)
      target.sets += moved
      if (total() > minutes) {
        target.sets -= moved
        if (!donor.sets) items.splice(at, 0, donor)
        donor.sets += moved
      } else {
        if (!donor.sets) dropped.unshift(exOf(donor).name)
        break
      }
    }
  }
  const strongerLegWork = [...legPractice].flatMap(([base, practice]) => practice.working ? [{ base, ...practice.working }] : [])
  const reported = input.capacity?.reportedPullups
  for (const id of [...UNASSISTED_LIFTS, ...(reported ? ['chin-up', 'neutral-pull-up'] : []), ...strongerLegWork.map((w) => w.id)]) {
    const item = items.find((it) => it.exerciseId === id)
    if (!item) continue
    const leg = strongerLegWork.find((w) => w.id === id)
    const dose = leg ? unassistedDose({ reps: Array<number>(leg.sets).fill(leg.reps), manageable: true, hard: false }, item.sets, item.plan.range[0])
      : strictPracticeDose(id, input.capacity, item.sets, item.plan.range)
    if (!dose) continue
    // Never a lift the stall rule set aside for a variation today: its note says another movement takes its place.
    const easier = here.filter((ex) => (ex.id === leg?.base || preparesFor(ex.id) === id || (id === 'pull-up' && ex.id === 'assisted-pull-up')) &&
      usable(ex) && !spareIn(ex) && !setAside.has(ex.id))
      .sort((a, b) => scoreOf(a) - scoreOf(b) || (lastLogged.get(b.id) ?? 0) - (lastLogged.get(a.id) ?? 0))[0]
    const backoffSets = item.sets - dose.sets
    item.sets = dose.sets
    item.plan = { range: [dose.reps, dose.reps], targetRpe: Math.min(7, item.plan.targetRpe) }
    item.practice = { easierId: easier?.id }
    if (easier && backoffSets > 0) {
      // The easier version is that lift's drop-set finisher, one or two sets straight after it — never a separate
      // exercise, even when it was already in the session on its own. One finisher a lift: the back-off replaces one the
      // spare time had given it (a pull-up once ended with a negative and a band-assisted finisher both).
      for (let i = items.length - 1; i >= 0; i--) if (items[i].finisher?.of === item.exerciseId && items[i].exerciseId !== easier.id) items.splice(i, 1)
      const existing = items.find((it) => it.exerciseId === easier.id)
      if (existing) items.splice(items.indexOf(existing), 1)
      const backoff: (typeof items)[number] = existing ?? makeItem(easier, false, backoffSets)
      backoff.sets = Math.min(FINISHER_SETS, backoffSets + (existing?.sets ?? 0))
      backoff.restSec = Math.min(backoff.restSec, item.restSec)
      backoff.finisher = { of: item.exerciseId }
      items.splice(items.indexOf(item) + 1, 0, backoff)
    }
  }
  // The sets added since (a harder day's, the week's priorities, a practice dose's back-off) hold the ceilings too.
  if (focus !== 'athletic') holdCeilings(Math.max(1, factor))
  // A rule, not the clock: a curl it removes is not listed as left out to fit the time.
  if (focus === 'pull') capBicepsIsolation(items)
  putInOrder(items)
  if (pair) {
    const [a, b] = pair
    const first = items.find((it) => it.exerciseId === a), second = items.find((it) => it.exerciseId === b)
    if (first && second) {
      first.pairedWith = second.exerciseId
      second.pairedWith = first.exerciseId
      notes.push(`Alternate one set of ${GYM_EXERCISE_BY_ID[first.exerciseId].name.toLowerCase()} with one set of ${GYM_EXERCISE_BY_ID[second.exerciseId].name.toLowerCase()}. Allow 20 seconds to switch and at least ${first.restSec} seconds before repeating a lift. Straight sets are available during the workout.`)
    }
  }
  // A finisher only ever follows the movement it finishes, straight after it — or it goes. It is also the first
  // thing to give way when the minutes run over.
  for (let i = items.length - 1; i >= 0 && total() > minutes; i--) if (items[i].finisher) items.splice(i, 1)
  fillNotes()
  if (cappedAt !== undefined && items.length) {
    notes.push(`Lifting is capped at about ${cappedAt} of your ${input.minutes} minutes (a coaching convention, not a measured limit): accessories and finishers give way before any main lift.`)
  }
  const setLimit = introductory ? 8 : capped ? buildUpLimit : undefined
  // Only the finished split can spare time for another muscle. A gap in real logs
  // can take one or two easy sets, never a missing main movement's place.
  if (input.catchUp && !introductory && fits && items.length >= 3 && minutes >= 30 && factor >= 1 &&
      focus !== 'full' && focus !== 'athletic' && !lightPress) {
    const candidates = availableAt(location).filter((e) => !fitsGymFocus(focus, e) && !e.explosive && !e.technical && !e.dose &&
      !items.some((it) => movement(exOf(it)) === movement(e)) &&
      usable(e) && joinable(e) && roomFor(e) > 0 && !setAside.has(e.id) && !location?.hardHere?.includes(e.id) &&
      ratings[e.id] !== 'dislike' && !e.primary.some((m) => spare.has(m) || input.catchUp!.protected.includes(m)))
    for (const due of input.catchUp.due) {
      if (items.some((it) => catchUpMuscles(exOf(it)).includes(due.muscle))) continue
      const movement = candidates.filter((e) => e.primary.includes(due.muscle))
        .sort((a, b) => scoreOf(a) - scoreOf(b) || Number(lastLogged.has(b.id)) - Number(lastLogged.has(a.id)))[0]
      if (!movement) continue
      const extra = { ...makeItem(movement, false, 2), catchUp: due }
      extra.plan = { ...extra.plan, targetRpe: Math.min(7, extra.plan.targetRpe) }
      extra.sets = Math.min(2, roomFor(movement))
      // For a muscle the athlete explicitly chose, an optional accessory can
      // lend its second set. All movements stay, including the split's direct arm work.
      const chosenGap = input.athletePriority?.includes(due.muscle)
      const protectedAccessory = (it: typeof items[number]) => isPriority(exOf(it)) || protectSets.has(it.exerciseId)
      const donors = [...items].reverse().filter((it) => !fixed.has(it.exerciseId) && it.sets > (chosenGap ? 1 : 2) && !exOf(it).compound && !it.practice && !it.finisher &&
        !['triceps', 'biceps'].includes(exOf(it).pattern) && !anchors.has(it.exerciseId) &&
        !it.pairedWith && !exOf(it).primary.some((m) => input.athletePriority?.includes(m)) && (chosenGap || !protectedAccessory(it)))
        .sort((a, b) => Number(protectedAccessory(a)) - Number(protectedAccessory(b)))
      const countSets = () => items.reduce((sum, it) => sum + it.sets, 0)
      items.push(extra)
      const fitsExtra = () => total() <= minutes && countSets() <= (buildUpLimit ?? Infinity)
      if (!fitsExtra()) extra.sets = 1
      // At a real set ceiling an extra compound set can fund one overdue movement. Keep both main lifts,
      // two direct arm sets, at least five main sets in total, and every athlete-selected anchor and priority.
      const mainDonor = protectedSplit.size > 0 && countSets() - extra.sets === buildUpLimit && splitMains.length === 2 && splitMains.every((it) => items.includes(it) && it.sets >= 2) &&
        splitMains.reduce((n, it) => n + it.sets, 0) >= 6 && cappedArm && items.includes(cappedArm) && cappedArm.sets >= 2
        ? [...splitMains].reverse().filter((it) => it.sets > 2 && !it.practice && !it.pairedWith && !fixed.has(it.exerciseId) &&
          !exOf(it).primary.some((m) => requested.has(m))).sort((a, b) => b.sets - a.sets)[0] : undefined
      const donor = !fitsExtra() ? donors[0] ?? mainDonor : undefined
      if (donor) donor.sets--
      if (fitsExtra()) {
        putInOrder(items)
        notes.push(catchUpLine(due))
        break
      }
      if (donor) donor.sets++
      items.pop()
    }
  }
  // An ab exercise can finish a Lower session but cannot stand in for the legs when they are all protected.
  if (focus === 'lower' && !items.some((it) => !it.catchUp && lowerBodyMovement(exOf(it)))) items.length = 0
  // A day that cannot have a movement it is named for says why, rather than handing over a Push day of one dead bug
  // (or nothing) under its name: the athlete's own switches, a rested joint, the kit, or a gate not reached yet. A
  // movement left out for time or rotated to the next visit is not refused, and the time fit already names it.
  const refusal = (label: string, options: GymExercise[]) => {
    if (!options.length) return `No ${label} today: nothing at ${location?.name ?? 'this place'} trains it.`
    const why: string[] = []
    const joints = new Set<string>()
    const add = (phrase: string) => { if (!why.includes(phrase)) why.push(phrase) }
    // Each option is put down to one reason, the athlete's own settings first: a movement that trains a switched-off
    // muscle is out whatever its gate says, and naming the gate beside it read as if logging sets would bring it back.
    for (const e of options) {
      if (e.primary.some((m) => musclesOff.has(m))) add(e.primary.some((m) => ownOff.has(m)) ? 'works a muscle you switched off' : 'works muscles resting around your sport')
      else if (avoid.size && jointsToRest(e.id).some((j) => avoid.has(j))) {
        for (const j of jointsToRest(e.id)) if (avoid.has(j)) joints.add(j.replace('-', ' '))
      } else if (ratings[e.id] === 'avoid') add('is one you rated Avoid')
      else if (e.technical && !e.tier && ratings[e.id] !== 'love' && (youth || (input.capacity && isHardBodyweight(e) && !input.capacity.practiced.has(e.id)))) {
        add(youth ? 'needs coaching (kept out under 18)' : 'needs coaching before it is planned')
      } else if (!readyForBodyweight(e.id, input.capacity)) add('needs a bodyweight step your logged sets have not reached yet')
      else if (!plyoGate(e, sessions, youth, now).allowed) add('is speed work you have not built up to yet')
    }
    if (joints.size) why.splice(0, 0, `loads your rested ${listed([...joints])}`)
    return why.length ? `No ${label} today: every option here ${why.join(' or ')}.` : undefined
  }
  if (focus === 'athletic') {
    const options = here.filter((e) => e.explosive)
    if (!items.some((it) => exOf(it).explosive) && !options.some(usable)) {
      const note = refusal('speed or power work', options)
      if (note) notes.push(note)
    }
  } else {
    const mixedPull = (focus === 'full' || focus === 'upper') && items.find((it) => isBackCompound(exOf(it)))
    // Show both directions even on a short visit. A shoulder-blade drill does not fill the compound pull-up slot.
    const groups = namedGroups(focus, lightPress)
    for (const group of mixedPull ? withBothPulls(groups) : groups) {
      const direction = mixedPull && (group.includes('vertical-pull') || group.includes('horizontal-pull'))
      if (items.some((it) => group.includes(exOf(it).pattern) && (!direction || isBackCompound(exOf(it))))) continue
      const options = here.filter((e) => !e.explosive && group.includes(e.pattern) && (!direction || isBackCompound(e)))
      if (options.some(usable)) {
        if (direction && (introductory || minutes < 30) && options.some((e) => usable(e) && !spareIn(e))) {
          const missing = group.includes('vertical-pull') ? 'a pull-up or pulldown' : 'a row'
          const limit = introductory && items.length === 4 ? 'The four-movement starter limit'
            : factor < 1 ? 'Today’s lighter training target' : capped ? 'Your current set limit' : 'Today’s time budget'
          notes.push(`${exOf(mixedPull).name} covers today’s pulling work. ${limit} leaves ${missing} for another visit. Your logged working sets help choose the next direction.`)
        }
        continue
      }
      const note = refusal(namedGroupLabel(group), options)
      if (note) notes.push(note)
    }
    if (focus === 'full' && introductory && !requested.size) {
      const hasKnee = items.some((it) => ['squat', 'lunge'].includes(exOf(it).pattern))
      const hasHip = items.some((it) => exOf(it).pattern === 'hinge')
      const omitted = hasKnee ? ['hinge'] : ['squat', 'lunge']
      if (hasKnee !== hasHip && here.some((e) => omitted.includes(e.pattern) && !e.explosive && usable(e))) {
        notes.push('Your starter plan covers one lower-body pattern today. Your logged squat, lunge and hinge sets help choose the next one.')
      }
    }
  }
  const planned = new Set(items.map((it) => it.exerciseId))
  if (routine) for (const id of fixed.keys()) {
    if (planned.has(id)) continue
    const e = GYM_EXERCISE_BY_ID[id]
    if (!e) continue
    let why = 'the split’s main movements and today’s time or set limit take priority'
    if (!canDoHere(id, location)) why = `the equipment it needs is unavailable at ${location?.name ?? 'this place'}`
    else if (jointsToRest(id).some((j) => avoid.has(j))) why = 'today’s joint check keeps it out'
    else if (e.primary.some((m) => musclesOff.has(m))) why = e.primary.some((m) => ownOff.has(m)) ? 'it trains a muscle you switched off' : 'its muscles are resting around your sport'
    else if (ratings[id] === 'avoid' || hardHere(e)) why = 'your exercise or location preferences keep it out'
    else if (!readyForBodyweight(id, input.capacity)) why = 'your logged strength has not reached this variation yet'
    else if (id === 'chin-up' && !chinUps) why = 'recent chin-ups leave this vertical pulling slot for a different grip'
    else if (!usable(e)) why = 'today’s coaching or progression limits call for a different variation'
    else if (spareIn(e)) why = 'the coach is giving its muscles recovery time today'
    notes.push(`${e.name}, saved in ${routine.name}, is out today because ${why}.`)
  }
  const said = [...pickNotes.filter((n) => planned.has(n.about)).map((n) => n.text), ...notes]
  // What was left out is read off the finished plan: a movement the time fit dropped can come back (a priority's second
  // exercise, funded by other lifts' sets), and was once still listed as left out beside itself.
  const plannedNames = new Set(items.map((it) => GYM_EXERCISE_BY_ID[it.exerciseId].name))
  const leftOut = [...new Set(dropped)].filter((name) => !plannedNames.has(name))
  return { name: routine?.name ?? FOCUS_LABEL[focus], focus, items, dropped: leftOut, estimatedMin: items.length ? Math.round(total()) : 0, fits, notes: said,
    ...(setLimit !== undefined ? { setLimit } : {}), ...(cappedAt !== undefined ? { cappedAt } : {}) }
}

export function buildGymSession(input: GymSessionInput): GymPlan {
  const now = input.now ?? Date.now()
  const session = planGymExercises({ ...input, now })
  const items = session.items.map((item) => ({
    ...item,
    suggestion: suggestLoad({ exerciseId: item.exerciseId, location: input.location, sessions: input.sessions, plan: item.plan, youth: input.youth, now,
      ratings: input.ratings, inPlaceOf: item.inPlaceOf }),
  }))
  for (const item of items) if (item.catchUp) {
    item.suggestion = { ...item.suggestion, why: `${catchUpLine(item.catchUp)} ${item.suggestion.why}` }
  }
  for (const item of items) if (item.practice) {
    const reps = item.plan.range[0]
    const firstPull = item.exerciseId === 'pull-up' && input.capacity?.tryPullup
    const reported = input.capacity?.reportedPullups
    const basis = reported && ['pull-up', 'chin-up', 'neutral-pull-up'].includes(item.exerciseId)
      ? `You reported ${reported} recent strict ${reported === 1 ? 'pull-up' : 'pull-ups'}.`
      : firstPull ? 'Your last machine sets used zero assistance.' : 'Your recent unassisted sets guide this starting dose.'
    item.suggestion = { ...item.suggestion, reps: item.plan.range, targetReps: reps, kind: 'bodyweight',
      why: `${basis} Aim for ${reps} clean ${reps === 1 ? 'rep' : 'reps'} per set with a little in reserve.`, easierId: item.practice.easierId }
  }
  applyBodyweightTrials(items, input, now)
  return { ...session, items }
}

type TrialInput = Pick<GymSessionInput, 'location' | 'sessions' | 'capacity' | 'volumeFactor' | 'ratings' | 'avoidJoints' | 'musclesOff'>

/** The same optional variation and fallback reps in a workout and its post-session guidance. */
export function applyBodyweightTrials(items: Pick<PlannedExercise, 'exerciseId' | 'sets' | 'suggestion'>[], input: TrialInput, now: number) {
  for (const id of UNASSISTED_LIFTS) {
    const target = id === 'push-up' ? input.capacity?.floorPushupTrial : input.capacity?.pullupTrial
    const ex = GYM_EXERCISE_BY_ID[id]
    if (!target || (input.volumeFactor ?? 1) < 1 || input.ratings?.[id] === 'avoid' || input.location?.hardHere?.includes(id) || !canDoHere(id, input.location) ||
        jointsToRest(id).some((j) => input.avoidJoints?.includes(j)) || ex.primary.some((m) => input.musclesOff?.includes(m)) || items.some((it) => it.exerciseId === id)) continue
    const prep = items.find((it) => preparesFor(it.exerciseId) === id && it.sets >= 2)
    if (!prep) continue
    const name = id === 'push-up' ? 'floor push-up' : 'unassisted pull-up'
    prep.suggestion = { ...prep.suggestion, ...(id === 'push-up' ? { floorPushupTrial: target } : { pullupTrial: target }),
      why: `Your recent preparation sets were manageable. You can try up to ${target} clean ${name}${target === 1 ? '' : 's'} for one set, then return to ${GYM_EXERCISE_BY_ID[prep.exerciseId].name.toLowerCase()}.` }
  }
  if ((input.volumeFactor ?? 1) >= 1) {
    const recent = legPracticeAt(input.sessions, input.location?.id, now)
    for (const item of items) {
      const practice = recent.get(item.exerciseId)
      if (!practice?.baseReps || practice.working || item.sets < 2 || item.suggestion.kg) continue
      const id = LEG_VARIATIONS[item.exerciseId]?.find((id) => canDoHere(id, input.location) &&
        !items.some((it) => it.exerciseId === id) && !input.location?.hardHere?.includes(id) && input.ratings?.[id] !== 'avoid' &&
        !jointsToRest(id).some((j) => input.avoidJoints?.includes(j)) && !GYM_EXERCISE_BY_ID[id].primary.some((m) => input.musclesOff?.includes(m)))
      const reps = Math.min(practice.baseReps, 30)
      item.suggestion = { ...item.suggestion, targetReps: reps,
        why: `You completed at least ${practice.baseReps} controlled reps in each working set.${id ? ` Try one set of ${GYM_EXERCISE_BY_ID[id].name.toLowerCase()} for up to 6 reps per side, or repeat your usual movement.` : ` Aim for ${reps} with the same control.`}`,
        ...(id ? { variationTrial: { id, reps: 6 } } : {}) }
    }
  }
}

import { MUSCLES, type Joint, type Muscle, type Pattern } from '../../data/gym/catalog'
import { athleticDomain, equivalentGymExercise, GYM_EXERCISE_BY_ID, volumeShares } from '../../data/gym/exercises'
import { EXERCISE_BY_ID } from '../../data/exercises'
import { SKILLS } from '../../data/skills'
import type { AppState, Category, Session, SetLog, SkillId } from '../../types'
import type { GoalWeights, GymSession, GymSet, OutsideActivity, SportLoadAreas, TrainingPrefs } from '../gym/types'
import { sportBetween } from './sport'
import { catchUpMuscles } from '../gym/catchUp'
import { performedAt } from '../gym/performedVisits'
import { addDays, calendarDaysBetween } from '../time'

/**
 * One count for everything an athlete does: gym sets, skill sets and outside
 * activity, in muscles and joints. This is what "planned together" rests on —
 * a planche session and a bench press both land on the front delts, wrists and
 * elbows, a front lever and a row on the lats and elbows, a sprint on the legs.
 *
 * Credits are the usual volume convention (CONSENSUS): a set counts fully for
 * a muscle the movement targets and half for one that assists it — including
 * the biceps in a multi-joint pull and the triceps in a multi-joint press
 * (`volumeShare`). Skill holds count as sets of
 * the muscles their category loads — an inference from the positions, not a
 * measurement.
 */

export type Credit = Partial<Record<Muscle, number>>
export interface MuscleSetSources {
  direct: Credit
  assisting: Credit
  skill: Credit
}

export const emptySetSources = (): MuscleSetSources => ({ direct: {}, assisting: {}, skill: {} })

interface Loading {
  muscles: Credit
  joints: Joint[]
  /** Which straight-arm family a hard set of this belongs to. */
  straightArm?: 'push' | 'pull'
  /**
   * A hard bent-arm press of the push family: a rung of the handstand's pressing ladder that puts the whole body
   * weight on the arms overhead (`HARD_PRESSES`). Counted with the push family's sets by the rest rule
   * (`restFamilyOf`), as heavy gym pressing is; the handstand hold itself stays balance work.
   */
  press?: boolean
}

/**
 * The handstand's pressing ladder is overhead pressing, and is credited as the
 * gym credits the same movement (`data/gym/exercises.ts`): the pike push-ups
 * as its pike push-ups, every wall rung — negative, deficit and freestanding
 * included — as its wall handstand push-up. Front delts and triceps, the side
 * delts and upper back half (INFERENCE from the movement, like every skill
 * credit here); never chest, which the category's push-up credit once gave
 * them.
 */
const HANDSTAND_PRESSES: readonly string[] = SKILLS.handstand.ladder?.rungs.map((r) => r.exerciseId) ?? []

/**
 * The rungs that are a hard press, read off the ladder's own data: from the
 * wall negative up — "your whole weight", then the press, the deficit and the
 * freestanding press. The pike push-up is "the pattern, at the lightest load"
 * and the feet-elevated one "more of your weight", not all of it, so neither
 * counts (INFERENCE from the positions, like the rest rule's shared joints).
 */
const FIRST_HARD_PRESS = 'wall-hspu-negative'
export const HARD_PRESSES: ReadonlySet<string> = new Set(HANDSTAND_PRESSES.slice(Math.max(0, HANDSTAND_PRESSES.indexOf(FIRST_HARD_PRESS))))

/** Skills whose sessions can press hard (a rung of their ladder is in `HARD_PRESSES`): the handstand. */
export const PRESS_SKILLS: ReadonlySet<SkillId> = new Set(
  Object.values(SKILLS)
    .filter((sk) => sk.ladder?.rungs.some((r) => HARD_PRESSES.has(r.exerciseId)))
    .map((sk) => sk.id),
)

function pressLoading(exerciseId: string): Loading | null {
  if (!HANDSTAND_PRESSES.includes(exerciseId) && exerciseId !== 'kneeling-pike-pushup') return null
  const twin = gymSetLoading(exerciseId === 'kneeling-pike-pushup' ? 'pike-push-up' : equivalentGymExercise(exerciseId)?.id ?? 'wall-hspu')
  if (!twin) return null
  return { muscles: twin.muscles, joints: twin.joints, ...(HARD_PRESSES.has(exerciseId) ? { press: true } : {}) }
}

const SKILL_LOADING: Partial<Record<Category, Loading>> = {
  planche: {
    muscles: { 'front-delts': 1, chest: 0.5, triceps: 0.5, biceps: 0.5, abs: 0.5 },
    joints: ['wrists', 'elbows', 'shoulders'],
    straightArm: 'push',
  },
  ninety: { muscles: { 'front-delts': 1, triceps: 1, chest: 0.5 }, joints: ['wrists', 'elbows', 'shoulders'], straightArm: 'push' },
  push: { muscles: { chest: 1, 'front-delts': 1, triceps: 1 }, joints: ['wrists', 'elbows', 'shoulders'] },
  handstand: { muscles: { 'front-delts': 1, triceps: 0.5, traps: 0.5 }, joints: ['wrists', 'shoulders'] },
  lever: {
    muscles: { lats: 1, 'upper-back': 0.5, abs: 0.5, biceps: 0.5 },
    joints: ['elbows', 'shoulders'],
    straightArm: 'pull',
  },
  flag: { muscles: { lats: 1, obliques: 1, 'side-delts': 0.5 }, joints: ['shoulders', 'elbows', 'wrists'], straightArm: 'pull' },
  pull: { muscles: { lats: 1, biceps: 1, 'upper-back': 1 }, joints: ['elbows', 'shoulders'] },
  scapula: { muscles: { 'upper-back': 0.5 }, joints: ['shoulders'] },
  core: { muscles: { abs: 1, 'hip-flexors': 0.5 }, joints: [] },
}

/** What one hard set of a skill family adds, by muscle: its category's loading (the handstand stands in for balance work). */
export function familyLoading(family: 'push' | 'pull' | 'balance'): Credit {
  return (family === 'push' ? SKILL_LOADING.planche : family === 'pull' ? SKILL_LOADING.lever : SKILL_LOADING.handstand)!.muscles
}

/** How a skill set loads the body; warm-up and cooldown sets count for nothing. */
export function skillSetLoading(exerciseId: string, section: string): Loading | null {
  if (section === 'warmup' || section === 'cooldown') return null
  return SKILL_MOVEMENT_LOAD[exerciseId] ?? null
}

function loadingOfSkill(exerciseId: string): Loading | null {
  const press = pressLoading(exerciseId)
  if (press) return press
  const ex = EXERCISE_BY_ID[exerciseId]
  if (!ex) return null
  const category = SKILL_LOADING[ex.category]
  const twinId = equivalentGymExercise(exerciseId)?.id
  const twin = twinId && gymSetLoading(twinId)
  if (twin) return { ...category, ...twin }
  return category ?? null
}

/**
 * The family a skill set counts toward for the straight-arm rest rule: a
 * straight-arm set of it (main or strength work), or a hard press of the
 * handstand's ladder (`HARD_PRESSES`) for the push family — pressing the whole
 * body weight overhead loads the front delts, wrists and elbows a planche
 * does, as heavy gym pressing does (CONSENSUS: shared recovery; the joints are
 * INFERENCE). An easy day's light dose is not a hard press.
 */
export function restFamilyOf(set: { exerciseId: string; section: string; light?: boolean }): 'push' | 'pull' | undefined {
  if (set.section !== 'main' && set.section !== 'strength') return undefined
  const l = skillSetLoading(set.exerciseId, set.section)
  if (!l) return undefined
  if (l.straightArm) return l.straightArm
  return l.press && !set.light ? 'push' : undefined
}

// The arms assisting a multi-joint pull or press count half a set (`volumeShare`): a pull-up is some biceps work, not a curl.
const GYM_MOVEMENT_LOAD: Record<string, Loading> = Object.fromEntries(Object.values(GYM_EXERCISE_BY_ID).map((ex) =>
  [ex.id, { muscles: volumeShares(ex), joints: ex.stress }]))
const SKILL_MOVEMENT_LOAD: Record<string, Loading | null> = Object.fromEntries(
  Object.keys(EXERCISE_BY_ID).map((id) => [id, loadingOfSkill(id)]),
)

export function gymSetLoading(exerciseId: string): Loading | null {
  return GYM_MOVEMENT_LOAD[exerciseId] ?? null
}

function add(into: Credit, credit: Credit, scale = 1) {
  for (const [m, v] of Object.entries(credit) as [Muscle, number][]) into[m] = (into[m] ?? 0) + v * scale
}

/** A planning estimate for muscle work. All attempts still count in the skill log and fatigue model. */
function skillVolumeCredit(set: SetLog): number {
  if (!(set.value > 0) || set.value < set.target / 2) return 0
  const effortCredit = set.light || (set.rpe !== undefined && set.rpe <= 6) ? 0.5 : 1
  return effortCredit * sideCredit(set)
}

// The gym logs one round for both sides. The skill player logs each side separately.
// Older entries without a recorded side keep their original whole-round interpretation.
const sideCredit = (set: SetLog) => EXERCISE_BY_ID[set.exerciseId]?.perSide && set.side ? 0.5 : 1

/** Before adding a missed muscle, look for a week of ongoing training. A
 * whole week without any work restarts this clock for every muscle together. */
export function trainedThroughWeek(sessions: Session[], gymVisits: { at: number; workingSets: number }[], now: number): boolean {
  const earliest = addDays(new Date(now).setHours(0, 0, 0, 0), -14)
  const dates = new Set(gymVisits.filter((visit) => visit.workingSets > 0 && visit.at <= now).map((visit) => visit.at))
  for (const s of sessions) {
    if ((s.endedAt ?? s.startedAt) < earliest || s.startedAt > now) continue
    for (const set of s.sets) {
      const at = performedAt(s, set)
      if (at >= earliest && at <= now && skillVolumeCredit(set) > 0 && skillSetLoading(set.exerciseId, set.section)) dates.add(at)
    }
  }
  let next = now
  for (const at of [...dates].sort((a, b) => b - a)) {
    if (calendarDaysBetween(at, next) > 7) return false
    if (calendarDaysBetween(at, now) >= 7) return true
    next = at
  }
  return false
}

/** Speed and impact sessions have their own records and recovery cost. Only resistance work enters the lifting volume target. */
export function resistanceSetLoading(exerciseId: string): Loading | null {
  const ex = GYM_EXERCISE_BY_ID[exerciseId]
  return ex && !athleticDomain(ex) ? gymSetLoading(exerciseId) : null
}

/** Use the same primary and secondary weights for logged sets and scheduled lifts. */
export function addLiftVolume(total: Credit, exerciseId: string, sets: number, sources?: MuscleSetSources) {
  const loading = resistanceSetLoading(exerciseId)
  if (!loading || sets <= 0) return
  for (const [muscle, factor] of Object.entries(loading.muscles) as [Muscle, number][]) {
    const amount = factor * sets
    total[muscle] = (total[muscle] ?? 0) + amount
    if (sources) {
      const part = factor === 1 ? sources.direct : sources.assisting
      part[muscle] = (part[muscle] ?? 0) + amount
    }
  }
}

function loggedWorkingSet(set: GymSet, startedAt: number, from: number, to: number): boolean {
  const at = set.at ?? startedAt
  return !set.warmup && set.reps > 0 && at >= from && at < to
}

type TargetBand = 'below' | 'within' | 'above' | 'unknown'

function targetBand(value: number | undefined, low: number | undefined, high: number | undefined): TargetBand {
  if (value === undefined || low === undefined || high === undefined) return 'unknown'
  if (value < low) return 'below'
  return value > high ? 'above' : 'within'
}

/** Compare performed resistance sets with the prescription saved on that visit, using the same muscle shares as volume. */
export function gymTargetBreakdown(sessions: GymSession[], muscle: Muscle, from: number, to: number) {
  const count = { below: 0, within: 0, above: 0, unknown: 0 }
  const effort = { ...count }
  let assessedBoth = 0
  let matchedBoth = 0
  for (const session of sessions) {
    if (session.endedAt < from || session.startedAt >= to) continue
    for (const log of session.exercises) {
      const share = resistanceSetLoading(log.exerciseId)?.muscles[muscle]
      if (!share) continue
      for (const set of log.sets) {
        if (!loggedWorkingSet(set, session.startedAt, from, to)) continue
        const target = set.originalTarget ? set.originalTarget.count : log.targetCount
        const plannedRpe = set.originalTarget?.rpe ?? log.targetRpe
        const reps = targetBand(set.reps, target ?? log.repRange?.[0], target ?? log.repRange?.[1])
        const rpe = plannedRpe === undefined ? 'unknown' : targetBand(set.rpe, plannedRpe - 0.5, plannedRpe + 0.5)
        count[reps] += share
        effort[rpe] += share
        if (reps !== 'unknown' && rpe !== 'unknown') assessedBoth += share
        if (reps === 'within' && rpe === 'within') matchedBoth += share
      }
    }
  }
  return { count, effort, assessedBoth, matchedBoth }
}

/** Weekly sets per muscle between `from` and `to` (ms), from gym and skill work alike. */
export function setsPerMuscle(
  skillSessions: Session[],
  gymSessions: GymSession[],
  from: number,
  to: number,
  sources?: MuscleSetSources,
): Credit {
  const out: Credit = {}
  for (const s of skillSessions) {
    if ((s.endedAt ?? s.startedAt) < from || s.startedAt >= to) continue
    for (const set of s.sets) {
      const at = set.at ?? s.startedAt
      if (at < from || at >= to) continue
      const l = skillSetLoading(set.exerciseId, set.section)
      const credit = skillVolumeCredit(set)
      if (l && credit > 0) {
        add(out, l.muscles, credit)
        if (sources) add(sources.skill, l.muscles, credit)
      }
    }
  }
  for (const s of gymSessions) {
    if ((s.endedAt ?? s.startedAt) < from || s.startedAt >= to) continue
    for (const log of s.exercises) {
      const completed = log.sets.filter((set) => loggedWorkingSet(set, s.startedAt, from, to)).length
      addLiftVolume(out, log.exerciseId, completed, sources)
    }
  }
  return out
}

export type VolumeStatus = 'off' | 'under' | 'on' | 'over'

/**
 * Weekly set targets per muscle (CONSENSUS ranges; the dose-response evidence
 * for hypertrophy is MODERATE that more sets help up to roughly 10–20 a week,
 * and silent on exact numbers). The physique goal sets the band; a priority
 * muscle gets about a third more; a muscle switched off gets none. The two
 * sub-targets (upper chest, triceps long head) sit inside their parents'
 * counts, so their own bands are smaller.
 */
export function volumeTarget(muscle: Muscle, prefs: Pick<TrainingPrefs, 'goals' | 'musclesOff' | 'musclesPriority'>): [number, number] {
  if (prefs.musclesOff.includes(muscle)) return [0, 0]
  // An optional accessory has no minimum allocation unless the athlete selects it.
  if (muscle === 'tibialis-anterior') return prefs.musclesPriority.includes(muscle) ? [4, 8] : [0, 8]
  const p = prefs.goals.physique
  let band: [number, number] = p >= 4 ? [12, 20] : p >= 3 ? [10, 16] : p >= 1 ? [8, 12] : [4, 8]
  const sub = MUSCLES.find((m) => m.id === muscle)?.sub
  if (sub) band = [Math.round(band[0] / 2), Math.round(band[1] / 2)]
  if (prefs.musclesPriority.includes(muscle)) band = [Math.round(band[0] * 1.3), Math.round(band[1] * 1.3)]
  return band
}

export function volumeStatus(sets: number, target: [number, number]): VolumeStatus {
  if (target[1] === 0) return 'off'
  if (sets < target[0]) return 'under'
  if (sets > target[1]) return 'over'
  return 'on'
}

const HALF_LIFE_H = 36
const decay = (hours: number) => Math.pow(0.5, Math.max(0, hours) / HALF_LIFE_H)
const effort = (rpe?: number) => (rpe === undefined ? 1 : Math.min(1.25, Math.max(0.6, rpe / 8)))

export interface Fatigue {
  muscles: Credit
}

export const SPORT_UPPER_MUSCLES: Record<'push' | 'pull', Muscle[]> = {
  push: ['chest', 'front-delts', 'triceps'],
  pull: ['lats', 'upper-back', 'biceps', 'forearms'],
}

export function sportLoading(areas: SportLoadAreas): Credit {
  const result: Credit = {}
  if (areas.legs) Object.assign(result, { quads: 1, hamstrings: 1, glutes: 1, calves: 1 })
  if (areas.upperPush) for (const m of SPORT_UPPER_MUSCLES.push) result[m] = 1
  if (areas.upperPull) for (const m of SPORT_UPPER_MUSCLES.pull) result[m] = 1
  return result
}

/**
 * Recent load per muscle, decaying with a 36-hour half-life — a planning
 * convention, not a physiological measurement. It ranks what is freshest; it
 * never claims a muscle is "recovered". (Joint and whole-body totals were once
 * computed beside it and never read: what joints share is decided by the
 * straight-arm family rule — `familyEvents` — not by a number nothing used.)
 */
export function fatigueAt(state: Pick<AppState, 'sessions' | 'gym'>, now: number): Fatigue {
  const out: Fatigue = { muscles: {} }
  const horizon = now - 5 * 86_400_000
  for (const s of state.sessions) {
    if ((s.endedAt ?? s.startedAt) < horizon || s.startedAt > now) continue
    for (const set of s.sets) {
      const at = performedAt(s, set)
      if (at < horizon || at > now) continue
      const l = skillSetLoading(set.exerciseId, set.section)
      if (l) add(out.muscles, l.muscles, decay((now - at) / 3_600_000) * effort(set.rpe ?? s.rpe) * sideCredit(set))
    }
  }
  for (const s of state.gym?.sessions ?? []) {
    if (s.endedAt < horizon || s.startedAt > now) continue
    for (const log of s.exercises) {
      const l = gymSetLoading(log.exerciseId)
      if (!l) continue
      for (const set of log.sets) {
        if (set.warmup || !(set.reps > 0)) continue
        const at = performedAt(s, set)
        if (at < horizon || at > now) continue
        add(out.muscles, l.muscles, decay((now - at) / 3_600_000) * effort(set.rpe))
      }
    }
  }
  // Logged activities and the regular sport week alike (a log of the same kind replaces that day's usual session).
  for (const a of sportBetween(state.gym, horizon, now + 1)) {
    add(out.muscles, sportLoading(a), decay((now - a.at) / 3_600_000) * activityLoad(a))
  }
  return out
}

/** An outside activity as an equivalent number of hard sets: minutes × effort. */
export function activityLoad(a: Pick<OutsideActivity, 'minutes' | 'rpe' | 'kind'>): number {
  const sprintFactor = a.kind === 'sprint' || a.kind === 'game' ? 1.5 : 1
  return (a.minutes / 10) * (a.rpe / 7) * sprintFactor
}

/** When each straight-arm family last accumulated three substantive hold sets. */
export function lastHardStraightArm(sessions: Session[], now: number): { push?: number; pull?: number } {
  const out: { push?: number; pull?: number } = {}
  const visits = skillFamilyVisits(sessions, now)
  for (const family of FAMILIES) {
    for (const visit of visits[family].values()) {
      if (visit.holds >= 3 && visit.at > (out[family] ?? 0)) out[family] = visit.at
    }
  }
  return out
}

/** Gym movements that count toward each straight-arm family's shared recovery. */
const FAMILY_PATTERNS: Record<'push' | 'pull', ReadonlySet<Pattern>> = {
  push: new Set<Pattern>(['horizontal-press', 'incline-press', 'vertical-press', 'dip']),
  pull: new Set<Pattern>(['vertical-pull', 'horizontal-pull', 'straight-arm-pull']),
}

const FAMILIES = ['push', 'pull'] as const
type Family = typeof FAMILIES[number]
interface FamilyDose { at: number; sets: number; holds: number }
const familyDays = () => ({ push: new Map<number, FamilyDose>(), pull: new Map<number, FamilyDose>() })

/**
 * Each day's recovery clock starts with that family's visit. On the opening date
 * that is the workout start; after a midnight or a resumed draft it is the first
 * relevant set. A later separate visit adds its sets and moves the clock forward.
 */
function collectFamilyVisit(
  days: ReturnType<typeof familyDays>, opened: number,
  collect: (record: (family: Family, at: number, hold?: boolean) => void) => void,
) {
  const midnight = new Date(opened)
  const openingDay = midnight.setHours(0, 0, 0, 0)
  const nextDay = midnight.setDate(midnight.getDate() + 1)
  const visit = familyDays()
  collect((family, at, hold = false) => {
    const date = at < nextDay ? openingDay : new Date(at).setHours(0, 0, 0, 0)
    const start = date === openingDay ? opened : at
    const prior = visit[family].get(date)
    if (prior) {
      prior.at = Math.min(prior.at, start)
      prior.sets++
      if (hold) prior.holds++
    } else visit[family].set(date, { at: start, sets: 1, holds: Number(hold) })
  })
  for (const family of FAMILIES) for (const [date, dose] of visit[family]) {
    const prior = days[family].get(date)
    if (prior) {
      prior.at = Math.max(prior.at, dose.at)
      prior.sets += dose.sets
      prior.holds += dose.holds
    } else days[family].set(date, dose)
  }
}

function skillFamilyVisits(sessions: Session[], now: number) {
  const days = familyDays()
  for (const s of sessions) {
    if (s.startedAt > now) continue
    collectFamilyVisit(days, s.startedAt, (record) => {
      for (const set of s.sets) {
        const family = restFamilyOf(set)
        if (!family) continue
        const at = performedAt(s, set)
        if (at > now) continue
        // Outside practice can be saved one set at a time. An explicitly easy
        // rehearsal still enters fatigue and volume but does not start a hard-day clock.
        if (s.workoutName === 'Quick Log' && (!(set.value > 0) || set.light || (set.rpe ?? s.rpe ?? 7) <= 6)) continue
        record(family, at, Boolean(skillSetLoading(set.exerciseId, set.section)?.straightArm))
      }
    })
  }
  return days
}

export function gymFamilyVisits(sessions: GymSession[], now: number) {
  const days = familyDays()
  for (const s of sessions) {
    if (s.startedAt > now) continue
    collectFamilyVisit(days, s.startedAt, (record) => {
      for (const log of s.exercises) {
        const pattern = GYM_EXERCISE_BY_ID[log.exerciseId]?.pattern
        const family = pattern && FAMILIES.find((f) => FAMILY_PATTERNS[f].has(pattern))
        if (!family) continue
        for (const set of log.sets) {
          if (set.warmup || !(set.reps > 0)) continue
          const at = performedAt(s, set)
          if (at <= now) record(family, at)
        }
      }
    })
  }
  return days
}

/**
 * Working sets of one family's movements that make a gym session a hard
 * session of that family: the planner's `HARD_SETS` line (a muscle worked hard
 * that day) — a planning line, not a measured one.
 */
export const HARD_GYM_FAMILY_SETS = 4

/**
 * Muscles that every pressing movement (`FAMILY_PATTERNS.push`) has among its
 * prime movers — each press, dip and shoulder press leans on the front delts or
 * the triceps. A gym day built with them spared (`buildGymSession`'s `spare`)
 * keeps the one press it is named for at two sets and leaves every other
 * pressing movement out, so it stays under `HARD_GYM_FAMILY_SETS` and is never
 * a hard pressing session: the planner's light pressing beside push-family
 * skill days. Chest flies and lateral raises are not pressing and stay.
 */
export const LIGHT_PRESS_SPARE: readonly Muscle[] = ['front-delts', 'triceps']

/** A gym session's working sets of each family's movements, as `familyEvents` counts them. */
export function familyWorkingSets(exercises: readonly { exerciseId: string; sets: readonly { warmup?: boolean; reps: number; at?: number }[] }[], before = Infinity): Record<'push' | 'pull', number> {
  const count = { push: 0, pull: 0 }
  for (const log of exercises) {
    const pattern = GYM_EXERCISE_BY_ID[log.exerciseId]?.pattern
    if (!pattern) continue
    const working = log.sets.filter((x) => !x.warmup && x.reps > 0 && (x.at ?? 0) <= before).length
    for (const f of ['push', 'pull'] as const) if (FAMILY_PATTERNS[f].has(pattern)) count[f] += working
  }
  return count
}

/** The presses a push day is named for: a gym session with a working set of one has pressed (the weekly pressing rule). */
const CHEST_PRESS_PATTERNS: ReadonlySet<Pattern> = new Set<Pattern>(['horizontal-press', 'incline-press'])

/** Whether a logged gym session pressed: a working set of a bench or incline press. */
export function pressedIn(session: Pick<GymSession, 'exercises'>, keep?: (set: GymSet) => boolean): boolean {
  return session.exercises.some((log) => CHEST_PRESS_PATTERNS.has(GYM_EXERCISE_BY_ID[log.exerciseId]?.pattern as Pattern) &&
    log.sets.some((set) => !set.warmup && set.reps > 0 && (!keep || keep(set))))
}

/** A hard session of a straight-arm family, logged: skill work or the gym. */
export interface FamilyEvent {
  at: number
  /** A gym session (heavy pressing or pulling) rather than skill work. */
  gym: boolean
  /** A skill session that reached the count only with its handstand push-ups (`HARD_PRESSES`), not with holds. */
  press?: true
}

/**
 * Every logged hard session of each straight-arm family up to `now`: skill
 * sessions with three or more main sets of the family — straight-arm holds,
 * and for the push family the handstand's hard presses (`restFamilyOf`) — and
 * gym sessions with `HARD_GYM_FAMILY_SETS` or more working sets of pressing
 * (push) or pulling (pull). Planche, handstand push-ups and presses load the
 * same front delts, wrists and elbows, and the front lever and rows or
 * pull-ups the same lats and elbows, so the rest rule spaces them together
 * (CONSENSUS; the shared joints are INFERENCE from the positions).
 */
export function familyEvents(state: Pick<AppState, 'sessions' | 'gym'>, now: number): Record<'push' | 'pull', FamilyEvent[]> {
  const out: Record<'push' | 'pull', FamilyEvent[]> = { push: [], pull: [] }
  const skills = skillFamilyVisits(state.sessions, now)
  const gym = gymFamilyVisits(state.gym?.sessions ?? [], now)
  for (const f of FAMILIES) {
    for (const dose of skills[f].values()) {
      if (dose.sets >= 3) out[f].push({ at: dose.at, gym: false, ...(dose.holds < 3 ? { press: true } : {}) })
    }
    for (const dose of gym[f].values()) {
      if (dose.sets >= HARD_GYM_FAMILY_SETS) out[f].push({ at: dose.at, gym: true })
    }
    out[f].sort((a, b) => a.at - b.at)
  }
  return out
}

/** The dominant gym emphasis from the goal weights. */
export function emphasisFor(goals: GoalWeights): {
  compound: 'strength' | 'muscle' | 'endurance'
  isolation: 'muscle' | 'endurance'
  power: boolean
} {
  const compound = goals.endurance > Math.max(goals.strength, goals.physique) ? 'endurance' : goals.strength > goals.physique ? 'strength' : 'muscle'
  return { compound, isolation: goals.endurance > goals.physique ? 'endurance' : 'muscle', power: goals.power >= 3 }
}

/**
 * When each muscle was last trained — a working gym set (primary or
 * secondary) or a skill set that loads it. Absent means never in the history.
 */
export function lastTrainedAt(state: Pick<AppState, 'sessions' | 'gym'>, now: number, forCatchUp = false): Partial<Record<Muscle, number>> {
  const out: Partial<Record<Muscle, number>> = {}
  const mark = (credit: Credit, at: number) => {
    for (const m of Object.keys(credit) as Muscle[]) if (at <= now && (out[m] ?? 0) < at) out[m] = at
  }
  for (const s of state.sessions) {
    if (s.startedAt > now) continue
    for (const set of s.sets) {
      const l = skillSetLoading(set.exerciseId, set.section)
      if (l && skillVolumeCredit(set) > 0) mark(l.muscles, set.at ?? s.startedAt)
    }
  }
  for (const s of state.gym?.sessions ?? []) {
    if (s.startedAt > now) continue
    for (const log of s.exercises) {
      const l = gymSetLoading(log.exerciseId)
      if (!l) continue
      const muscles = forCatchUp ? Object.fromEntries(catchUpMuscles(GYM_EXERCISE_BY_ID[log.exerciseId]).map((m) => [m, 1])) : l.muscles
      for (const set of log.sets) if (!set.warmup && set.reps > 0) mark(muscles, set.at ?? s.startedAt)
    }
  }
  return out
}

import type { Muscle, Pattern } from '../../data/gym/catalog'
import { GYM_EXERCISE_BY_ID, type GymExercise } from '../../data/gym/exercises'
import { addDays } from '../time'
import type { GymSession } from './types'

export const FOCUS_LABEL = {
  full: 'Full body', upper: 'Upper body', lower: 'Lower body', push: 'Push', pull: 'Pull', athletic: 'Speed & power',
} as const
export type GymFocus = keyof typeof FOCUS_LABEL
type Family = 'push' | 'pull' | 'lower'

/** Movement slots in workout order. A row and a vertical pull have distinct jobs, even with the same main muscles. */
const movementSlots: Record<GymFocus, Pattern[][]> = {
  full: [
    ['squat', 'lunge'], ['horizontal-press', 'incline-press', 'dip'], ['vertical-pull'], ['horizontal-pull'], ['hinge'],
    ['lateral-raise'], ['triceps', 'biceps'], ['core-flexion', 'core-anti-rotation'],
  ],
  upper: [
    ['incline-press', 'horizontal-press'], ['vertical-pull'], ['horizontal-pull'], ['vertical-press'],
    ['lateral-raise'], ['triceps'], ['biceps'], ['rear-delt'],
  ],
  lower: [['squat'], ['hinge'], ['lunge'], ['knee-flexion'], ['knee-extension'], ['calf'], ['core-flexion', 'core-anti-rotation']],
  push: [['horizontal-press', 'incline-press'], ['vertical-press'], ['lateral-raise'], ['triceps'], ['incline-press', 'dip'], ['chest-fly']],
  pull: [['vertical-pull'], ['horizontal-pull'], ['biceps'], ['straight-arm-pull'], ['rear-delt'], ['core-flexion']],
  athletic: [['drill'], ['jump'], ['sprint'], ['throw'], ['squat', 'hinge']],
}

export function splitCoverage(focus: GymFocus): readonly (readonly Pattern[])[] {
  return movementSlots[focus]
}

/** Direct elbow extension with the long head listed as a target. Pressing and pullovers have separate jobs. */
export function isLongHeadExtension(ex: Pick<GymExercise, 'pattern' | 'primary' | 'compound'>): boolean {
  return ex.pattern === 'triceps' && !ex.compound && ex.primary.includes('triceps-long')
}

function directWorkDue(sessions: readonly GymSession[], now: number, matches: (ex: GymExercise) => boolean, days = 7): boolean {
  const since = addDays(new Date(now).setHours(0, 0, 0, 0), 1 - days)
  return !sessions.some((session) => session.startedAt <= now && session.endedAt >= since && session.exercises.some((row) => {
    const ex = GYM_EXERCISE_BY_ID[row.exerciseId]
    return ex && matches(ex) && row.sets.some((set) => !set.warmup && set.reps > 0 &&
      (set.at ?? session.startedAt) >= since && (set.at ?? session.startedAt) <= now)
  }))
}

export const longHeadWorkDue = (sessions: readonly GymSession[], now: number) => directWorkDue(sessions, now, isLongHeadExtension)
export const curlWorkDue = (sessions: readonly GymSession[], now: number) => directWorkDue(sessions, now, (ex) => ex.pattern === 'biceps')

/** A capped split can repeat direct arm work after the two protected calendar days used for recovery. */
export const directArmRested = (sessions: readonly GymSession[], now: number, muscle: 'biceps' | 'triceps') =>
  directWorkDue(sessions, now, (ex) => !ex.compound && ex.pattern === muscle, 2)

const core = ['abs', 'obliques', 'hip-flexors'] as const
const splitMuscles = {
  push: new Set<Muscle>(['chest', 'chest-upper', 'front-delts', 'side-delts', 'triceps', 'triceps-long', ...core]),
  pull: new Set<Muscle>(['lats', 'upper-back', 'traps', 'rear-delts', 'biceps', 'forearms', ...core]),
}

export function muscleFitsGymFocus(focus: GymFocus, muscle: Muscle): boolean {
  return (focus !== 'push' && focus !== 'pull') || splitMuscles[focus].has(muscle)
}

const families: Partial<Record<Pattern, Family>> = {
  'horizontal-press': 'push', 'incline-press': 'push', 'vertical-press': 'push', dip: 'push', 'chest-fly': 'push',
  'lateral-raise': 'push', 'front-raise': 'push', triceps: 'push',
  'horizontal-pull': 'pull', 'vertical-pull': 'pull', 'straight-arm-pull': 'pull', 'rear-delt': 'pull', biceps: 'pull', wrist: 'pull', shrug: 'pull',
  squat: 'lower', lunge: 'lower', hinge: 'lower', 'knee-extension': 'lower', 'knee-flexion': 'lower',
  calf: 'lower', dorsiflexion: 'lower', adduction: 'lower', abduction: 'lower', jump: 'lower', sprint: 'lower', drill: 'lower',
}

function exerciseFamily(ex: Pick<GymExercise, 'pattern' | 'primary'>): Family | undefined {
  return ex.pattern === 'throw' && ex.primary.includes('chest') ? 'push' : families[ex.pattern]
}

export function lowerBodyMovement(ex: Pick<GymExercise, 'pattern' | 'primary'>): boolean {
  return exerciseFamily(ex) === 'lower'
}

/** Membership in a split's normal exercise list. Free-weight pullovers can train the chest as well as the lats,
 * so they belong to Upper and Full. A separately labelled catch-up can use a movement outside this list. */
export function fitsGymFocus(focus: GymFocus, ex: Pick<GymExercise, 'pattern' | 'primary' | 'explosive'> & Partial<Pick<GymExercise, 'secondary'>>): boolean {
  if (focus === 'full') return true
  if (focus === 'athletic') return Boolean(ex.explosive || ['carry', 'jump', 'throw', 'drill', 'sprint', 'squat', 'hinge'].includes(ex.pattern))
  if ((focus === 'push' || focus === 'pull') && !ex.primary.every((m) => splitMuscles[focus].has(m))) return false
  if (ex.pattern === 'core-flexion' || ex.pattern === 'core-anti-rotation') return true
  if (focus === 'pull' && ex.secondary?.some((m) => m === 'chest' || m === 'chest-upper')) return false
  const family = exerciseFamily(ex)
  return focus === 'upper' ? family === 'pull' || family === 'push' : family === focus
}

export function focusFromName(name: string): GymFocus | undefined {
  return (Object.keys(FOCUS_LABEL) as GymFocus[]).find((f) => FOCUS_LABEL[f].toLowerCase() === name.trim().toLowerCase())
}

type ExerciseSets = { exerciseId: string; sets: number }

/** Read the actual split, including short workouts and custom names. A lone set is too little to assign a day. */
export function trainedFocus(rows: readonly ExerciseSets[]): GymFocus | null {
  const sets = { push: 0, pull: 0, lower: 0 }
  for (const row of rows) {
    const ex = GYM_EXERCISE_BY_ID[row.exerciseId]
    const family = ex && exerciseFamily(ex)
    if (family) sets[family] += row.sets
  }
  const total = sets.push + sets.pull + sets.lower
  if (total < 2) return null
  for (const family of ['push', 'pull', 'lower'] as const) {
    if (sets[family] * 3 >= total * 2) return family
  }
  return sets.lower ? 'full' : 'upper'
}

export function loggedFocus(sessions: readonly GymSession[], from: number, to: number): GymFocus | null {
  const rows: ExerciseSets[] = []
  for (const session of sessions) {
    if (session.startedAt >= to || session.endedAt < from) continue
    for (const ex of session.exercises) {
      const sets = ex.sets.filter((s) => !s.warmup && s.reps > 0 && (s.at ?? session.startedAt) >= from && (s.at ?? session.startedAt) < to).length
      if (sets) rows.push({ exerciseId: ex.exerciseId, sets })
    }
  }
  return trainedFocus(rows)
}


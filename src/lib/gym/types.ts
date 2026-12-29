import type { GymEquipmentId, Joint, Muscle, Unit } from '../../data/gym/catalog'
import type { LocationEquipment } from '../../data/gym/exercises'
import type { OverdueMuscle } from './catchUp'

/** A named place to train, with what is there. */
export interface GymLocation {
  id: string
  name: string
  /** The unit loads are entered and shown in here, unless a piece of equipment says otherwise. */
  unit: Unit
  equipment: LocationEquipment[]
  /**
   * Per-equipment detail: its own unit (a kg gym with lb dumbbells), its top
   * weight (dumbbells run out), and its smallest step — all in kg.
   */
  gear?: Partial<Record<GymEquipmentId, { unit?: Unit; minKg?: number; maxKg?: number; stepKg?: number }>>
  /** Exercises that are hard to do here (always busy, awkward machine): offered last. */
  hardHere?: string[]
  /**
   * When each exercise's hard-here mark was last set or cleared (a cleared one
   * keeps its time, so the removal survives a merge). Absent on a save from
   * before per-mark times: the place's own `updatedAt` stands in.
   */
  hardHereAt?: Record<string, number>
  updatedAt: number
}

/**
 * How much the athlete likes a movement, which sets how often the planner picks it among comparable ones (`rotation.ts`):
 * love most often, like often, fine sometimes, dislike rarely, avoid never. An accessory slot tries a movement never done
 * now and then; the day's main lifts keep their single pick.
 */
export type Rating = 'love' | 'like' | 'fine' | 'dislike' | 'avoid'
/** A slower way of doing the same reps, prescribed at the heaviest weight a place has: a 3-second lowering, then a pause as well. */
export type Technique = 'tempo' | 'pause'

/** Targets in effect for a finished set before a later check-in changed the rest of that lift. */
export interface OriginalSetTarget {
  rpe: number
  count?: number
}

export interface GymSet {
  /**
   * Load in kg — the canonical unit, whatever was typed. Absent for a
   * bodyweight set. On an assisted machine, zero is confirmed no assistance
   * and an absent value means the help was never recorded. On a sled, zero
   * means no added plates, independent of the sled's own weight.
   */
  kg?: number
  reps: number
  /** New timed carries record their unit. Earlier carry logs counted reps. */
  measure?: 'seconds'
  /** Athlete-reported effort on a 1–10 scale. Half steps are allowed. */
  rpe?: number
  originalTarget?: OriginalSetTarget
  /** The unit it was entered in, for showing it back the same way. */
  unit?: Unit
  warmup?: boolean
  at: number
  /** Most recent correction. Earlier saves used only this clock for load and reps. */
  editedAt?: number
  /** The edit time of each corrected field, including a cleared load or effort. */
  fieldTimes?: Partial<Record<'kg' | 'reps' | 'rpe' | 'warmup', number>>
}

export interface GymSetCorrection {
  kg?: number | null
  reps?: number
  rpe?: number | null
  warmup?: boolean
}

export interface GymExerciseLog {
  exerciseId: string
  /** Keeps repeated blocks distinct when resuming a partially logged custom session. */
  routineBlock?: number
  sets: GymSet[]
  /** Working sets prescribed on this visit. Older completed sessions may omit it. */
  plannedWorkingSets?: number
  /** What it replaced on the day ("this machine is taken"). */
  swappedFrom?: string
  /**
   * A temporarily busy station does not express a preference against the original lift, and neither does a lift taken
   * up because the original outgrew the heaviest weight here (`outgrown`): its history stays linked through `swappedFrom`.
   */
  swapReason?: 'equipment' | 'outgrown'
  /** The slower way of doing the reps it was prescribed with, at the heaviest weight here. */
  technique?: Technique
  /** The rep range and effort it was programmed with. */
  repRange?: [number, number]
  targetRpe?: number
  /** An individual count shown in place of the general range on this visit. */
  targetCount?: number
  note?: string
}

/** Values shown for a set while logging or continuing an unfinished lift. */
export interface GymSetEntry {
  reps: number
  /** In the exercise's display unit at this location. */
  load?: number
  warmup?: boolean
  /** Manually entered fields take precedence over prefills from earlier sets. */
  repsEdited?: true
  loadEdited?: true
}

export interface RemainingLift {
  exerciseId: string
  routineBlock?: number
  finisherOf?: string
  catchUp?: OverdueMuscle
  measure?: 'seconds'
  pairedWith?: string
  repRange: [number, number]
  targetRpe: number
  restSec: number
  unit: Unit
  sets: GymSetEntry[]
  swappedFrom?: string
  swapReason?: 'equipment' | 'outgrown'
  trialReps?: number
  variationTrial?: { id: string; reps: number }
  /** An individual working target, in this lift's own unit, retained across a saved interruption. */
  countTarget?: { count: number; toMoveUp?: true; why: string }
  rackTarget?: {
    kind: 'at-minimum-weight' | 'at-top-weight'; reps?: number; why: string; chooseAlternative?: boolean
    technique?: Technique; alternative?: { exerciseId: string; kg?: number }
  }
  easierId?: string
}

export interface GymRemainder {
  items: RemainingLift[]
  /** Absolute end time of the active rest when this partial was saved. */
  rest?: { until: number; total: number; nextExerciseId?: string }
  unavailableEquipment?: LocationEquipment[]
  avoidJoints?: Joint[]
  musclesOff?: Muscle[]
  volumeFactor?: number
  goals?: GoalWeights
}

export interface GymRoutine {
  id: string
  name: string
  focus: import('./focus').GymFocus
  anchors: string[]
  /** Total time available for the visit, including any skill opener. */
  defaultMinutes?: number
  updatedAt: number
}

export interface GymSession {
  id: string
  /** Calisthenics session this gym block completed, even across a pause or a reload. */
  openerSessionId?: string
  /** Time between saving the unfinished workout and explicitly resuming it. */
  pausedMs?: number
  locationId: string
  startedAt: number
  endedAt: number
  name: string
  exercises: GymExerciseLog[]
  routine?: GymRoutine
  notes?: string
  completion?: 'full' | 'partial'
  /** The unlogged prescription, kept separately from completed sets. */
  remaining?: GymRemainder
  updatedAt?: number
}

export interface GymState {
  locations: GymLocation[]
  routines?: GymRoutine[]
  deletedRoutineIds?: string[]
  activeLocationId?: string
  sessions: GymSession[]
  /** Tombstones, so a deletion on one tab is not undone by another's merge. */
  deletedSessionIds?: string[]
  deletedLocationIds?: string[]
  /** love / fine / avoid, per exercise. */
  ratings: Record<string, Rating>
  /** Exercise → the location the athlete prefers to do it at. */
  favoriteAt: Record<string, string>
  /**
   * When each rating / favourite was last set or cleared, per exercise, so two
   * tabs merge them key by key and a removal survives. Absent on older saves:
   * `prefsUpdatedAt` stands in for any mark without a time.
   */
  ratingAtTime?: Record<string, number>
  favoriteAtTime?: Record<string, number>
  prefsUpdatedAt?: number
  /** Goals, muscles and schedule the planner reads. Absent until set. */
  prefs?: TrainingPrefs
  /** Sports and activities outside the app, counted toward fatigue. */
  activities?: OutsideActivity[]
  /** One-off changes to a recurring sport. A restored entry keeps its timestamp across devices. */
  sportChanges?: SportDateChange[]
  deletedActivityIds?: string[]
}

/** How much each goal matters to the athlete, 0 (not at all) to 5 (most). */
export interface GoalWeights {
  strength: number
  power: number
  physique: number
  skills: number
  endurance: number
}

/** "Advanced tuck planche by Dec 31." */
export interface SkillGoal {
  id: string
  skill: import('../../types').SkillId
  stepId: import('../../types').StepId
  /** Local calendar date, YYYY-MM-DD. */
  by: string
}

/** The planner's inputs the athlete sets (Phase 3 of Fitness Lab). */
export interface TrainingPrefs {
  goals: GoalWeights
  skillGoals: SkillGoal[]
  /** Muscles the gym should not train ("no legs — I sprint"). */
  musclesOff: import('../../data/gym/catalog').Muscle[]
  /** Lagging muscles that get extra weekly sets. */
  musclesPriority: import('../../data/gym/catalog').Muscle[]
  /** A set the athlete reports from before logging here. It provides a starting dose, never a workout or record. */
  pullupStartingSet?: { at: number; reps: number }
  /** Minutes available on each weekday, Sunday first; 0 = a rest day. */
  minutesByDay: number[]
  /** Index 0 is Sunday. An empty entry lets the planner use the usual place. */
  placeByDay?: (string | null)[]
  /** A single calendar date the athlete chose for lifting from the weekly comparison. */
  extraGymDate?: string
  /** Weekdays the athlete wants to keep for lifting when training is possible, Sunday first. */
  gymWeekdays?: number[]
  /** Preferred split for a reserved lifting weekday, Sunday first. */
  focusByDay?: (import('./focus').GymFocus | null)[]
  /** Athlete chose a shorter skill block on combined lifting days. */
  shortSkillOpeners?: true
  /** Hours between hard straight-arm sessions of the same family. */
  straightArmRestHours: number
  /** Use elapsed hours for recovery, including across midnight and clock changes. */
  exactRestHours?: true
  /**
   * In season, the sport comes first: gym volume is kept lower (the weights
   * stay, the sets drop) and legs are kept fresh around games. Absent = off-season.
   */
  season?: 'off' | 'in'
  /**
   * The athlete's regular sport week ("practice Tuesday and Thursday, a game
   * on Saturday"), entered once. The planner reads each slot like a logged
   * activity on that day; a log on the same day replaces it. Absent = none.
   */
  sportSchedule?: SportSlot[]
  /**
   * When each field above was last changed, by field name, so two tabs merge
   * them one by one: tab A's goals survive tab B's new schedule. Absent on
   * older saves: `updatedAt` stands in for any field without a time.
   */
  fieldTimes?: Record<string, number>
  updatedAt: number
}

/** One regular sport session in the week. At most one per weekday. */
export interface SportLoadAreas {
  legs: boolean
  upperPush?: boolean
  upperPull?: boolean
}

export interface SportSlot extends SportLoadAreas {
  /** 0 = Sunday … 6 = Saturday, like `minutesByDay`. */
  weekday: number
  kind: ActivityKind
  minutes: number
  /** How hard it usually is, 1–10. */
  rpe: number
  /** Local start hour, 0–23. Absent = 17:00. */
  hour?: number
}

export type SportDateEdit = { day: string; slot: SportSlot } & (
  { status: 'moved'; start: string } | { status: 'skipped' | 'restored' }
)
export type SportDateChange = SportDateEdit & { updatedAt: number }

export type ActivityKind = 'sprint' | 'practice' | 'game' | 'pe' | 'run' | 'climb' | 'other'

/** Training that happens outside the app — a sport, a run, PE — counted toward fatigue. */
export interface OutsideActivity extends SportLoadAreas {
  id: string
  at: number
  kind: ActivityKind
  minutes: number
  /** How hard it was, 1–10. */
  rpe: number
  note?: string
  updatedAt: number
}

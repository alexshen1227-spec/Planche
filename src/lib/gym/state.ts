import { GYM_EQUIPMENT_BY_ID, type GymEquipmentId, type Unit } from '../../data/gym/catalog'
import { GYM_EXERCISE_BY_ID, type LocationEquipment } from '../../data/gym/exercises'
import { EQUIPMENT_OPTIONS } from '../../data/equipment'
import type { EquipmentId } from '../../types'
import { MUSCLES, type Joint, type Muscle } from '../../data/gym/catalog'
import { SKILL_IDS, type SkillId, type StepId } from '../../types'
import { STEP_BY_ID } from '../../data/progressions'
import { SPORT_KINDS, sportStart } from '../plan/sport'
import { stableJson } from '../stableJson'
import { isBackoffFor, LEG_VARIATIONS, preparesFor } from './bodyweightSteps'
import { recordsZeroLoad, usesBandResistance } from './units'
import { correctGymSet, mergeSetCorrections, readSetFieldTimes } from './setCorrections'
import type { GymSetCorrection } from './types'
import { FOCUS_LABEL, type GymFocus } from './focus'
import { readRoutine, routineLibrary } from './routines'
import { canPairExercises, partnerIndex } from './pairedSets'
import type {
  ActivityKind,
  GymExerciseLog,
  GymLocation,
  GymRemainder,
  GymRoutine,
  GymSession,
  GymSet,
  GymState,
  OutsideActivity,
  Rating,
  RemainingLift,
  SkillGoal,
  SportDateChange,
  SportDateEdit,
  SportSlot,
  TrainingPrefs,
} from './types'

const MAX_TOMBSTONES = 500
const KIT = new Set<string>(EQUIPMENT_OPTIONS.map((o) => o.id))
const isEquipment = (v: unknown): v is LocationEquipment =>
  typeof v === 'string' && (KIT.has(v) || v in GYM_EQUIPMENT_BY_ID)
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
const isUnit = (v: unknown): v is Unit => v === 'kg' || v === 'lb'
const RATINGS: Rating[] = ['love', 'like', 'fine', 'dislike', 'avoid']

const MUSCLE_IDS = new Set<string>(MUSCLES.map((m) => m.id))
const ACTIVITY_KINDS = SPORT_KINDS.map((k) => k.id)
const clamp = (v: unknown, lo: number, hi: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback

/** What an athlete who has set nothing gets: balanced goals, 45 minutes most days. */
export function defaultPrefs(now = Date.now()): TrainingPrefs {
  return {
    goals: { strength: 3, power: 2, physique: 3, skills: 4, endurance: 1 },
    skillGoals: [],
    musclesOff: [],
    musclesPriority: [],
    minutesByDay: [60, 45, 0, 45, 0, 45, 60],
    straightArmRestHours: 48,
    updatedAt: now,
  }
}

export function sanitizePrefs(raw: unknown): TrainingPrefs | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const r = raw as Record<string, unknown>
  const g = (typeof r.goals === 'object' && r.goals !== null ? r.goals : {}) as Record<string, unknown>
  const base = defaultPrefs(1)
  const muscles = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.filter((m): m is Muscle => typeof m === 'string' && MUSCLE_IDS.has(m)))] : []
  const skillGoals: SkillGoal[] = Array.isArray(r.skillGoals)
    ? r.skillGoals.flatMap((sg): SkillGoal[] => {
        if (typeof sg !== 'object' || sg === null) return []
        const v = sg as Record<string, unknown>
        const step = typeof v.stepId === 'string' ? STEP_BY_ID[v.stepId as StepId] : undefined
        if (!step || typeof v.by !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.by)) return []
        if (!SKILL_IDS.includes(step.skill as SkillId)) return []
        return [{ id: typeof v.id === 'string' && v.id ? v.id : `goal-${step.id}`, skill: step.skill, stepId: step.id, by: v.by }]
      })
    : []
  const sportSchedule = sanitizeSportSchedule(r.sportSchedule)
  const fieldTimes = sanitizeFieldTimes(r.fieldTimes)
  const startingSet = r.pullupStartingSet as Partial<NonNullable<TrainingPrefs['pullupStartingSet']>> | null
  const minutes = Array.isArray(r.minutesByDay) && r.minutesByDay.length === 7
    ? r.minutesByDay.map((m) => Math.round(clamp(m, 0, 240, 0)))
    : base.minutesByDay
  const places = Array.isArray(r.placeByDay) && r.placeByDay.length === 7
    ? r.placeByDay.map((id) => typeof id === 'string' && id.trim() ? id : null) : []
  const gymWeekdays = Array.isArray(r.gymWeekdays) ? [...new Set(r.gymWeekdays.filter((d): d is number => Number.isInteger(d) && d >= 0 && d < 7))].sort() : []
  const focusByDay = Array.from({ length: 7 }, (_, i) => {
    const f = Array.isArray(r.focusByDay) && gymWeekdays.includes(i) ? r.focusByDay[i] : null
    return typeof f === 'string' && Object.hasOwn(FOCUS_LABEL, f) ? f as GymFocus : null
  })
  return {
    goals: {
      strength: clamp(g.strength, 0, 5, base.goals.strength),
      power: clamp(g.power, 0, 5, base.goals.power),
      physique: clamp(g.physique, 0, 5, base.goals.physique),
      skills: clamp(g.skills, 0, 5, base.goals.skills),
      endurance: clamp(g.endurance, 0, 5, base.goals.endurance),
    },
    skillGoals,
    musclesOff: muscles(r.musclesOff),
    musclesPriority: muscles(r.musclesPriority),
    ...(startingSet && isTime(startingSet.at) && typeof startingSet.reps === 'number' &&
      Number.isInteger(startingSet.reps) && startingSet.reps >= 0 && startingSet.reps <= 100
      ? { pullupStartingSet: { at: startingSet.at, reps: startingSet.reps } } : {}),
    minutesByDay: minutes,
    ...(places.some(Boolean) ? { placeByDay: places } : {}),
    ...(typeof r.extraGymDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.extraGymDate) ? { extraGymDate: r.extraGymDate } : {}),
    ...(gymWeekdays.length ? { gymWeekdays } : {}),
    ...(focusByDay.some(Boolean) ? { focusByDay } : {}),
    ...(r.shortSkillOpeners === true ? { shortSkillOpeners: true as const } : {}),
    straightArmRestHours: Math.round(clamp(r.straightArmRestHours, 24, 96, 48)),
    ...(r.exactRestHours === true ? { exactRestHours: true } : {}),
    ...(r.season === 'in' ? { season: 'in' as const } : {}),
    ...(sportSchedule.length ? { sportSchedule } : {}),
    ...(fieldTimes ? { fieldTimes } : {}),
    updatedAt: isTime(r.updatedAt) ? r.updatedAt : 1,
  }
}

/** Every setting a training-prefs edit can change on its own (all but the stamps). */
const PREF_FIELDS = ['goals', 'skillGoals', 'musclesOff', 'musclesPriority', 'pullupStartingSet', 'minutesByDay', 'placeByDay', 'extraGymDate', 'gymWeekdays', 'focusByDay', 'shortSkillOpeners', 'straightArmRestHours', 'exactRestHours', 'season', 'sportSchedule'] as const

export function setLiftingWeekday(prefs: TrainingPrefs, weekday: number, enabled: boolean): TrainingPrefs {
  const days = new Set(prefs.gymWeekdays)
  if (enabled) days.add(weekday)
  else days.delete(weekday)
  const focusByDay = prefs.focusByDay?.map((focus, i) => i === weekday && !enabled ? null : focus)
  return { ...prefs, gymWeekdays: days.size ? [...days].sort() : undefined, ...(prefs.focusByDay ? { focusByDay: focusByDay?.some(Boolean) ? focusByDay : undefined } : {}) }
}

export function setWeekdayFocus(prefs: TrainingPrefs, weekday: number, focus: GymFocus | null): TrainingPrefs {
  const days = Array.from({ length: 7 }, (_, i) => i === weekday ? focus : prefs.focusByDay?.[i] ?? null)
  return { ...(focus ? setLiftingWeekday(prefs, weekday, true) : prefs), focusByDay: days.some(Boolean) ? days : undefined }
}

function sanitizeFieldTimes(raw: unknown): Record<string, number> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: Record<string, number> = {}
  for (const k of PREF_FIELDS) {
    const t = (raw as Record<string, unknown>)[k]
    if (isTime(t)) out[k] = t
  }
  return Object.keys(out).length ? out : undefined
}

const prefFieldTime = (p: TrainingPrefs, k: string) => p.fieldTimes?.[k] ?? p.updatedAt

/**
 * Two copies of the training prefs, converged field by field: each setting
 * comes from the side that changed it last (a tie keeps `local`).
 */
export function mergePrefs(local: TrainingPrefs | undefined, incoming: TrainingPrefs | undefined): TrainingPrefs | undefined {
  if (!incoming) return local
  if (!local) return incoming
  const out: Record<string, unknown> = {}
  const times: Record<string, number> = {}
  for (const k of PREF_FIELDS) {
    const useIncoming = prefFieldTime(incoming, k) > prefFieldTime(local, k)
    const from = useIncoming ? incoming : local
    const v = (from as unknown as Record<string, unknown>)[k]
    if (v !== undefined) out[k] = v
    times[k] = prefFieldTime(from, k)
  }
  const stamped = Boolean(local.fieldTimes || incoming.fieldTimes)
  return { ...(out as unknown as TrainingPrefs), ...(stamped ? { fieldTimes: times } : {}), updatedAt: Math.max(local.updatedAt, incoming.updatedAt) }
}

/**
 * The regular sport week: one slot per weekday (the first one wins), a weekday
 * outside 0–6 dropped, an unknown kind read as "other" like a logged activity.
 */
function sanitizeSportSchedule(raw: unknown): SportSlot[] {
  if (!Array.isArray(raw)) return []
  const byDay = new Map<number, SportSlot>()
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const v = item as Record<string, unknown>
    const weekday = v.weekday
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6 || byDay.has(weekday)) continue
    const hour = typeof v.hour === 'number' && Number.isInteger(v.hour) && v.hour >= 0 && v.hour <= 23 ? v.hour : undefined
    byDay.set(weekday, {
      weekday,
      kind: ACTIVITY_KINDS.includes(v.kind as ActivityKind) ? (v.kind as ActivityKind) : 'other',
      minutes: Math.round(clamp(v.minutes, 10, 300, 60)),
      rpe: Math.round(clamp(v.rpe, 1, 10, 6)),
      legs: v.legs === true,
      ...(v.upperPush === true ? { upperPush: true } : {}),
      ...(v.upperPull === true ? { upperPull: true } : {}),
      ...(hour !== undefined ? { hour } : {}),
    })
  }
  return [...byDay.values()].sort((a, b) => a.weekday - b.weekday)
}

function readSportChange(raw: unknown): SportDateChange | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const v = raw as Record<string, unknown>
  if (typeof v.day !== 'string' || !isTime(v.updatedAt)) return undefined
  const noon = sportStart(v.day + 'T12:00')
  const slot = sanitizeSportSchedule([v.slot])[0]
  if (noon === undefined || !slot || slot.weekday !== new Date(noon).getDay()) return undefined
  const original = { day: v.day, slot, updatedAt: v.updatedAt }
  if (v.status === 'skipped' || v.status === 'restored') return { ...original, status: v.status }
  if (v.status === 'moved' && typeof v.start === 'string' && sportStart(v.start) !== undefined) return { ...original, status: 'moved', start: v.start }
  return undefined
}

function mergeSportChanges(changes: SportDateChange[]): SportDateChange[] {
  const byDay = new Map<string, SportDateChange>()
  for (const c of changes) {
    const key = c.day + '/' + c.slot.kind
    const old = byDay.get(key)
    if (!old || c.updatedAt > old.updatedAt || (c.updatedAt === old.updatedAt && stableJson(c) > stableJson(old))) byDay.set(key, c)
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day) || a.slot.kind.localeCompare(b.slot.kind))
}

function sanitizeActivity(raw: unknown): OutsideActivity | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id || !isTime(r.at)) return null
  const kind = ACTIVITY_KINDS.includes(r.kind as ActivityKind) ? (r.kind as ActivityKind) : 'other'
  return {
    id: r.id,
    at: r.at,
    kind,
    minutes: Math.round(clamp(r.minutes, 1, 600, 30)),
    rpe: Math.round(clamp(r.rpe, 1, 10, 6)),
    legs: r.legs === true,
    ...(r.upperPush === true ? { upperPush: true } : {}),
    ...(r.upperPull === true ? { upperPull: true } : {}),
    ...(typeof r.note === 'string' && r.note ? { note: r.note.slice(0, 200) } : {}),
    updatedAt: isTime(r.updatedAt) ? r.updatedAt : r.at,
  }
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** The first location, seeded from the calisthenics kit the athlete already listed. */
export function homeLocation(kit: EquipmentId[], unit: Unit = 'kg', now = Date.now()): GymLocation {
  return { id: 'home', name: 'Home', unit, equipment: [...new Set<LocationEquipment>(kit)], updatedAt: now }
}

export function defaultGym(kit: EquipmentId[], unit: Unit = 'kg', now = Date.now()): GymState {
  return { locations: [homeLocation(kit, unit, now)], activeLocationId: 'home', sessions: [], ratings: {}, favoriteAt: {} }
}

export function newLocation(name: string, unit: Unit, equipment: LocationEquipment[] = [], now = Date.now()): GymLocation {
  return { id: newId('loc'), name: name.trim() || 'Gym', unit, equipment, updatedAt: now }
}

export function newGymSessionId(): string {
  return newId('gym')
}

export function newGymRoutineId(): string {
  return newId('routine')
}

/** Per-exercise times: only known exercises, only real times. */
function sanitizeTimes(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (typeof raw === 'object' && raw !== null) {
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
      if (id in GYM_EXERCISE_BY_ID && isTime(v)) out[id] = v
    }
  }
  return out
}

export function sanitizeLocation(raw: unknown): GymLocation | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id) return null
  const gear: GymLocation['gear'] = {}
  if (typeof r.gear === 'object' && r.gear !== null) {
    for (const [id, g] of Object.entries(r.gear as Record<string, unknown>)) {
      if (!(id in GYM_EQUIPMENT_BY_ID) || typeof g !== 'object' || g === null) continue
      const v = g as Record<string, unknown>
      const entry: NonNullable<GymLocation['gear']>[GymEquipmentId] = {}
      if (isUnit(v.unit)) entry.unit = v.unit
      if (typeof v.maxKg === 'number' && v.maxKg > 0 && v.maxKg < 1000) entry.maxKg = v.maxKg
      if (typeof v.minKg === 'number' && v.minKg > 0 && v.minKg < 1000 && (entry.maxKg === undefined || v.minKg <= entry.maxKg)) entry.minKg = v.minKg
      if (typeof v.stepKg === 'number' && v.stepKg > 0 && v.stepKg <= 50) entry.stepKg = v.stepKg
      if (Object.keys(entry).length) gear[id as GymEquipmentId] = entry
    }
  }
  const hardHere = Array.isArray(r.hardHere)
    ? [...new Set(r.hardHere.filter((id): id is string => typeof id === 'string' && id in GYM_EXERCISE_BY_ID))]
    : []
  const hardHereAt = sanitizeTimes(r.hardHereAt)
  const fieldTimes = sanitizeLocationTimes(r.fieldTimes)
  return {
    id: r.id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 40) : 'Gym',
    unit: isUnit(r.unit) ? r.unit : 'kg',
    equipment: Array.isArray(r.equipment) ? [...new Set(r.equipment.filter(isEquipment))] : [],
    ...(Object.keys(gear).length ? { gear } : {}),
    ...(hardHere.length ? { hardHere } : {}),
    ...(Object.keys(hardHereAt).length ? { hardHereAt } : {}),
    ...(fieldTimes ? { fieldTimes } : {}),
    updatedAt: isTime(r.updatedAt) ? r.updatedAt : 1,
  }
}

/**
 * A place's own settings, each stamped when it last changed: two tabs that edit different ones (the unit on one,
 * the equipment on the other) both keep their edit. A save from before these stamps has none, and the place's
 * `updatedAt` stands in for every field.
 */
export const LOCATION_FIELDS = ['name', 'unit', 'equipment', 'gear'] as const
type LocationField = (typeof LOCATION_FIELDS)[number]
export type LocationFieldTimes = Partial<Record<LocationField, number>>
/** A place as stored: `GymLocation` plus the per-setting times. */
export type StampedLocation = GymLocation & { fieldTimes?: LocationFieldTimes }

function sanitizeLocationTimes(raw: unknown): LocationFieldTimes | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: LocationFieldTimes = {}
  for (const k of LOCATION_FIELDS) {
    const t = (raw as Record<string, unknown>)[k]
    if (isTime(t)) out[k] = t
  }
  return Object.keys(out).length ? out : undefined
}

const locationFieldTime = (l: StampedLocation, k: LocationField) => l.fieldTimes?.[k] ?? l.updatedAt

/** The most one set can hold: an hour for a movement counted in seconds, 1000 reps otherwise. */
export function maxCountFor(exerciseId: string | undefined): number {
  return exerciseId !== undefined && GYM_EXERCISE_BY_ID[exerciseId]?.count === 'seconds' ? 3600 : 1000
}

type Lose = (what: string) => void
const noLoss: Lose = () => undefined

/** The gym state as stored: the active place carries the time it was chosen (merged by time). */
export type StampedGym = GymState & { activeLocationAt?: number }

const shownKg = (v: unknown) => (typeof v === 'number' ? String(v) : JSON.stringify(v))

const validTargetCount = (v: unknown, id?: string): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= maxCountFor(id)

function sanitizeSet(raw: unknown, exerciseId?: string, lose: Lose = noLoss, where = 'a set'): GymSet | null {
  if (typeof raw !== 'object' || raw === null) {
    lose(`${where}: not a set, left out`)
    return null
  }
  const r = raw as Record<string, unknown>
  const reps = typeof r.reps === 'number' && Number.isFinite(r.reps) ? Math.round(r.reps) : NaN
  if (!(reps >= 0 && reps <= maxCountFor(exerciseId)) || !isTime(r.at)) {
    lose(`${where}: reps or time unreadable (${JSON.stringify(r.reps)} reps), set left out`)
    return null
  }
  if (typeof r.reps === 'number' && r.reps !== reps) lose(`${where}: ${r.reps} reps rounded to ${reps}`)
  // A load the app cannot believe is kept and reported, never turned into a bodyweight set: that would
  // erase a heavy lift from the athlete's records without a word. Only a load with no meaning at all
  // (negative, not a number) takes the set with it, and says so.
  let kg = r.kg === 0 && exerciseId && recordsZeroLoad(GYM_EXERCISE_BY_ID[exerciseId]) ? 0 : undefined
  if (r.kg !== undefined && r.kg !== null && r.kg !== 0) {
    if (typeof r.kg === 'number' && Number.isFinite(r.kg) && r.kg > 0) {
      kg = r.kg
      if (r.kg >= 1000) lose(`${where}: a load of ${shownKg(r.kg)} kg is not believable; kept as it was saved`)
    } else {
      lose(`${where}: the load ${shownKg(r.kg)} cannot be read, so the set was left out`)
      return null
    }
  }
  const rpe = typeof r.rpe === 'number' && r.rpe >= 1 && r.rpe <= 10 ? Math.round(r.rpe * 2) / 2 : undefined
  const original = r.originalTarget && typeof r.originalTarget === 'object' ? r.originalTarget as Record<string, unknown> : undefined
  const fieldTimes = readSetFieldTimes(r.fieldTimes)
  if (r.rpe !== undefined && rpe === undefined) lose(`${where}: effort ${JSON.stringify(r.rpe)} unreadable, left blank`)
  return {
    reps,
    at: r.at,
    ...(r.measure === 'seconds' && exerciseId && GYM_EXERCISE_BY_ID[exerciseId]?.pattern === 'carry' ? { measure: 'seconds' as const } : {}),
    ...(kg !== undefined ? { kg } : {}),
    ...(rpe !== undefined ? { rpe } : {}),
    ...(original && typeof original.rpe === 'number' && original.rpe >= 5 && original.rpe <= 10
      ? { originalTarget: { rpe: original.rpe, ...(validTargetCount(original.count, exerciseId) ? { count: original.count } : {}) } } : {}),
    ...(isUnit(r.unit) ? { unit: r.unit } : {}),
    ...(r.warmup === true ? { warmup: true } : {}),
    ...(fieldTimes ? { fieldTimes, editedAt: Math.max(isTime(r.editedAt) ? r.editedAt : 0, ...Object.values(fieldTimes)) }
      : isTime(r.editedAt) ? { editedAt: r.editedAt } : {}),
  }
}

/** Is this movement in the catalogue? A log of one that is not is kept under its id and shown that way. */
export const isKnownExercise = (id: string): boolean => id in GYM_EXERCISE_BY_ID

function sanitizeLog(raw: unknown, lose: Lose = noLoss, where = 'an exercise'): GymExerciseLog | null {
  if (typeof raw !== 'object' || raw === null) {
    lose(`${where}: not an exercise log, left out`)
    return null
  }
  const r = raw as Record<string, unknown>
  if (typeof r.exerciseId !== 'string' || !r.exerciseId) {
    lose(`${where}: no exercise id, left out`)
    return null
  }
  const id = r.exerciseId
  if (!isKnownExercise(id)) lose(`${where}: "${id}" is no longer in the catalogue; its sets are kept under that name`)
  const sets = Array.isArray(r.sets)
    ? r.sets.map((x, i) => sanitizeSet(x, id, lose, `${where} (${id}) set ${i + 1}`)).filter((s): s is GymSet => s !== null)
    : []
  const range =
    Array.isArray(r.repRange) && r.repRange.length === 2 && r.repRange.every((n) => Number.isInteger(n) && n > 0 && n <= maxCountFor(id)) && r.repRange[1] >= r.repRange[0]
      ? ([r.repRange[0], r.repRange[1]] as [number, number])
      : undefined
  if (r.repRange !== undefined && !range) lose(`${where} (${id}): rep range unreadable, dropped`)
  if (typeof r.note === 'string' && r.note.length > 500) lose(`${where} (${id}): note cut to 500 characters`)
  return {
    exerciseId: id,
    sets,
    ...(typeof r.routineBlock === 'number' && Number.isSafeInteger(r.routineBlock) && r.routineBlock >= 0 ? { routineBlock: r.routineBlock } : {}),
    ...(typeof r.plannedWorkingSets === 'number' && Number.isInteger(r.plannedWorkingSets) && r.plannedWorkingSets > 0 && r.plannedWorkingSets <= 1000 ? { plannedWorkingSets: r.plannedWorkingSets } : {}),
    ...(typeof r.swappedFrom === 'string' && r.swappedFrom ? { swappedFrom: r.swappedFrom,
      ...(r.swapReason === 'equipment' || r.swapReason === 'outgrown' ? { swapReason: r.swapReason } : {}) } : {}),
    ...(r.technique === 'tempo' || r.technique === 'pause' ? { technique: r.technique } : {}),
    ...(range ? { repRange: range } : {}),
    ...(validTargetCount(r.targetCount, id) ? { targetCount: r.targetCount } : {}),
    ...(typeof r.targetRpe === 'number' && r.targetRpe >= 5 && r.targetRpe <= 10 ? { targetRpe: r.targetRpe } : {}),
    ...(typeof r.note === 'string' && r.note ? { note: r.note.slice(0, 500) } : {}),
  }
}

function sanitizeRemainder(raw: unknown, lose: Lose, where: string, exercises: GymExerciseLog[], endedAt: number): GymRemainder | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.items)) return undefined
  const items: RemainingLift[] = []
  for (const it of r.items) {
    if (!it || typeof it.exerciseId !== 'string' || !Object.hasOwn(GYM_EXERCISE_BY_ID, it.exerciseId) ||
        !isUnit(it.unit) || !Array.isArray(it.sets)) {
      lose(`${where}: an unfinished lift could not be restored`)
      continue
    }
    const plan = sanitizeLog({ exerciseId: it.exerciseId, routineBlock: it.routineBlock, repRange: it.repRange, targetRpe: it.targetRpe, swappedFrom: it.swappedFrom, swapReason: it.swapReason }, lose, where)
    if (!plan?.repRange || plan.targetRpe === undefined) continue
    const sets: RemainingLift['sets'] = []
    for (const set of it.sets) {
      if (!set || !Number.isInteger(set.reps) || set.reps < 0 || set.reps > maxCountFor(it.exerciseId) ||
          (set.load !== undefined && !(Number.isFinite(set.load) && set.load >= 0))) {
        lose(`${where}: an unfinished set could not be restored`)
        continue
      }
      sets.push({
        reps: set.reps,
        ...(set.load !== undefined ? { load: set.load } : {}),
        ...(set.warmup === true ? { warmup: true } : {}),
        ...(set.repsEdited === true ? { repsEdited: true } : {}),
        ...(set.loadEdited === true ? { loadEdited: true } : {}),
      })
    }
    const rack = it.rackTarget
    const rackTarget: RemainingLift['rackTarget'] = rack && ['at-top-weight', 'at-minimum-weight'].includes(rack.kind) &&
      typeof rack.why === 'string' ? {
        kind: rack.kind, why: rack.why.slice(0, 500),
        ...(Number.isInteger(rack.reps) && rack.reps > 0 && rack.reps <= maxCountFor(it.exerciseId) ? { reps: rack.reps } : {}),
        ...(rack.kind === 'at-minimum-weight' && rack.chooseAlternative === true ? { chooseAlternative: true } : {}),
        ...(rack.kind === 'at-top-weight' && (rack.technique === 'tempo' || rack.technique === 'pause') ? { technique: rack.technique } : {}),
        ...(rack.kind === 'at-top-weight' && typeof rack.alternative?.exerciseId === 'string' && Object.hasOwn(GYM_EXERCISE_BY_ID, rack.alternative.exerciseId)
          ? { alternative: { exerciseId: rack.alternative.exerciseId,
            ...(Number.isFinite(rack.alternative.kg) && rack.alternative.kg > 0 && rack.alternative.kg <= 1000 ? { kg: rack.alternative.kg } : {}) } } : {}),
      } : undefined
    if (sets.length) items.push({
      exerciseId: it.exerciseId, sets, unit: it.unit, restSec: clamp(it.restSec, 0, 1800, 90),
      ...(plan.routineBlock !== undefined ? { routineBlock: plan.routineBlock } : {}),
      ...(typeof it.finisherOf === 'string' && isBackoffFor(it.exerciseId, it.finisherOf) ? { finisherOf: it.finisherOf } : {}),
      ...(MUSCLE_IDS.has(it.catchUp?.muscle) && Number.isSafeInteger(it.catchUp.days) && it.catchUp.days >= 7
        ? { catchUp: { muscle: it.catchUp.muscle, days: it.catchUp.days } } : {}),
      ...(it.measure === 'seconds' && GYM_EXERCISE_BY_ID[it.exerciseId]?.pattern === 'carry' ? { measure: 'seconds' as const } : {}),
      ...(rackTarget ? { rackTarget } : {}),
      ...(it.countTarget && Number.isInteger(it.countTarget.count) && it.countTarget.count > 0 && it.countTarget.count <= maxCountFor(it.exerciseId)
        ? { countTarget: { count: it.countTarget.count, ...(it.countTarget.toMoveUp === true ? { toMoveUp: true as const } : {}),
          why: typeof it.countTarget.why === 'string' ? it.countTarget.why.slice(0, 500) : '' } } : {}),
      ...(typeof it.pairedWith === 'string' && canPairExercises(it.exerciseId, it.pairedWith) ? { pairedWith: it.pairedWith } : {}),
      repRange: plan.repRange, targetRpe: plan.targetRpe, ...(plan.swappedFrom ? { swappedFrom: plan.swappedFrom } : {}),
      ...(plan.swapReason ? { swapReason: plan.swapReason } : {}),
      ...(preparesFor(it.exerciseId) && Number.isInteger(it.trialReps) && it.trialReps >= 1 && it.trialReps <= 4 ? { trialReps: it.trialReps } : {}),
      ...(LEG_VARIATIONS[it.exerciseId]?.includes(it.variationTrial?.id) && Number.isInteger(it.variationTrial.reps) &&
        it.variationTrial.reps >= 1 && it.variationTrial.reps <= 6 ? { variationTrial: { id: it.variationTrial.id, reps: it.variationTrial.reps } } : {}),
      ...(typeof it.easierId === 'string' && (preparesFor(it.easierId) === it.exerciseId || LEG_VARIATIONS[it.easierId]?.includes(it.exerciseId) ||
        (it.exerciseId === 'pull-up' && it.easierId === 'assisted-pull-up') ||
        (rackTarget?.kind === 'at-minimum-weight' && it.exerciseId === 'db-lateral-raise' && it.easierId === 'bent-arm-db-lateral-raise')) ? { easierId: it.easierId } : {}),
    })
  }
  if (!items.length) return undefined
  const mains = new Set([...exercises.filter((row) => row.sets.some((s) => !s.warmup && s.reps > 0)).map((row) => row.exerciseId),
    ...items.filter((item) => !item.finisherOf && item.sets.some((s) => !s.warmup)).map((item) => item.exerciseId)])
  for (const item of items) if (item.finisherOf && !mains.has(item.finisherOf)) delete item.finisherOf
  items.forEach((item, i) => { if (item.pairedWith && partnerIndex(items, i) < 0) delete item.pairedWith })
  const prefs = sanitizePrefs(r)!
  const joints: Joint[] = ['wrists', 'elbows', 'shoulders', 'lower-back', 'knees', 'hips', 'ankles']
  const rest = r.rest as GymRemainder['rest']
  return {
    items,
    ...(rest && isTime(rest.until) && Number.isFinite(rest.total) && rest.total > 0 && rest.total <= 1800 && rest.until <= endedAt + rest.total * 1000 ? { rest: {
      until: rest.until, total: rest.total, ...(typeof rest.nextExerciseId === 'string' && items.some((it) => it.exerciseId === rest.nextExerciseId)
        ? { nextExerciseId: rest.nextExerciseId } : {}),
    } } : {}),
    ...(Array.isArray(r.avoidJoints) ? { avoidJoints: joints.filter((j) => (r.avoidJoints as unknown[]).includes(j)) } : {}),
    ...(Array.isArray(r.unavailableEquipment) ? { unavailableEquipment: [...new Set(r.unavailableEquipment.filter(isEquipment).filter((id) => id !== 'floor'))] } : {}),
    ...(Array.isArray(r.musclesOff) ? { musclesOff: prefs.musclesOff } : {}),
    ...(typeof r.volumeFactor === 'number' ? { volumeFactor: clamp(r.volumeFactor, 0, 2, 1) } : {}),
    ...(r.goals ? { goals: prefs.goals } : {}),
  }
}

function sanitizeSession(raw: unknown, lose: Lose = noLoss): GymSession | null {
  if (typeof raw !== 'object' || raw === null) {
    lose('a gym session: not readable, left out')
    return null
  }
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id || !isTime(r.startedAt)) {
    lose('a gym session with no id or start time, left out')
    return null
  }
  const where = `session ${r.id}`
  const exercises = Array.isArray(r.exercises)
    ? r.exercises.map((e, i) => sanitizeLog(e, lose, `${where} exercise ${i + 1}`)).filter((l): l is GymExerciseLog => l !== null)
    : []
  if (!(isTime(r.endedAt) && r.endedAt >= r.startedAt)) lose(`${where}: end time unreadable, read as its start`)
  const remaining = r.completion === 'partial' ? sanitizeRemainder(r.remaining, lose, where, exercises, isTime(r.endedAt) ? r.endedAt : r.startedAt) : undefined
  const routine = readRoutine(r.routine)
  return {
    id: r.id,
    ...(typeof r.openerSessionId === 'string' && r.openerSessionId ? { openerSessionId: r.openerSessionId } : {}),
    ...(typeof r.pausedMs === 'number' && r.pausedMs > 0 && isTime(r.endedAt) && r.pausedMs <= r.endedAt - r.startedAt
      ? { pausedMs: r.pausedMs } : {}),
    locationId: typeof r.locationId === 'string' ? r.locationId : 'home',
    startedAt: r.startedAt,
    endedAt: isTime(r.endedAt) && r.endedAt >= r.startedAt ? r.endedAt : r.startedAt,
    name: typeof r.name === 'string' && r.name ? r.name.slice(0, 80) : 'Gym session',
    exercises,
    ...(remaining ? { remaining } : {}),
    ...(routine ? { routine } : {}),
    ...(typeof r.notes === 'string' && r.notes ? { notes: r.notes.slice(0, 2000) } : {}),
    ...(r.completion === 'full' || r.completion === 'partial' ? { completion: r.completion } : {}),
    ...(isTime(r.updatedAt) ? { updatedAt: r.updatedAt } : {}),
  }
}

/** Anything unreadable is dropped, never guessed; absent stays absent. */
export function sanitizeGym(raw: unknown): GymState | undefined {
  return sanitizeGymReport(raw).gym
}

/**
 * `sanitizeGym` that also says what it dropped or repaired, one plain line each, so a caller can quarantine the
 * original instead of losing it silently. A clean read has no losses.
 */
export function sanitizeGymReport(raw: unknown): { gym: GymState | undefined; losses: string[] } {
  const losses: string[] = []
  const lose: Lose = (what) => {
    if (losses.length < 200) losses.push(what)
  }
  if (typeof raw !== 'object' || raw === null) {
    if (raw !== undefined && raw !== null) lose('gym data: not readable, left out')
    return { gym: undefined, losses }
  }
  return { gym: readGym(raw as Record<string, unknown>, lose), losses }
}

function readGym(r: Record<string, unknown>, lose: Lose): StampedGym {
  const locations = Array.isArray(r.locations)
    ? r.locations
        .map((l) => {
          const out = sanitizeLocation(l)
          if (!out) lose('a gym place: not readable, left out')
          return out
        })
        .filter((l): l is GymLocation => l !== null)
    : []
  const uniqueLocations = [...new Map(locations.map((l) => [l.id, l])).values()]
  if (uniqueLocations.length < locations.length) lose('a gym place saved twice: one copy kept')
  const sessions = Array.isArray(r.sessions)
    ? r.sessions.map((s) => sanitizeSession(s, lose)).filter((s): s is GymSession => s !== null)
    : []
  const uniqueSessions = [...new Map(sessions.map((s) => [s.id, s])).values()].sort((a, b) => a.startedAt - b.startedAt)
  if (uniqueSessions.length < sessions.length) lose('a gym session saved twice: one copy kept')
  const ratings: Record<string, Rating> = {}
  if (typeof r.ratings === 'object' && r.ratings !== null) {
    for (const [id, v] of Object.entries(r.ratings as Record<string, unknown>)) {
      if (id in GYM_EXERCISE_BY_ID && RATINGS.includes(v as Rating)) ratings[id] = v as Rating
      else lose(`the rating of "${id}" is not readable or the movement is no longer in the catalogue, left out`)
    }
  }
  const favoriteAt: Record<string, string> = {}
  if (typeof r.favoriteAt === 'object' && r.favoriteAt !== null) {
    for (const [id, v] of Object.entries(r.favoriteAt as Record<string, unknown>)) {
      if (id in GYM_EXERCISE_BY_ID && typeof v === 'string' && uniqueLocations.some((l) => l.id === v)) favoriteAt[id] = v
      else lose(`the favourite place of "${id}" is not readable, left out`)
    }
  }
  const ratingAtTime = sanitizeTimes(r.ratingAtTime)
  const favoriteAtTime = sanitizeTimes(r.favoriteAtTime)
  const ids = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string'))].slice(-MAX_TOMBSTONES) : []
  const deletedSessionIds = ids(r.deletedSessionIds)
  const deletedLocationIds = ids(r.deletedLocationIds)
  const deletedRoutineIds = ids(r.deletedRoutineIds)
  const routines = routineLibrary(Array.isArray(r.routines) ? r.routines.flatMap((value) => {
    const routine = readRoutine(value)
    if (!routine) lose('a gym routine: name, split or anchors unreadable, left out')
    return routine ? [routine] : []
  }) : [], deletedRoutineIds)
  const prefs = sanitizePrefs(r.prefs)
  if (r.prefs !== undefined && !prefs) lose('training preferences: not readable, left out')
  const activityRows = Array.isArray(r.activities) ? r.activities.map(sanitizeActivity) : []
  const changeRows = Array.isArray(r.sportChanges) ? r.sportChanges.map(readSportChange) : []
  if (changeRows.some((c) => !c)) lose('a dated sport change: not readable, left out')
  const sportChanges = mergeSportChanges(changeRows.filter((c): c is SportDateChange => Boolean(c)))
  if (activityRows.some((a) => a === null)) lose('an outside activity: not readable, left out')
  const activities = [...new Map(activityRows.filter((a): a is OutsideActivity => a !== null).map((a) => [a.id, a])).values()].sort(
    (a, b) => a.at - b.at,
  )
  const deletedActivityIds = ids(r.deletedActivityIds)
  const active =
    typeof r.activeLocationId === 'string' && uniqueLocations.some((l) => l.id === r.activeLocationId)
      ? r.activeLocationId
      : uniqueLocations[0]?.id
  return {
    locations: uniqueLocations,
    ...(routines.length ? { routines } : {}),
    ...(deletedRoutineIds.length ? { deletedRoutineIds } : {}),
    ...(active ? { activeLocationId: active } : {}),
    ...(active && isTime(r.activeLocationAt) ? { activeLocationAt: r.activeLocationAt } : {}),
    sessions: uniqueSessions,
    ...(deletedSessionIds.length ? { deletedSessionIds } : {}),
    ...(deletedLocationIds.length ? { deletedLocationIds } : {}),
    ratings,
    favoriteAt,
    ...(Object.keys(ratingAtTime).length ? { ratingAtTime } : {}),
    ...(Object.keys(favoriteAtTime).length ? { favoriteAtTime } : {}),
    ...(isTime(r.prefsUpdatedAt) ? { prefsUpdatedAt: r.prefsUpdatedAt } : {}),
    ...(prefs ? { prefs } : {}),
    ...(activities.length ? { activities } : {}),
    ...(sportChanges.length ? { sportChanges } : {}),
    ...(deletedActivityIds.length ? { deletedActivityIds } : {}),
  }
}

/** A load this far above the athlete's best for the lift is asked about before it is saved. */
export const IMPLAUSIBLE_LOAD_RATIO = 1.5

/**
 * Is `kg` far above anything logged for this exercise? Returns the athlete's
 * best and, when a slipped decimal point or a unit mix-up would explain it, the
 * load they probably meant. Null when it is plausible or there is no history to
 * compare with (a first load is never doubted). Warm-ups and `exceptSessionId`
 * (the session being corrected) are not counted.
 */
export function doubtedLoad(
  sessions: GymSession[],
  exerciseId: string,
  kg: number,
  exceptSessionId?: string,
  locationId?: string,
  currentVisit?: GymSession,
): { bestKg: number; probablyKg?: number } | null {
  const bestFrom = (visit: GymSession, previousBest: number) => {
    let best = previousBest
    for (const log of visit.exercises) {
      if (log.exerciseId !== exerciseId) continue
      for (const set of log.sets) if (!set.warmup && set.reps > 0 && set.kg !== undefined && set.kg > best) best = set.kg
    }
    return best
  }
  let best = 0
  for (const s of sessions) {
    if (s.id !== exceptSessionId && (!locationId || s.locationId === locationId)) best = bestFrom(s, best)
  }
  // On a first visit, use only weights already logged before this proposed entry or correction.
  if (!best && currentVisit && (!locationId || currentVisit.locationId === locationId)) best = bestFrom(currentVisit, 0)
  if (!(best > 0) || !(kg > best * IMPLAUSIBLE_LOAD_RATIO)) return null
  const tenth = Math.round((kg / 10) * 2) / 2
  const poundsAsKg = Math.round((kg / 2.2046) * 2) / 2
  const fits = (v: number) => v >= best * 0.5 && v <= best * IMPLAUSIBLE_LOAD_RATIO
  const probablyKg = kg >= best * 2 ? [tenth, poundsAsKg].filter(fits)
    .sort((a, b) => Math.abs(a - best) - Math.abs(b - best))[0] : undefined
  return { bestKg: best, ...(probablyKg !== undefined ? { probablyKg } : {}) }
}

/**
 * A continuation adds performed sets to the original workout in place.
 * Keep previous corrections and remove a finished prescription.
 */
export function continueGymSession(previous: GymSession, segment: GymSession): GymSession {
  const exercises = previous.exercises.slice()
  for (const log of segment.exercises) {
    const i = exercises.findIndex((e) => e.exerciseId === log.exerciseId && e.routineBlock === log.routineBlock &&
      e.swappedFrom === log.swappedFrom && e.swapReason === log.swapReason &&
      e.repRange?.[0] === log.repRange?.[0] && e.repRange?.[1] === log.repRange?.[1] && e.targetRpe === log.targetRpe && e.targetCount === log.targetCount)
    if (i < 0) exercises.push(log)
    else {
      const earlier = exercises[i]
      const planned = Math.max(earlier.plannedWorkingSets ?? 0, log.plannedWorkingSets ? earlier.sets.filter((s) => !s.warmup).length + log.plannedWorkingSets : 0)
      exercises[i] = { ...earlier, sets: [...earlier.sets, ...log.sets], ...(planned ? { plannedWorkingSets: planned } : {}) }
    }
  }
  const pausedMs = (previous.pausedMs ?? 0) + (segment.pausedMs ?? 0)
  return { ...segment, id: previous.id, locationId: previous.locationId, startedAt: previous.startedAt, name: previous.name,
    ...(pausedMs ? { pausedMs } : {}),
    ...(previous.openerSessionId ? { openerSessionId: previous.openerSessionId } : {}),
    ...(previous.routine ? { routine: previous.routine } : {}), exercises }
}

/** Across tabs, retain the latest continuation and the latest correction to each performed set. */
export function mergeSession(a: GymSession, b: GymSession): GymSession {
  // A set correction cannot revive an old prescription. Later continuations advance endedAt;
  // closing the remainder keeps endedAt and removes remaining, including in older backups.
  const extended = a.endedAt !== b.endedAt
  const closedAtSameEnd = !extended && Boolean(a.remaining) !== Boolean(b.remaining)
  const useB = extended ? b.endedAt > a.endedAt : closedAtSameEnd ? !b.remaining : sessionStamp(b) > sessionStamp(a)
  const [older, newer] = useB ? [a, b] : [b, a]
  const shaped =
    older.exercises.length === newer.exercises.length &&
    older.exercises.every((e, i) => e.exerciseId === newer.exercises[i].exerciseId && e.sets.length === newer.exercises[i].sets.length)
  if (!shaped && !extended) return newer
  const edits = new Map<string, GymSet[]>()
  if (!shaped) {
    for (const e of older.exercises) for (const set of e.sets) {
      const key = `${e.exerciseId}:${set.at}`
      const matches = edits.get(key)
      if (matches) matches.push(set)
      else edits.set(key, [set])
    }
  }
  let changed = false
  const exercises = newer.exercises.map((e, i) => ({
    ...e,
    sets: e.sets.map((set, j) => {
      const other = shaped ? older.exercises[i].sets[j] : edits.get(`${e.exerciseId}:${set.at}`)?.shift()
      const merged = other && other.at === set.at ? mergeSetCorrections(set, other) : set
      if (merged !== set) changed = true
      return merged
    }),
  }))
  const updatedAt = Math.max(sessionStamp(a), sessionStamp(b))
  return changed || updatedAt > sessionStamp(newer) ? { ...newer, exercises, updatedAt } : newer
}

const sessionStamp = (s: GymSession) => s.updatedAt ?? s.endedAt

/**
 * Two tabs' gym data, converged: union by id, the newer copy of anything
 * edited on both, deletions honoured on both sides, preferences from whichever
 * side changed them last. Returns `local` itself when nothing differs.
 */
export function mergeGym(localIn: GymState | undefined, incomingIn: GymState | undefined): GymState | undefined {
  const local = localIn as StampedGym | undefined
  const incoming = incomingIn as StampedGym | undefined
  if (!incoming) return local
  if (!local) return incoming
  const deadSessions = [...new Set([...(local.deletedSessionIds ?? []), ...(incoming.deletedSessionIds ?? [])])].slice(-MAX_TOMBSTONES)
  const deadLocations = [...new Set([...(local.deletedLocationIds ?? []), ...(incoming.deletedLocationIds ?? [])])].slice(-MAX_TOMBSTONES)
  const deadRoutines = [...new Set([...(local.deletedRoutineIds ?? []), ...(incoming.deletedRoutineIds ?? [])])].slice(-MAX_TOMBSTONES)
  const routines = routineLibrary([...(local.routines ?? []), ...(incoming.routines ?? [])], deadRoutines)
  const deadS = new Set(deadSessions)
  const deadL = new Set(deadLocations)
  const sessions = new Map<string, GymSession>()
  for (const s of [...local.sessions, ...incoming.sessions]) {
    if (deadS.has(s.id)) continue
    const have = sessions.get(s.id)
    if (!have) sessions.set(s.id, s)
    else sessions.set(s.id, mergeSession(have, s))
  }
  const locations = new Map<string, GymLocation>()
  for (const l of [...local.locations, ...incoming.locations]) {
    if (deadL.has(l.id)) continue
    const have = locations.get(l.id)
    if (!have) locations.set(l.id, l)
    else locations.set(l.id, mergeLocation(have, l))
  }
  let deadLocationIds = deadLocations
  if (locations.size === 0) {
    // Two tabs each deleting a different place must not leave none: the newest survivor stays.
    const all = [...local.locations, ...incoming.locations]
    if (all.length) {
      const keep = all.reduce((best, l) => (l.updatedAt > best.updatedAt ? l : best))
      for (const l of all) if (l.id === keep.id) locations.set(l.id, locations.has(l.id) ? mergeLocation(locations.get(l.id)!, l) : l)
      deadLocationIds = deadLocations.filter((id) => id !== keep.id)
    }
  }
  const prefsStamp =
    local.prefsUpdatedAt === undefined && incoming.prefsUpdatedAt === undefined
      ? undefined
      : Math.max(local.prefsUpdatedAt ?? 0, incoming.prefsUpdatedAt ?? 0)
  const freezeLocal = prefsStamp !== local.prefsUpdatedAt
  const freezeIncoming = prefsStamp !== incoming.prefsUpdatedAt
  const ratings = mergeStamped(
    { vals: local.ratings, at: local.ratingAtTime, fallback: local.prefsUpdatedAt ?? 0, freeze: freezeLocal },
    { vals: incoming.ratings, at: incoming.ratingAtTime, fallback: incoming.prefsUpdatedAt ?? 0, freeze: freezeIncoming, side: 'incoming' },
  )
  const favorites = mergeStamped(
    { vals: local.favoriteAt, at: local.favoriteAtTime, fallback: local.prefsUpdatedAt ?? 0, freeze: freezeLocal },
    { vals: incoming.favoriteAt, at: incoming.favoriteAtTime, fallback: incoming.prefsUpdatedAt ?? 0, freeze: freezeIncoming, side: 'incoming' },
  )
  // A favourite at a place that no longer exists is no favourite.
  for (const [id, loc] of Object.entries(favorites.vals)) if (!locations.has(loc)) delete favorites.vals[id]
  const deadActivities = [...new Set([...(local.deletedActivityIds ?? []), ...(incoming.deletedActivityIds ?? [])])].slice(-MAX_TOMBSTONES)
  const deadA = new Set(deadActivities)
  const activities = new Map<string, OutsideActivity>()
  for (const a of [...(local.activities ?? []), ...(incoming.activities ?? [])]) {
    if (deadA.has(a.id)) continue
    const have = activities.get(a.id)
    if (!have || a.updatedAt > have.updatedAt) activities.set(a.id, a)
  }
  const prefs = mergePrefs(local.prefs, incoming.prefs)
  const sportChanges = mergeSportChanges([...(local.sportChanges ?? []), ...(incoming.sportChanges ?? [])])
  const merged: GymState = {
    locations: [...locations.values()],
    ...(routines.length ? { routines } : {}),
    ...(deadRoutines.length ? { deletedRoutineIds: deadRoutines } : {}),
    ...activeChoice(local, incoming, locations),
    sessions: [...sessions.values()].sort((a, b) => a.startedAt - b.startedAt),
    ...(deadSessions.length ? { deletedSessionIds: deadSessions } : {}),
    ...(deadLocationIds.length ? { deletedLocationIds: deadLocationIds } : {}),
    ratings: ratings.vals,
    favoriteAt: favorites.vals,
    ...(Object.keys(ratings.at).length ? { ratingAtTime: ratings.at } : {}),
    ...(Object.keys(favorites.at).length ? { favoriteAtTime: favorites.at } : {}),
    ...(prefs ? { prefs } : {}),
    ...(activities.size ? { activities: [...activities.values()].sort((a, b) => a.at - b.at) } : {}),
    ...(sportChanges.length ? { sportChanges } : {}),
    ...(deadActivities.length ? { deletedActivityIds: deadActivities } : {}),
    ...(prefsStamp !== undefined ? { prefsUpdatedAt: prefsStamp } : {}),
  }
  return stableJson(merged) === stableJson(local) ? local : merged
}

interface Side<V> {
  vals: Record<string, V>
  at: Record<string, number> | undefined
  /** The time a mark with no time of its own is read as (older saves). */
  fallback: number
  /** Write a time for a surviving mark that had none, because `fallback` is about to move. */
  freeze: boolean
  side?: 'incoming'
}

/**
 * Two keyed maps merged key by key, each key by its own time: the later set or
 * removal wins, a tie keeps the local side. A removal is a time with no value,
 * so it survives the merge. Marks from a save with no times read as `fallback`,
 * and a key nobody has ever stamped or held loses to anything.
 */
function mergeStamped<V>(a: Side<V>, b: Side<V>): { vals: Record<string, V>; at: Record<string, number> } {
  const vals: Record<string, V> = {}
  const at: Record<string, number> = {}
  const keys = new Set([...Object.keys(a.vals), ...Object.keys(a.at ?? {}), ...Object.keys(b.vals), ...Object.keys(b.at ?? {})])
  const stampOf = (s: Side<V>, k: string) => s.at?.[k] ?? (k in s.vals ? s.fallback : -1)
  for (const k of keys) {
    const sa = stampOf(a, k)
    const sb = stampOf(b, k)
    const win = sb > sa ? b : a
    const stamp = Math.max(sa, sb)
    if (k in win.vals) vals[k] = win.vals[k]
    if (stamp < 0) continue
    const explicit = win.at?.[k] !== undefined
    if (explicit || win.freeze || win.side === 'incoming') at[k] = stamp
  }
  return { vals, at }
}

/**
 * Two copies of a place, converged setting by setting: each of name, unit, equipment and gear comes from the side
 * that changed it last (a tie keeps `a`, the local one), and the hard-here marks merge mark by mark.
 */
function mergeLocation(a: StampedLocation, b: StampedLocation): GymLocation {
  const list = (l: GymLocation) => Object.fromEntries((l.hardHere ?? []).map((id) => [id, true as const]))
  const m = mergeStamped(
    { vals: list(a), at: a.hardHereAt, fallback: a.updatedAt, freeze: false },
    { vals: list(b), at: b.hardHereAt, fallback: b.updatedAt, freeze: false, side: 'incoming' },
  )
  const hardHere = Object.keys(m.vals)
  const out: Record<string, unknown> = { id: a.id }
  const times: LocationFieldTimes = {}
  for (const k of LOCATION_FIELDS) {
    const from = locationFieldTime(b, k) > locationFieldTime(a, k) ? b : a
    if (from[k] !== undefined) out[k] = from[k]
    times[k] = locationFieldTime(from, k)
  }
  const stamped = Boolean(a.fieldTimes || b.fieldTimes)
  return {
    ...(out as unknown as GymLocation),
    ...(hardHere.length ? { hardHere } : {}),
    ...(Object.keys(m.at).length ? { hardHereAt: m.at } : {}),
    ...(stamped ? { fieldTimes: times } : {}),
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  }
}

/**
 * The active place, merged by the time it was chosen (later wins, a tie keeps local; a save with no time reads
 * as 0). A choice of a place that no longer exists loses to the other side's, then to the first place left.
 */
export function activeChoice(
  local: StampedGym,
  incoming: StampedGym,
  locations: { has(id: string): boolean; keys(): IterableIterator<string> },
): { activeLocationId: string | undefined; activeLocationAt?: number } {
  const usable = (g: StampedGym) => g.activeLocationId !== undefined && locations.has(g.activeLocationId)
  const later = (incoming.activeLocationAt ?? 0) > (local.activeLocationAt ?? 0)
  const order = later ? [incoming, local] : [local, incoming]
  const from = order.find(usable)
  const at = Math.max(local.activeLocationAt ?? 0, incoming.activeLocationAt ?? 0)
  return {
    activeLocationId: from?.activeLocationId ?? [...locations.keys()][0],
    ...(at > 0 ? { activeLocationAt: at } : {}),
  }
}

export type GymOp =
  | { op: 'saveRoutine'; routine: Omit<GymRoutine, 'updatedAt'> }
  | { op: 'deleteRoutine'; id: string }
  | { op: 'init'; gym: GymState }
  | { op: 'saveSession'; session: GymSession; resumeFrom?: number; revisedRemainder?: true }
  | { op: 'endPartial'; id: string; resumeFrom: number }
  | { op: 'deleteSession'; id: string }
  /** Fix only the fields supplied. A null load or effort clears the recorded value. */
  | ({ op: 'correctSet'; sessionId: string; exerciseIndex: number; setIndex: number } & GymSetCorrection)
  | { op: 'saveLocation'; location: GymLocation }
  | { op: 'deleteLocation'; id: string }
  | { op: 'setActiveLocation'; id: string }
  | { op: 'rate'; exerciseId: string; rating: Rating | null }
  | { op: 'setFavorite'; exerciseId: string; locationId: string | null }
  | { op: 'toggleHardHere'; locationId: string; exerciseId: string }
  | { op: 'setPrefs'; prefs: Omit<TrainingPrefs, 'updatedAt'> }
  | { op: 'logActivity'; activity: Omit<OutsideActivity, 'updatedAt'> }
  | { op: 'changeSportDate'; change: SportDateEdit }
  | { op: 'deleteActivity'; id: string }

/** The gym reducer. Pure; `now` stamps what it changes. */
export function reduceGym(gym: GymState | undefined, action: GymOp, now = Date.now()): GymState | undefined {
  if (action.op === 'init') return gym ?? action.gym
  if (!gym && action.op === 'saveSession') {
    if (action.resumeFrom !== undefined) return gym
    // A finished session must never vanish because the gym side was never opened: the first save makes it.
    const base = defaultGym([], 'kg', now)
    const place = action.session.locationId
    const seeded =
      place === base.locations[0].id
        ? base
        : { ...base, locations: [{ ...base.locations[0], id: place, name: 'Gym' }], activeLocationId: place }
    return reduceGym(seeded, action, now)
  }
  if (!gym) return gym
  switch (action.op) {
    case 'saveRoutine': {
      if (gym.deletedRoutineIds?.includes(action.routine.id)) return gym
      const previous = gym.routines?.find((r) => r.id === action.routine.id)
      const routine = readRoutine({ ...action.routine, updatedAt: Math.max(now, (previous?.updatedAt ?? -1) + 1) })
      return routine ? { ...gym, routines: routineLibrary([...(gym.routines ?? []), routine], gym.deletedRoutineIds ?? []) } : gym
    }
    case 'deleteRoutine': {
      if (!gym.routines?.some((r) => r.id === action.id)) return gym
      const routines = gym.routines.filter((r) => r.id !== action.id)
      return { ...gym, routines, deletedRoutineIds: [...(gym.deletedRoutineIds ?? []), action.id].slice(-MAX_TOMBSTONES) }
    }
    case 'endPartial': {
      const previous = gym.sessions.find((s) => s.id === action.id)
      if (!previous?.remaining || previous.endedAt !== action.resumeFrom) return gym
      const { remaining: _remaining, ...completed } = previous
      return { ...gym, sessions: gym.sessions.map((s) => s === previous
        ? { ...completed, updatedAt: Math.max(now, sessionStamp(previous) + 1) } : s) }
    }
    case 'saveSession': {
      if (gym.deletedSessionIds?.includes(action.session.id)) return gym
      let next = action.session
      const previous = gym.sessions.find((s) => s.id === next.id)
      if (action.resumeFrom !== undefined) {
        if (previous?.completion !== 'partial' || !previous.remaining || previous.endedAt !== action.resumeFrom ||
            (!next.exercises.length && !(action.revisedRemainder && next.endedAt > previous.endedAt))) return gym
        next = continueGymSession(previous, next)
      } else if (previous) return gym
      const session = { ...next, updatedAt: now }
      const rest = gym.sessions.filter((s) => s.id !== session.id)
      return { ...gym, sessions: [...rest, session].sort((a, b) => a.startedAt - b.startedAt) }
    }
    case 'deleteSession':
      return {
        ...gym,
        sessions: gym.sessions.filter((s) => s.id !== action.id),
        deletedSessionIds: [...(gym.deletedSessionIds ?? []), action.id].slice(-MAX_TOMBSTONES),
      }
    case 'correctSet': {
      const session = gym.sessions.find((s) => s.id === action.sessionId)
      const log = session?.exercises[action.exerciseIndex]
      const set = log?.sets[action.setIndex]
      if (!session || !log || !set) return gym
      if (action.kg != null && usesBandResistance(GYM_EXERCISE_BY_ID[log.exerciseId])) return gym
      if (action.kg != null && (!Number.isFinite(action.kg) || action.kg < 0 || action.kg >= 1000 ||
        (action.kg === 0 && !recordsZeroLoad(GYM_EXERCISE_BY_ID[log.exerciseId])))) return gym
      if (action.reps !== undefined && (!Number.isInteger(action.reps) || action.reps < 0 || action.reps > maxCountFor(log.exerciseId))) return gym
      if (action.rpe != null && (!Number.isInteger(action.rpe * 2) || action.rpe < 1 || action.rpe > 10)) return gym
      if (action.warmup !== undefined && typeof action.warmup !== 'boolean') return gym
      const fixed = correctGymSet(set, action, now)
      if (fixed === set) return gym
      const exercises = session.exercises.map((e, i) =>
        i === action.exerciseIndex ? { ...e, sets: e.sets.map((x, j) => (j === action.setIndex ? fixed : x)) } : e,
      )
      return { ...gym, sessions: gym.sessions.map((s) => (s.id === session.id ? { ...session, exercises, updatedAt: Math.max(sessionStamp(s), fixed.editedAt!) } : s)) }
    }
    case 'saveLocation': {
      const before = gym.locations.find((l) => l.id === action.location.id) as StampedLocation | undefined
      // Each setting is stamped when this save changed it; the rest keep their own time.
      const fieldTimes: LocationFieldTimes = {}
      for (const k of LOCATION_FIELDS) {
        fieldTimes[k] = !before || stableJson(before[k]) !== stableJson(action.location[k]) ? now : locationFieldTime(before, k)
      }
      const location: StampedLocation = { ...action.location, fieldTimes, updatedAt: now }
      const exists = Boolean(before)
      return {
        ...gym,
        locations: exists ? gym.locations.map((l) => (l.id === location.id ? location : l)) : [...gym.locations, location],
        activeLocationId: gym.activeLocationId ?? location.id,
      }
    }
    case 'deleteLocation': {
      if (gym.locations.length <= 1) return gym
      const locations = gym.locations.filter((l) => l.id !== action.id)
      const favoriteAt = Object.fromEntries(Object.entries(gym.favoriteAt).filter(([, loc]) => loc !== action.id))
      const favoriteAtTime = { ...gym.favoriteAtTime }
      for (const id of Object.keys(gym.favoriteAt)) if (!(id in favoriteAt)) favoriteAtTime[id] = now
      return {
        ...gym,
        locations,
        activeLocationId: gym.activeLocationId === action.id ? locations[0]?.id : gym.activeLocationId,
        ...(gym.activeLocationId === action.id ? { activeLocationAt: now } : {}),
        deletedLocationIds: [...(gym.deletedLocationIds ?? []), action.id].slice(-MAX_TOMBSTONES),
        favoriteAt,
        favoriteAtTime,
        prefsUpdatedAt: now,
      }
    }
    case 'setActiveLocation':
      return gym.locations.some((l) => l.id === action.id) && gym.activeLocationId !== action.id
        ? ({ ...gym, activeLocationId: action.id, activeLocationAt: now } as StampedGym)
        : gym
    case 'rate': {
      const ratings = { ...gym.ratings }
      if (action.rating) ratings[action.exerciseId] = action.rating
      else delete ratings[action.exerciseId]
      return { ...gym, ratings, ratingAtTime: { ...gym.ratingAtTime, [action.exerciseId]: now }, prefsUpdatedAt: now }
    }
    case 'setFavorite': {
      const favoriteAt = { ...gym.favoriteAt }
      if (action.locationId) favoriteAt[action.exerciseId] = action.locationId
      else delete favoriteAt[action.exerciseId]
      return { ...gym, favoriteAt, favoriteAtTime: { ...gym.favoriteAtTime, [action.exerciseId]: now }, prefsUpdatedAt: now }
    }
    case 'setPrefs': {
      // Stamp only the fields this edit changed; the rest keep their own times.
      const prev = gym.prefs
      const next = action.prefs as unknown as Record<string, unknown>
      const before = (prev ?? {}) as unknown as Record<string, unknown>
      const fieldTimes: Record<string, number> = {}
      for (const k of PREF_FIELDS) {
        fieldTimes[k] = !prev || stableJson(before[k]) !== stableJson(next[k]) ? now : prefFieldTime(prev, k)
      }
      return { ...gym, prefs: { ...action.prefs, fieldTimes, updatedAt: now } }
    }
    case 'changeSportDate': {
      const previous = gym.sportChanges?.find((c) => c.day === action.change.day && c.slot.kind === action.change.slot.kind)
      const change = readSportChange({ ...action.change, updatedAt: Math.max(now, (previous?.updatedAt ?? 0) + 1) })
      return change ? { ...gym, sportChanges: mergeSportChanges([...(gym.sportChanges ?? []), change]) } : gym
    }
    case 'logActivity': {
      const activity = { ...action.activity, updatedAt: now }
      const rest = (gym.activities ?? []).filter((a) => a.id !== activity.id)
      return { ...gym, activities: [...rest, activity].sort((a, b) => a.at - b.at) }
    }
    case 'deleteActivity':
      return {
        ...gym,
        activities: (gym.activities ?? []).filter((a) => a.id !== action.id),
        deletedActivityIds: [...(gym.deletedActivityIds ?? []), action.id].slice(-MAX_TOMBSTONES),
      }
    case 'toggleHardHere': {
      return {
        ...gym,
        locations: gym.locations.map((l) => {
          if (l.id !== action.locationId) return l
          const hard = new Set(l.hardHere ?? [])
          if (hard.has(action.exerciseId)) hard.delete(action.exerciseId)
          else hard.add(action.exerciseId)
          // The place's own stamp stays put: marks carry their own times, and bumping it would let this
          // toggle outvote an equipment edit made on another tab.
          const { hardHere: _old, ...rest } = l
          void _old
          return { ...rest, ...(hard.size ? { hardHere: [...hard] } : {}), hardHereAt: { ...l.hardHereAt, [action.exerciseId]: now }, updatedAt: l.updatedAt }
        }),
      }
    }
  }
}

/**
 * One tap on a muscle: normal → priority → off → normal, advanced from the
 * state `prefs` holds *now* (never a render's copy of it), with the other two
 * lists cleaned so a muscle is in at most one, once.
 */
export function cycleMuscleState(prefs: TrainingPrefs, m: Muscle): TrainingPrefs {
  const state = prefs.musclesOff.includes(m) ? 'off' : prefs.musclesPriority.includes(m) ? 'priority' : 'normal'
  const to = ({ normal: 'priority', priority: 'off', off: 'normal' } as const)[state]
  const without = (list: Muscle[]) => list.filter((x) => x !== m)
  return {
    ...prefs,
    musclesOff: to === 'off' ? [...without(prefs.musclesOff), m] : without(prefs.musclesOff),
    musclesPriority: to === 'priority' ? [...without(prefs.musclesPriority), m] : without(prefs.musclesPriority),
  }
}

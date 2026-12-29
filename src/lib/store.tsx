import { mergeGym, reduceGym, sanitizeGymReport, type GymOp } from './gym/state'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { BODY_REGIONS, CURRENT_STATE_VERSION, SKILL_IDS } from '../types'
import type {
  AppState,
  AssessmentRecord,
  AssistType,
  AutoForm,
  BodyRegion,
  CheckIn,
  EndReason,
  EquipmentId,
  ExerciseSetup,
  FormCheck,
  FormIssue,
  Measurement,
  Profile,
  Session,
  SessionSkill,
  SetLog,
  SetTiming,
  Settings,
  SkillId,
  SkillRoutine,
  SkillTrack,
  StepId,
  SymptomEvent,
  TrainingSurface,
  Units,
} from '../types'
import { firstStep, roadOf, skillOfStep, STEP_BY_ID, stepsOf } from '../data/progressions'
import { EXERCISE_BY_ID } from '../data/exercises'
import { GYM_EXERCISE_BY_ID } from '../data/gym/exercises'
import { isRepGoal } from '../data/skills'
import { ACHIEVEMENT_VERSION, REVALIDATED_ACHIEVEMENTS } from '../data/achievements'
import { applySession } from './engine'
import { continueSkillSession, mergeSkillSession, readSkillRemainder, reviseSkillRemainder, skillPlanVersion } from './skillSession'
import { updateSetReview, type SetReviewSource } from './setReview'
import { stableJson } from './stableJson'
import { configureAudio } from './audio'
import { clearMirror, readMirror, requestPersistence, writeMirror } from './persist'
import { pushToast } from './toast'
import { CLOCK_SKEW_MS, weekStart } from './time'
import { plannedTrainingDays, sanitizeWeekPlan } from './weekPlan'
import { WALK_BACK_MAX_SEC, WALK_BACK_MIN_SEC } from './sessionTiming'
import { goalHistoryOf, goalHistoryWith, mergeGoalHistory, sanitizeGoalHistory } from './stats'
import { activeSkills, addTrack, trackOf, trackedSkills, withTrack } from './skills'

import { OUTSIDE_DRAFT_KEY, OUTSIDE_WRITER_KEY, QUICK_SKILL_DRAFT_KEY, QUICK_SKILL_WRITER_KEY, ROUTINE_EDITOR_KEY, ROUTINE_EDITOR_WRITER, SETUP_DRAFT_KEY, SKILL_BUILDER_KEY, SKILL_BUILDER_WRITER, STORAGE_KEY } from './storageKeys'
import { readSkillRoutine, readSkillRoutines, validRoutineId } from './skillRoutine'
import { reconcileAssistedRecords } from './records'
const THEME_KEY = 'planchelab.theme'
/** Kept so a bad migration is recoverable rather than terminal. */
const BACKUP_KEY = 'planchelab.prev'
/**
 * Exact original bytes of a save that could not be read, or that lost records
 * when it was repaired. A repair is allowed to be conservative; it is not
 * allowed to be the only copy.
 */
export const QUARANTINE_KEY = 'planchelab.quarantine'
const DRAFT_KEY = 'planchelab.draft'
export { SETUP_DRAFT_KEY } from './storageKeys'
/**
 * Unfinished work kept outside the main state: the skill session in progress,
 * the gym session in progress, and the note of what follows today's opener.
 * Each belongs to one dataset, so a reset or an import takes them with it.
 */
const UNFINISHED_WORK_KEYS = ['planchelab.skillWriter', 'planchelab.gymWriter', OUTSIDE_WRITER_KEY, QUICK_SKILL_WRITER_KEY,
  SKILL_BUILDER_KEY, SKILL_BUILDER_WRITER, ROUTINE_EDITOR_KEY, ROUTINE_EDITOR_WRITER,
  DRAFT_KEY, SETUP_DRAFT_KEY, OUTSIDE_DRAFT_KEY, QUICK_SKILL_DRAFT_KEY, 'planchelab.gymDraft', 'planchelab.nextBlock', 'planchelab.dayMarks', 'planchelab.todayChoice']
/** How long a burst of changes waits before the mirror is written. */
const MIRROR_DEBOUNCE_MS = 1500
/** A birth year past this is not a year; before it, the stored year is kept whatever the clock says. */
const MAX_BIRTH_YEAR = 2200

/** JavaScript's Date range. A "finite" 1e20 is not a moment in time. */
const MAX_TIME = 8.64e15

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  sound: true,
  volume: 0.7,
  voice: true,
  restMainSec: 150,
  restAccessorySec: 90,
  weeklyGoal: 3,
  warmup: true,
  beeps: true,
  // Long enough for a complete session — key holds, the push-up version of
  // the step, pseudo planche push-ups, leans and core — at a typical dose.
  // Thirty minutes trimmed the strength work away at almost every level.
  sessionMinutes: 45,
  // Regular-hold calibration. Main Path holds use their longer fixed allowance
  // unless the athlete says the phone is within reach.
  stopLatencySec: 2.3,
  phoneWithinReach: false,
  units: 'metric',
  recordForm: true,
  autoAnalyze: true,
  liveCues: false,
}

/**
 * Stop-latency defaults that have since been superseded. Filming means the
 * phone is propped up across the room, so getting out of the hold and back to
 * the button takes considerably longer than the first estimates assumed.
 */
const LEGACY_LATENCIES = [0.4, 1]

export function newEpoch(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

export function newId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

export function initialState(): AppState {
  return {
    version: CURRENT_STATE_VERSION,
    onboarded: false,
    name: '',
    startedAt: Date.now(),
    stepId: 'foundations',
    baseStepId: 'foundations',
    unlocked: ['foundations'],
    sessions: [],
    prs: {},
    achievementVersion: ACHIEVEMENT_VERSION,
    achievements: {},
    videoLinks: {},
    profile: { equipment: ['floor'], preferredSurface: 'floor', goalStepId: 'straddle' },
    measurements: [],
    settings: { ...DEFAULT_SETTINGS },
    rev: 0,
    epoch: newEpoch(),
    symptoms: [],
    deletedSessionIds: [],
  }
}

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback
}

function isTime(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_TIME
}

const FORM_RATINGS = new Set(['clean', 'slipped', 'broke'])
// Must list every FormIssue. Anything missing here is silently stripped from
// saved sessions on the next load, which quietly discards what the camera
// detected — keep this in step with the union in types.ts.
const FORM_ISSUES = new Set<FormIssue>([
  'arms',
  'scapula',
  'shrug',
  'pike',
  'sag',
  'closed',
  'knees',
  'lean',
  'twist',
  'narrow',
  'split',
  'hips',
  'level',
  'shoulders',
  'tilt',
  'angle',
  'depth',
  'lockout',
  'kip',
])
const EQUIPMENT_IDS = new Set<EquipmentId>([
  'floor',
  'parallettes',
  'band',
  'pullup-bar',
  'rings',
  'dip-bars',
  'box',
  'wall',
  'pole',
])
const SKILL_ID_SET = new Set<SkillId>(SKILL_IDS)

/** A step id that exists and belongs to the given skill's road. */
function isStepOf(id: unknown, skill: SkillId): id is StepId {
  return typeof id === 'string' && STEP_BY_ID[id as StepId]?.skill === skill
}

/** Every step of a road up to and including `stepId`. */
function roadUpTo(stepId: StepId): StepId[] {
  const target = STEP_BY_ID[stepId]
  return roadOf(stepId)
    .filter((s) => s.order <= target.order)
    .map((s) => s.id)
}
const TRAINING_SURFACES = new Set<TrainingSurface>(['floor', 'parallettes'])
const SECTIONS = new Set(['warmup', 'main', 'strength', 'core', 'cooldown'])
const STRATEGIES = new Set(['balanced', 'volume', 'intensity', 'density', 'technique'])
const ASSIST_TYPES = new Set<AssistType>(['none', 'band', 'feet', 'partner', 'other'])
const END_REASONS = new Set<EndReason>(['target', 'balance', 'technique', 'effort', 'interruption', 'timing', 'unsure'])
const TIMING_METHODS = new Set<SetTiming['method']>(['stopwatch', 'interrupted', 'edited', 'video'])
const TIMING_ALLOWANCES = new Set<NonNullable<SetTiming['allowance']>>(['walk-back', 'reaction', 'interruption'])
const SYMPTOM_SOURCES = new Set<SymptomEvent['source']>(['onboarding', 'check-in', 'attempt', 'manual'])

/** Caps on append-only lists, so a long life of use cannot grow them without bound. */
const MAX_SYMPTOMS = 400
const MAX_TOMBSTONES = 1000
const MAX_RETIRED_EPOCHS = 20

/**
 * A camera reading, validated field by field.
 *
 * Absent and malformed are different. A field an older version never wrote is
 * legacy and keeps its historical meaning; a field that is *present but wrong*
 * (`unseen: "elbows"`, `cleanSeconds: null`) is corruption. Repairing the second
 * kind by dropping it used to *increase* credit — a lost clean-seconds cap is
 * full credit, a lost `unseen` list is "the elbows were seen". So any such
 * repair marks the reading malformed, which keeps it visible and stops it
 * counting for anything.
 */
function sanitizeAuto(a: unknown, repairs: string[]): AutoForm | undefined {
  if (typeof a !== 'object' || a === null) return undefined
  const c = a as Record<string, unknown>
  let malformed = c.malformed === true
  const flag = (field: string) => {
    malformed = true
    repairs.push(`form.auto.${field}`)
  }
  const issueList = (field: 'issues' | 'heldIssues'): FormIssue[] | undefined => {
    const v = c[field]
    if (v === undefined) {
      // Every reading the app has ever written carries `issues`.
      if (field === 'issues') flag(field)
      return field === 'issues' ? [] : undefined
    }
    if (!Array.isArray(v)) {
      flag(field)
      return field === 'issues' ? [] : undefined
    }
    const kept = v.filter((i): i is FormIssue => typeof i === 'string' && FORM_ISSUES.has(i as FormIssue))
    // An issue this catalog does not know cannot simply vanish: dropping a
    // fault is the one repair that makes a set look cleaner than it was.
    if (kept.length !== v.length) flag(field)
    return kept
  }
  const issues = issueList('issues') ?? []
  const heldIssues = issueList('heldIssues')

  let unseen: string[] = []
  if (c.unseen !== undefined) {
    if (!Array.isArray(c.unseen) || c.unseen.some((u) => typeof u !== 'string')) flag('unseen')
    else unseen = (c.unseen as string[]).slice(0, 8)
  }

  // Losing this list would turn "only a large bend would have shown" back into
  // a plain pass for the arms, so a damaged one is malformed like `unseen`.
  let coarse: string[] = []
  if (c.coarse !== undefined) {
    if (!Array.isArray(c.coarse) || c.coarse.some((u) => typeof u !== 'string')) flag('coarse')
    else coarse = (c.coarse as string[]).slice(0, 8)
  }

  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  /** A measurement that gates credit: present but unusable is malformed, not absent. */
  const gating = (field: 'cleanSeconds' | 'cleanRatio' | 'confidence' | 'coverage', lo: number, hi: number) => {
    const v = c[field]
    if (v === undefined) return undefined
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      flag(field)
      return undefined
    }
    return Math.min(hi, Math.max(lo, v))
  }
  const confidence = gating('confidence', 0, 1)
  if (c.confidence === undefined) flag('confidence')

  return {
    issues,
    ...(heldIssues ? { heldIssues } : {}),
    ...(unseen.length ? { unseen } : {}),
    ...(coarse.length ? { coarse } : {}),
    confidence: confidence ?? 0,
    score: clampOptional(c.score, 0, 100),
    cleanSeconds: gating('cleanSeconds', 0, 3600),
    cleanRatio: gating('cleanRatio', 0, 1),
    ...(c.coverage !== undefined ? { coverage: gating('coverage', 0, 1) ?? 0 } : {}),
    // Absent is the conservative reading (the dose stays capped at clean time).
    ...(clampOptional(c.unfilmedSec, 0, 3600) !== undefined ? { unfilmedSec: clampOptional(c.unfilmedSec, 0, 3600) } : {}),
    elbowDeg: num(c.elbowDeg),
    kneeDeg: num(c.kneeDeg),
    hipAngleDeg: num(c.hipAngleDeg),
    hipOffset: num(c.hipOffset),
    leanRatio: num(c.leanRatio),
    shrugRatio: num(c.shrugRatio),
    ...(num(c.shoulderDeg) !== undefined ? { shoulderDeg: num(c.shoulderDeg) } : {}),
    ...(num(c.tiltDeg) !== undefined ? { tiltDeg: num(c.tiltDeg) } : {}),
    asymmetry: num(c.asymmetry),
    wobble: num(c.wobble),
    ...(num(c.drift) !== undefined ? { drift: num(c.drift) } : {}),
    ...(clampOptional(c.lockoutDeg, 150, 180) !== undefined ? { lockoutDeg: clampOptional(c.lockoutDeg, 150, 180) } : {}),
    analysedSec: clampOptional(c.analysedSec, 0, 3600),
    analysedFromSec: clampOptional(c.analysedFromSec, 0, 3600),
    samplingGapSec: clampOptional(c.samplingGapSec, 0, 60),
    ...(typeof c.model === 'string' ? { model: c.model.slice(0, 60) } : {}),
    ...(typeof c.judge === 'number' && Number.isFinite(c.judge) ? { judge: c.judge } : {}),
    ...(malformed ? { malformed: true } : {}),
  }
}

/**
 * The athlete's rating, validated.
 *
 * Every validated field is assigned unconditionally. Spreading first and then
 * overriding *conditionally* looks like it preserves unknown fields, but it
 * silently re-admits exactly the malformed values this exists to reject.
 */
function sanitizeForm(f: unknown, repairs: string[]): FormCheck | undefined {
  if (typeof f !== 'object' || f === null) return undefined
  const c = f as Partial<FormCheck> & Record<string, unknown>
  if (typeof c.rating !== 'string' || !FORM_RATINGS.has(c.rating)) {
    // Dropping the whole rating removes evidence, which can only cost credit.
    repairs.push('form.rating')
    return undefined
  }

  const out: FormCheck = { rating: c.rating as FormCheck['rating'] }
  // Confirmation flags: a non-boolean is simply not a confirmation.
  if (typeof c.confirmed === 'boolean') out.confirmed = c.confirmed
  if (typeof c.visualReviewPassed === 'boolean') out.visualReviewPassed = c.visualReviewPassed
  if (typeof c.flightConfirmed === 'boolean') out.flightConfirmed = c.flightConfirmed
  if (typeof c.variantConfirmed === 'boolean') out.variantConfirmed = c.variantConfirmed
  if (typeof c.armsConfirmed === 'boolean') out.armsConfirmed = c.armsConfirmed
  if (c.issues !== undefined) {
    if (!Array.isArray(c.issues)) repairs.push('form.issues')
    else {
      const kept = c.issues.filter((i): i is FormIssue => typeof i === 'string' && FORM_ISSUES.has(i as FormIssue))
      if (kept.length !== c.issues.length) repairs.push('form.issues')
      if (kept.length) out.issues = kept
    }
  }
  if (typeof c.clipKey === 'string') out.clipKey = c.clipKey

  const auto = sanitizeAuto(c.auto, repairs)
  if (auto) out.auto = auto
  return out
}

function clampOptional(v: unknown, lo: number, hi: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : undefined
}

const JOINT_STATES = new Set(['good', 'niggle', 'pain'])
const ENERGY_STATES = new Set(['fresh', 'ok', 'tired'])
const SLEEP_STATES = new Set(['good', 'ok', 'poor'])
const GAP_STATES = new Set(['trained-elsewhere', 'break', 'unsure'])
const REGION_IDS = new Set<BodyRegion>(BODY_REGIONS)

function sanitizeRegions(raw: unknown): BodyRegion[] {
  return Array.isArray(raw)
    ? [...new Set(raw.filter((r): r is BodyRegion => typeof r === 'string' && REGION_IDS.has(r as BodyRegion)))]
    : []
}

/**
 * A check-in drives safety rails, so every field is validated rather than
 * waved through. An imported file claiming `regions: 'elbow'` (a string, not an
 * array) would otherwise be spread into a rail that iterates it per character.
 */
function sanitizeCheckIn(raw: unknown): CheckIn | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const c = raw as Partial<CheckIn>
  if (typeof c.joints !== 'string' || !JOINT_STATES.has(c.joints)) return undefined
  if (typeof c.energy !== 'string' || !ENERGY_STATES.has(c.energy)) return undefined
  if (!isTime(c.at)) return undefined
  const regions = sanitizeRegions(c.regions)
  const out: CheckIn = { joints: c.joints, energy: c.energy, at: c.at }
  if (regions.length) out.regions = regions
  if (typeof c.sleep === 'string' && SLEEP_STATES.has(c.sleep)) out.sleep = c.sleep
  if (typeof c.gap === 'string' && GAP_STATES.has(c.gap)) out.gap = c.gap
  return out
}

function sanitizeSymptoms(raw: unknown): SymptomEvent[] {
  if (!Array.isArray(raw)) return []
  const out: SymptomEvent[] = []
  const ids = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const c = item as Partial<SymptomEvent>
    if (!isTime(c.at)) continue
    if (typeof c.joints !== 'string' || !JOINT_STATES.has(c.joints)) continue
    const id = typeof c.id === 'string' && c.id ? c.id : newId()
    if (ids.has(id)) continue
    ids.add(id)
    const regions = sanitizeRegions(c.regions)
    out.push({
      id,
      at: c.at,
      joints: c.joints,
      ...(regions.length ? { regions } : {}),
      source: typeof c.source === 'string' && SYMPTOM_SOURCES.has(c.source) ? c.source : 'manual',
      ...(typeof c.energy === 'string' && ENERGY_STATES.has(c.energy) ? { energy: c.energy } : {}),
      ...(c.correction === true ? { correction: true } : {}),
      ...(c.correction === true && isTime(c.correctsAt) && c.correctsAt <= c.at ? { correctsAt: c.correctsAt } : {}),
    })
  }
  return out.sort((a, b) => a.at - b.at).slice(-MAX_SYMPTOMS)
}

/** Placement answers are numbers keyed by known item ids; anything else goes. */
function sanitizeAssessment(raw: unknown, skill: SkillId = 'planche'): AssessmentRecord | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const c = raw as Partial<AssessmentRecord>
  if (!isTime(c.at)) return undefined
  // A placement is on one road; one that names another road's step is not this skill's.
  if (!isStepOf(c.placedStepId, skill)) return undefined
  const answers: Record<string, number> = {}
  if (typeof c.answers === 'object' && c.answers !== null) {
    for (const [k, v] of Object.entries(c.answers)) {
      if (typeof k === 'string' && typeof v === 'number' && Number.isFinite(v)) {
        answers[k.slice(0, 40)] = Math.min(3600, Math.max(0, v))
      }
    }
  }
  return {
    at: c.at,
    answers,
    placedStepId: c.placedStepId as StepId,
    confidence:
      c.confidence === 'good' || c.confidence === 'moderate' || c.confidence === 'low' ? c.confidence : 'low',
    gapIds: Array.isArray(c.gapIds)
      ? c.gapIds.filter((g): g is string => typeof g === 'string').slice(0, 8)
      : [],
  }
}

/** What normalizing a saved or imported state did, so nothing is lost silently. */
export interface NormalizeReport {
  sessionsIn: number
  sessionsKept: number
  /** Sessions that could not be kept at all, and why. */
  rejectedSessions: { index: number; reason: string }[]
  /** Byte-for-byte copies of a session already present (same id, same content). */
  duplicateSessions: number
  /** Same id as an earlier session but different content: set aside, not merged. */
  conflictingSessions: number
  /** Kept, but dated past this device's clock — ignored for readiness and goals. */
  futureSessions: number
  setsIn: number
  setsKept: number
  droppedSets: { reason: string; count: number }[]
  /** Kept sets with a field that had to be repaired; they no longer qualify. */
  repairedSets: number
  /** What the gym side dropped or repaired, one plain line each. */
  gymLosses: string[]
}

export function emptyReport(): NormalizeReport {
  return {
    sessionsIn: 0,
    sessionsKept: 0,
    rejectedSessions: [],
    duplicateSessions: 0,
    conflictingSessions: 0,
    futureSessions: 0,
    setsIn: 0,
    setsKept: 0,
    droppedSets: [],
    repairedSets: 0,
    gymLosses: [],
  }
}

/** True when normalizing changed or set aside anything worth telling the athlete. */
export function reportHasLosses(report: NormalizeReport): boolean {
  return (
    report.rejectedSessions.length > 0 ||
    report.conflictingSessions > 0 ||
    report.duplicateSessions > 0 ||
    report.droppedSets.length > 0 ||
    report.repairedSets > 0 ||
    report.gymLosses.length > 0
  )
}

function sanitizeSet(rawSet: unknown, sessionStart: number, report: NormalizeReport): SetLog | null {
  const drop = (reason: string) => {
    const existing = report.droppedSets.find((d) => d.reason === reason)
    if (existing) existing.count += 1
    else report.droppedSets.push({ reason, count: 1 })
    return null
  }
  if (typeof rawSet !== 'object' || rawSet === null) return drop('not a set record')
  const x = rawSet as Partial<SetLog> & Record<string, unknown>
  const exercise = typeof x.exerciseId === 'string' ? EXERCISE_BY_ID[x.exerciseId] : undefined
  if (!exercise) return drop('unknown exercise')
  if (typeof x.value !== 'number' || !Number.isFinite(x.value)) return drop('value is not a number')

  const repairs: string[] = []
  // A set's kind is its exercise's kind. A record claiming otherwise ("seconds"
  // for a hold) is kept as history under the right kind, and flagged.
  const kind = exercise.type
  if (x.kind !== undefined && x.kind !== exercise.type) repairs.push('kind')

  let section: SetLog['section'] = 'main'
  if (x.section !== undefined) {
    if (typeof x.section === 'string' && SECTIONS.has(x.section)) section = x.section as SetLog['section']
    else {
      // Unknown: never default *into* the one section that can earn
      // progression. Strength keeps the number as history.
      repairs.push('section')
      section = 'strength'
    }
  }

  const max = kind === 'hold' ? 3600 : 1000
  if (x.value < 0 || x.value > max) repairs.push('value')
  const form = sanitizeForm(x.form, repairs)

  let assist: AssistType | undefined
  if (x.assist !== undefined) {
    if (typeof x.assist === 'string' && ASSIST_TYPES.has(x.assist as AssistType)) assist = x.assist as AssistType
    else repairs.push('assist')
  }

  let timing: SetTiming | undefined
  if (typeof x.timing === 'object' && x.timing !== null) {
    const t = x.timing as Partial<SetTiming>
    if (typeof t.method === 'string' && TIMING_METHODS.has(t.method)) {
      timing = {
        method: t.method,
        ...(typeof t.allowanceSec === 'number' && Number.isFinite(t.allowanceSec)
          ? { allowanceSec: clampNum(t.allowanceSec, 0, 60, 0) }
          : {}),
        ...(typeof t.allowance === 'string' && TIMING_ALLOWANCES.has(t.allowance) ? { allowance: t.allowance } : {}),
        ...(t.walkMeasured === true ? { walkMeasured: true } : {}),
        ...(t.method === 'video' &&
        typeof t.videoStartSec === 'number' &&
        typeof t.videoEndSec === 'number' &&
        Number.isFinite(t.videoStartSec) &&
        Number.isFinite(t.videoEndSec) &&
        t.videoEndSec > t.videoStartSec
          ? { videoStartSec: clampNum(t.videoStartSec, 0, 3600, 0), videoEndSec: clampNum(t.videoEndSec, 0, 3600, 0) }
          : {}),
      }
    }
  }

  const priorRepairs = Array.isArray(x.repaired)
    ? x.repaired.filter((r): r is string => typeof r === 'string')
    : x.repaired !== undefined
      ? ['repaired']
      : []
  const allRepairs = [...new Set([...priorRepairs, ...repairs])].slice(0, 12)
  if (repairs.length) report.repairedSets += 1

  return {
    exerciseId: exercise.id,
    ...(typeof x.placeId === 'string' && x.placeId ? { placeId: x.placeId } : {}),
    kind,
    value: clampNum(x.value, 0, max, 0),
    ...(typeof x.raw === 'number' && Number.isFinite(x.raw) ? { raw: clampNum(x.raw, 0, 3600, 0) } : {}),
    target: clampNum(x.target, 0, max, 0),
    section,
    at: isTime(x.at) ? x.at : sessionStart,
    ...(x.side === 'left' || x.side === 'right' ? { side: x.side } : {}),
    ...(typeof x.surface === 'string' && TRAINING_SURFACES.has(x.surface as TrainingSurface)
      ? { surface: x.surface as TrainingSurface }
      : {}),
    ...(typeof x.leadInSec === 'number' && Number.isFinite(x.leadInSec)
      ? { leadInSec: clampNum(x.leadInSec, 0, 60, 0) }
      : {}),
    ...(typeof x.clipKey === 'string' ? { clipKey: x.clipKey } : {}),
    ...(isTime(x.formEditedAt) && form ? { formEditedAt: x.formEditedAt } : {}),
    ...(isTime(x.cameraEditedAt) && form?.auto ? { cameraEditedAt: x.cameraEditedAt } : {}),
    ...(isTime(x.timingEditedAt) && timing ? { timingEditedAt: x.timingEditedAt } : {}),
    ...(isTime(x.clipEditedAt) && typeof x.clipKey === 'string' ? { clipEditedAt: x.clipEditedAt } : {}),
    ...(form ? { form } : {}),
    ...(timing ? { timing } : {}),
    ...(typeof x.endReason === 'string' && END_REASONS.has(x.endReason as EndReason)
      ? { endReason: x.endReason as EndReason }
      : {}),
    ...(assist ? { assist } : {}),
    ...(assist && assist !== 'none' && typeof x.assistNote === 'string' && x.assistNote.trim()
      ? { assistNote: x.assistNote.trim().slice(0, 60) } : {}),
    ...(typeof x.recordingOffsetSec === 'number' && Number.isFinite(x.recordingOffsetSec)
      ? { recordingOffsetSec: clampNum(x.recordingOffsetSec, 0, 600, 0) }
      : {}),
    ...(x.light === true ? { light: true } : {}),
    ...(x.calledAtTarget === true ? { calledAtTarget: true } : {}),
    ...(typeof x.rpe === 'number' && Number.isFinite(x.rpe) && x.rpe >= 1 && x.rpe <= 10
      ? { rpe: Math.round(x.rpe * 2) / 2 }
      : {}),
    ...(allRepairs.length ? { repaired: allRepairs } : {}),
  }
}

/**
 * Drop anything that would crash the app downstream, and say what was dropped.
 *
 * An imported file is untrusted input: a session without a `sets` array used
 * to white-screen every screen that sums it. Identity matters as much as shape:
 * four copies of one session inside one backup used to become four sessions —
 * four strategy attempts, a met weekly goal and a quadrupled load ratio, all
 * from one workout. Exact copies are now dropped and same-id sessions with
 * different content are set aside rather than both believed.
 */
function sanitizeSessions(
  raw: unknown,
  report: NormalizeReport,
  tombstones: Set<string>,
  now: number,
): Session[] {
  if (!Array.isArray(raw)) return []
  report.sessionsIn = raw.length
  const out: Session[] = []
  const byId = new Map<string, string>()
  raw.forEach((s, index) => {
    if (typeof s !== 'object' || s === null) {
      report.rejectedSessions.push({ index, reason: 'not a session record' })
      return
    }
    const c = s as Partial<Session> & Record<string, unknown>
    if (!isTime(c.startedAt)) {
      report.rejectedSessions.push({ index, reason: 'start time is not a real date' })
      return
    }
    const startedAt = c.startedAt
    const sets: SetLog[] = []
    // Set-level findings are held per session and counted only if the
    // session is kept: a duplicate copy's bad set is one problem, not two.
    const setReport = emptyReport()
    if (Array.isArray(c.sets)) {
      setReport.setsIn += c.sets.length
      // A set is found by its time (edits, clips, form checks), so a set saved
      // without one gets a time of its own: unique in the session and the same
      // on every load. Every such set once took the session's start, and
      // re-timing one of them re-timed them all.
      const hasTime = (x: unknown) => typeof x === 'object' && x !== null && isTime((x as SetLog).at)
      const taken = new Set<number>(c.sets.filter(hasTime).map((x) => (x as SetLog).at))
      let free = startedAt
      for (const rawSet of c.sets) {
        let fallback = startedAt
        if (!hasTime(rawSet)) {
          while (taken.has(free)) free += 1
          fallback = free
          taken.add(free)
        }
        const set = sanitizeSet(rawSet, fallback, setReport)
        if (set) sets.push(set)
      }
    }
    setReport.setsKept += sets.length
    const checkIn = sanitizeCheckIn(c.checkIn)
    const endedAt = isTime(c.endedAt) && c.endedAt >= startedAt ? c.endedAt : startedAt
    const remaining = c.completion === 'partial' ? readSkillRemainder(c.remaining) : undefined
    const mainRounds = c.plannedMainRounds && typeof c.plannedMainRounds === 'object' && !Array.isArray(c.plannedMainRounds)
      ? Object.fromEntries(Object.entries(c.plannedMainRounds).filter(([id, n]) => Object.hasOwn(EXERCISE_BY_ID, id) && Number.isInteger(n) && n > 0 && n <= 500))
      : {}
    const session: Session = {
      id: typeof c.id === 'string' && c.id ? c.id : newId(),
      ...(typeof c.placeId === 'string' && c.placeId ? { placeId: c.placeId } : {}),
      startedAt,
      endedAt,
      ...(typeof c.pausedMs === 'number' && Number.isFinite(c.pausedMs)
        ? { pausedMs: clampNum(c.pausedMs, 0, Math.max(0, endedAt - startedAt), 0) }
        : {}),
      workoutName: typeof c.workoutName === 'string' ? c.workoutName : 'Session',
      ...(c.workoutName === 'Quick Log' && typeof c.quickName === 'string' && c.quickName.trim() ? { quickName: c.quickName.trim().slice(0, 60) } : {}),
      workoutKind: c.workoutKind === 'template' || c.workoutKind === 'test' || c.workoutKind === 'micro' ? c.workoutKind : 'auto',
      // The top-level step is the planche's; another road's step here is not one.
      stepId: isStepOf(c.stepId, 'planche') ? c.stepId : 'foundations',
      sets,
      rpe: typeof c.rpe === 'number' && Number.isFinite(c.rpe) ? clampNum(c.rpe, 1, 10, 8) : undefined,
      notes: typeof c.notes === 'string' ? c.notes : undefined,
      strategy: typeof c.strategy === 'string' && STRATEGIES.has(c.strategy) ? c.strategy : undefined,
      checkIn,
      ...(isTime(c.savedAt) ? { savedAt: c.savedAt } : {}),
      ...(isTime(c.updatedAt) ? { updatedAt: c.updatedAt } : {}),
      ...(isTime(c.prescriptionUpdatedAt) ? { prescriptionUpdatedAt: c.prescriptionUpdatedAt } : {}),
      ...(c.completion === 'full' || c.completion === 'partial' ? { completion: c.completion } : {}),
      ...(remaining ? { remaining } : {}),
      ...(Object.keys(mainRounds).length ? { plannedMainRounds: mainRounds } : {}),
      ...(typeof c.skippedRounds === 'number' && Number.isInteger(c.skippedRounds) && c.skippedRounds > 0 ? { skippedRounds: Math.min(500, c.skippedRounds) } : {}),
      ...(typeof c.plannedRounds === 'number' && Number.isInteger(c.plannedRounds) && c.plannedRounds >= 0
        ? { plannedRounds: Math.min(500, c.plannedRounds) }
        : {}),
      ...(typeof c.baseTargetSec === 'number' && Number.isFinite(c.baseTargetSec) && c.baseTargetSec > 0
        ? { baseTargetSec: clampNum(c.baseTargetSec, 1, 600, 1) }
        : {}),
      ...(c.retestOffered === true ? { retestOffered: true } : {}),
      ...(c.plannedDeload === true ? { plannedDeload: true } : {}),
      ...(sanitizeSessionSkills(c.skills) ? { skills: sanitizeSessionSkills(c.skills) } : {}),
      ...(sanitizeSessionRoles(c.roles) ? { roles: sanitizeSessionRoles(c.roles) } : {}),
    }
    if (tombstones.has(session.id)) return
    const fingerprint = JSON.stringify(session)
    const seen = byId.get(session.id)
    if (seen !== undefined) {
      if (seen === fingerprint) report.duplicateSessions += 1
      else {
        report.conflictingSessions += 1
        report.rejectedSessions.push({ index, reason: 'same id as an earlier session with different content' })
      }
      return
    }
    byId.set(session.id, fingerprint)
    if (startedAt > now + CLOCK_SKEW_MS) report.futureSessions += 1
    report.setsIn += setReport.setsIn
    report.setsKept += setReport.setsKept
    report.repairedSets += setReport.repairedSets
    for (const dropped of setReport.droppedSets) {
      const existing = report.droppedSets.find((d) => d.reason === dropped.reason)
      if (existing) existing.count += dropped.count
      else report.droppedSets.push({ ...dropped })
    }
    out.push(session)
  })
  report.sessionsKept = out.length
  return out
}

const LINEUP_ROLES = new Set(['lead', 'partner', 'maintenance', 'practice'])

/** What each skill's part of a session was, for known skills and known roles only. */
function sanitizeSessionRoles(raw: unknown): Session['roles'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: NonNullable<Session['roles']> = {}
  for (const [key, value] of Object.entries(raw)) {
    const skill = key as SkillId
    if (SKILL_ID_SET.has(skill) && typeof value === 'string' && LINEUP_ROLES.has(value)) {
      out[skill] = value as NonNullable<Session['roles']>[SkillId]
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** A session's notes for the skills other than the planche, each bound to its own road. */
function sanitizeSessionSkills(raw: unknown): Session['skills'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: NonNullable<Session['skills']> = {}
  for (const [key, value] of Object.entries(raw)) {
    const skill = key as SkillId
    if (!SKILL_ID_SET.has(skill) || skill === 'planche' || typeof value !== 'object' || value === null) continue
    const v = value as Partial<SessionSkill>
    if (!isStepOf(v.stepId, skill)) continue
    out[skill] = {
      stepId: v.stepId,
      ...(typeof v.strategy === 'string' && STRATEGIES.has(v.strategy) ? { strategy: v.strategy } : {}),
      ...(typeof v.baseTargetSec === 'number' && Number.isFinite(v.baseTargetSec) && v.baseTargetSec > 0
        ? { baseTargetSec: clampNum(v.baseTargetSec, 1, 600, 1) }
        : {}),
      ...(v.retestOffered === true ? { retestOffered: true } : {}),
    }
  }
  return Object.keys(out).length ? out : undefined
}

/** Stored progress on the skills other than the planche, each validated against its own road. */
function sanitizeTracks(raw: unknown, startedAt: number): AppState['tracks'] | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: NonNullable<AppState['tracks']> = {}
  for (const [key, value] of Object.entries(raw)) {
    const skill = key as SkillId
    if (!SKILL_ID_SET.has(skill) || skill === 'planche' || typeof value !== 'object' || value === null) continue
    const v = value as Partial<SkillTrack>
    const first = firstStep(skill).id
    const stepId = isStepOf(v.stepId, skill) ? v.stepId : first
    const unlocked = Array.isArray(v.unlocked) ? [...new Set(v.unlocked.filter((id): id is StepId => isStepOf(id, skill)))] : []
    if (!unlocked.includes(first)) unlocked.unshift(first)
    if (!unlocked.includes(stepId)) unlocked.push(stepId)
    const assessment = sanitizeAssessment(v.assessment, skill)
    out[skill] = {
      stepId,
      // A track without a base is anchored where it stands, like an old save.
      baseStepId: isStepOf(v.baseStepId, skill) ? v.baseStepId : stepId,
      unlocked,
      ...(isStepOf(v.goalStepId, skill) ? { goalStepId: v.goalStepId } : {}),
      ...(isRepGoal(skill, v.repGoal) ? { repGoal: v.repGoal } : {}),
      ...(assessment ? { assessment } : {}),
      addedAt: isTime(v.addedAt) ? v.addedAt : startedAt,
    }
  }
  return Object.keys(out).length ? out : undefined
}

function sanitizeSetups(raw: unknown): Record<string, ExerciseSetup> {
  if (typeof raw !== 'object' || raw === null) return {}
  const out: Record<string, ExerciseSetup> = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!EXERCISE_BY_ID[id] || typeof value !== 'object' || value === null) continue
    const v = value as Partial<ExerciseSetup>
    if (typeof v.assist !== 'string' || !ASSIST_TYPES.has(v.assist)) continue
    out[id] = {
      assist: v.assist,
      ...(typeof v.note === 'string' && v.note.trim() ? { note: v.note.trim().slice(0, 80) } : {}),
      updatedAt: isTime(v.updatedAt) ? v.updatedAt : 0,
    }
  }
  return out
}

function sanitizeFieldTimes(raw: unknown): Record<string, number> {
  if (typeof raw !== 'object' || raw === null) return {}
  return Object.fromEntries(
    Object.entries(raw).filter(([k, v]) => typeof k === 'string' && isTime(v)),
  ) as Record<string, number>
}

function stringList(raw: unknown, cap: number): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.length > 0))].slice(-cap) : []
}

/** Coerce anything (old versions, imported files) into a valid AppState. */
export function normalizeState(raw: unknown): AppState {
  return normalizeStateWithReport(raw).state
}

/**
 * Normalize, and report what had to change.
 *
 * Never throws: every nested field is read defensively, because a throw here
 * used to make boot fall back to an empty state that the next save then wrote
 * over the athlete's real data.
 */
export function normalizeStateWithReport(
  raw: unknown,
  now = Date.now(),
): { state: AppState; report: NormalizeReport } {
  const report = emptyReport()
  const base = initialState()
  if (typeof raw !== 'object' || raw === null) return { state: base, report }
  const r = raw as Partial<AppState> & Record<string, unknown>
  const priorVersion = typeof r.version === 'number' ? r.version : 1
  const stepId: StepId = isStepOf(r.stepId, 'planche') ? r.stepId : 'foundations'
  const unlocked = Array.isArray(r.unlocked)
    ? [...new Set(r.unlocked.filter((id): id is StepId => isStepOf(id, 'planche')))]
    : []
  if (!unlocked.includes('foundations')) unlocked.unshift('foundations')
  if (!unlocked.includes(stepId)) unlocked.push(stepId)
  const highestUnlocked = unlocked.reduce<StepId>(
    (highest, id) => (STEP_BY_ID[id].order > STEP_BY_ID[highest].order ? id : highest),
    'foundations',
  )
  const grandfatheredStepId =
    // Any version bump anchors the athlete at what they had already earned.
    // v4 could not store the human "feet stayed unsupported" confirmation, so
    // v5 needed this to avoid revoking steps under stricter evidence; v7
    // tightens evidence again (variant confirmation, repaired records), and
    // this is what keeps that from silently demoting anybody. The floor only
    // ever moves up, and it grants access, not verified evidence.
    priorVersion < CURRENT_STATE_VERSION
      ? highestUnlocked
      : isStepOf(r.grandfatheredStepId, 'planche')
        ? r.grandfatheredStepId
        : undefined

  const rawSettings = (typeof r.settings === 'object' && r.settings !== null ? r.settings : {}) as Partial<Settings>
  const weeklyGoal = clampNum(rawSettings.weeklyGoal, 1, 14, DEFAULT_SETTINGS.weeklyGoal)
  const goalBefore = (() => {
    const raw = rawSettings.goalBefore as { goal?: unknown; until?: unknown } | undefined
    return raw && typeof raw === 'object' && typeof raw.goal === 'number' && Number.isFinite(raw.goal) && typeof raw.until === 'number' && Number.isFinite(raw.until)
      ? { goal: Math.min(14, Math.max(1, Math.round(raw.goal))), until: raw.until }
      : undefined
  })()
  // Every goal change, so each finished week keeps the goal it was trained
  // under. A save from before the history implies one from `goalBefore`.
  const goalHistory =
    sanitizeGoalHistory(rawSettings.goalHistory) ?? (goalBefore ? goalHistoryOf({ weeklyGoal, goalBefore }) : undefined)
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...rawSettings,
    // Numeric settings come from an editable file; a zero or NaN here would
    // stall loops and divide-by-zero their way across the whole UI.
    weeklyGoal,
    sessionMinutes: clampNum(rawSettings.sessionMinutes, 5, 120, DEFAULT_SETTINGS.sessionMinutes),
    restMainSec: clampNum(rawSettings.restMainSec, 15, 600, DEFAULT_SETTINGS.restMainSec),
    restAccessorySec: clampNum(rawSettings.restAccessorySec, 10, 600, DEFAULT_SETTINGS.restAccessorySec),
    stopLatencySec: clampNum(rawSettings.stopLatencySec, 0, 5, DEFAULT_SETTINGS.stopLatencySec),
    volume: clampNum(rawSettings.volume, 0, 1, DEFAULT_SETTINGS.volume),
    // An unrecognised unit would silently make the whole app read imperial.
    units: rawSettings.units === 'imperial' ? 'imperial' : 'metric',
    theme:
      rawSettings.theme === 'light' || rawSettings.theme === 'system' ? rawSettings.theme : DEFAULT_SETTINGS.theme,
    sound: typeof rawSettings.sound === 'boolean' ? rawSettings.sound : DEFAULT_SETTINGS.sound,
    voice: typeof rawSettings.voice === 'boolean' ? rawSettings.voice : DEFAULT_SETTINGS.voice,
    warmup: typeof rawSettings.warmup === 'boolean' ? rawSettings.warmup : DEFAULT_SETTINGS.warmup,
    beeps: typeof rawSettings.beeps === 'boolean' ? rawSettings.beeps : DEFAULT_SETTINGS.beeps,
    recordForm: typeof rawSettings.recordForm === 'boolean' ? rawSettings.recordForm : DEFAULT_SETTINGS.recordForm,
    autoAnalyze: typeof rawSettings.autoAnalyze === 'boolean' ? rawSettings.autoAnalyze : DEFAULT_SETTINGS.autoAnalyze,
    liveCues: typeof rawSettings.liveCues === 'boolean' ? rawSettings.liveCues : DEFAULT_SETTINGS.liveCues,
    phoneWithinReach:
      typeof rawSettings.phoneWithinReach === 'boolean'
        ? rawSettings.phoneWithinReach
        : DEFAULT_SETTINGS.phoneWithinReach,
    soundThroughSilent: rawSettings.soundThroughSilent === true,
    trackBodyweight: rawSettings.trackBodyweight === true,
    // A measurement or nothing: anything else falls back to the assumed walk.
    // A calibration or nothing: outside the plausible band it falls back to
    // the uncalibrated reference rather than becoming one.
    lockoutDeg:
      typeof rawSettings.lockoutDeg === 'number' && rawSettings.lockoutDeg >= 160 && rawSettings.lockoutDeg <= 180
        ? rawSettings.lockoutDeg
        : undefined,
    lockoutCalibratedAt:
      typeof rawSettings.lockoutCalibratedAt === 'number' && Number.isFinite(rawSettings.lockoutCalibratedAt)
        ? rawSettings.lockoutCalibratedAt
        : undefined,
    walkBackSec:
      typeof rawSettings.walkBackSec === 'number' && Number.isFinite(rawSettings.walkBackSec)
        ? Math.min(WALK_BACK_MAX_SEC, Math.max(WALK_BACK_MIN_SEC, rawSettings.walkBackSec))
        : undefined,
    // Validated day by day; an unknown skill or weekday is dropped, not kept.
    weekPlan: sanitizeWeekPlan(rawSettings.weekPlan),
    goalBefore,
    goalHistory,
  }
  // One-time migration: anyone still carrying the old optimistic default gets
  // the realistic one. Deliberate choices made after this are left alone.
  if (priorVersion < 3 && LEGACY_LATENCIES.includes(settings.stopLatencySec)) {
    settings.stopLatencySec = DEFAULT_SETTINGS.stopLatencySec
  }

  // Read nested profile fields only through validated values: a malformed
  // `equipment` object once made `.includes` throw here, and that single throw
  // turned a recoverable save into an empty app.
  const rawProfile = (typeof r.profile === 'object' && r.profile !== null ? r.profile : {}) as Partial<Profile>
  const equipment = (() => {
    const valid = Array.isArray(rawProfile.equipment)
      ? [...new Set(rawProfile.equipment.filter((e): e is EquipmentId => typeof e === 'string' && EQUIPMENT_IDS.has(e as EquipmentId)))]
      : []
    return valid.length ? valid : (['floor'] as EquipmentId[])
  })()
  const preferredSurface: TrainingSurface =
    typeof rawProfile.preferredSurface === 'string' &&
    TRAINING_SURFACES.has(rawProfile.preferredSurface as TrainingSurface) &&
    (rawProfile.preferredSurface !== 'parallettes' || equipment.includes('parallettes'))
      ? (rawProfile.preferredSurface as TrainingSurface)
      : equipment.includes('parallettes') && !equipment.includes('floor')
        ? 'parallettes'
        : 'floor'

  const startedAt = isTime(r.startedAt) ? r.startedAt : now
  const tracks = sanitizeTracks(r.tracks, startedAt)
  // The skills trained, in the athlete's order. Only skills with a road here
  // can be listed: a name with no track behind it would train from nowhere.
  const skills = (() => {
    if (!Array.isArray(rawProfile.skills)) return undefined
    const listed = [
      ...new Set(
        rawProfile.skills.filter(
          (id): id is SkillId => SKILL_ID_SET.has(id as SkillId) && (id === 'planche' || Boolean(tracks?.[id as SkillId])),
        ),
      ),
    ]
    return listed.length ? listed : undefined
  })()

  const tombstones = stringList(r.deletedSessionIds, MAX_TOMBSTONES)
  const sessions = sanitizeSessions(r.sessions, report, new Set(tombstones), now)
  const legacyEpoch = `legacy-${typeof r.startedAt === 'number' ? Math.round(r.startedAt) : 0}`

  // The gym side reports what it could not keep, so those losses are
  // quarantined like the skill side's instead of vanishing.
  const { gym, losses: gymLosses } = sanitizeGymReport(r.gym)
  report.gymLosses = gymLosses
  const state: AppState = {
    version: CURRENT_STATE_VERSION,
    onboarded: Boolean(r.onboarded),
    name: typeof r.name === 'string' ? r.name : '',
    startedAt,
    lastBackupAt: isTime(r.lastBackupAt) ? r.lastBackupAt : undefined,
    measureSnoozedAt: isTime(r.measureSnoozedAt) ? r.measureSnoozedAt : undefined,
    ...(sanitizeAssessment(r.assessment) ? { assessment: sanitizeAssessment(r.assessment) } : {}),
    stepId,
    // Older saves predate this field and their placement is unrecoverable, so
    // anchor at the current step: never demote someone who is already there.
    baseStepId: isStepOf(r.baseStepId, 'planche') ? r.baseStepId : stepId,
    ...(grandfatheredStepId ? { grandfatheredStepId } : {}),
    unlocked,
    sessions,
    prs:
      typeof r.prs === 'object' && r.prs !== null
        ? Object.fromEntries(
            Object.entries(r.prs).flatMap(([id, rawPr]) => {
              if (
                !EXERCISE_BY_ID[id] ||
                typeof rawPr !== 'object' ||
                rawPr === null ||
                typeof rawPr.value !== 'number' ||
                !Number.isFinite(rawPr.value) ||
                !isTime(rawPr.at)
              ) {
                return []
              }
              const bySurface =
                typeof rawPr.bySurface === 'object' && rawPr.bySurface !== null
                  ? Object.fromEntries(
                      Object.entries(rawPr.bySurface).filter(
                        ([surface, mark]) =>
                          TRAINING_SURFACES.has(surface as TrainingSurface) &&
                          typeof mark === 'object' &&
                          mark !== null &&
                          typeof mark.value === 'number' &&
                          Number.isFinite(mark.value) &&
                          isTime(mark.at),
                      ),
                    )
                  : {}
              return [[id, { value: rawPr.value, at: rawPr.at, ...(Object.keys(bySurface).length ? { bySurface } : {}) }]]
            }),
          )
        : {},
    achievementVersion:
      typeof r.achievementVersion === 'number' && Number.isFinite(r.achievementVersion)
        ? Math.min(ACHIEVEMENT_VERSION, Math.max(0, Math.floor(r.achievementVersion)))
        : 0,
    achievements:
      typeof r.achievements === 'object' && r.achievements !== null
        ? Object.fromEntries(Object.entries(r.achievements).filter(([, at]) => isTime(at)))
        : {},
    videoLinks:
      typeof r.videoLinks === 'object' && r.videoLinks !== null
        ? Object.fromEntries(
            // A pinned demo belongs to a skill movement or a gym one: both catalogues' ids are kept.
            Object.entries(r.videoLinks).filter(
              ([id, url]) => Boolean(EXERCISE_BY_ID[id] || GYM_EXERCISE_BY_ID[id]) && typeof url === 'string',
            ),
          )
        : {},
    profile: {
      equipment,
      heightCm: clampOptional(rawProfile.heightCm, 100, 250),
      injuryNote: typeof rawProfile.injuryNote === 'string' ? rawProfile.injuryNote : undefined,
      // Never bounded by this device's clock: a phone that booted in 2001 once
      // rewrote 2010 to 2001 for good, and a teenager read as 25 from then on.
      // The stored year is kept; the youth rules read it against `now`.
      birthYear: clampOptional(rawProfile.birthYear, 1920, MAX_BIRTH_YEAR),
      trainingAgeMonths: clampOptional(rawProfile.trainingAgeMonths, 0, 1200),
      preferredSurface,
      goalStepId: isStepOf(rawProfile.goalStepId, 'planche') ? rawProfile.goalStepId : 'straddle',
      ...(skills ? { skills } : {}),
    },
    measurements: Array.isArray(r.measurements)
      ? r.measurements
          .filter(
            (m): m is Measurement => typeof m === 'object' && m !== null && isTime((m as Measurement).at),
          )
          .map((m) => ({
            at: m.at,
            weightKg: clampOptional(m.weightKg, 20, 400),
            heightCm: clampOptional(m.heightCm, 100, 250),
          }))
          .sort((a, b) => a.at - b.at)
      : [],
    settings,
    rev: typeof r.rev === 'number' && Number.isInteger(r.rev) && r.rev >= 0 ? r.rev : 0,
    // Saves that predate epochs get a deterministic one, so two tabs opening
    // the same old save agree on which dataset they hold.
    epoch: typeof r.epoch === 'string' && r.epoch ? r.epoch : legacyEpoch,
    retiredEpochs: stringList(r.retiredEpochs, MAX_RETIRED_EPOCHS),
    fieldTimes: sanitizeFieldTimes(r.fieldTimes),
    deletedSessionIds: tombstones,
    symptoms: sanitizeSymptoms(r.symptoms),
    setups: sanitizeSetups(r.setups),
    ...(r.skillRoutines ? { skillRoutines: readSkillRoutines(r.skillRoutines) } : {}),
    ...(tracks ? { tracks } : {}),
    ...(gym ? { gym } : {}),
  }
  state.prs = reconcileAssistedRecords(state.prs, sessions)
  return { state, report }
}

/** How boot went — drives the recovery screen and whether saving is allowed yet. */
export type BootPhase = 'ready' | 'checking-backup' | 'unreadable'

export interface BootInfo {
  phase: BootPhase
  /** Present when the saved data could not be read; the exact bytes are quarantined. */
  failure?: { reason: string; bytes: number }
}

interface LoadResult {
  state: AppState
  /** Primary storage held nothing. */
  empty: boolean
  /** Primary storage held something that could not be read at all. */
  failed?: string
  rawBytes?: number
  /** Primary storage was written by a newer version of the app: shown, never written over. */
  newer?: boolean
}

/**
 * Whether saved data comes from a newer version of the app than this one.
 * This build cannot know that version's fields, so normalizing would strip
 * them, and writing the result back would lose them for good.
 */
export function isNewerSave(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const version = Number((raw as { version?: unknown }).version)
  return Number.isFinite(version) && version > CURRENT_STATE_VERSION
}

/** Training worth protecting: a finished setup, or anything logged. */
function hasSubstance(state: AppState): boolean {
  return state.onboarded || state.sessions.length > 0 || (state.gym?.sessions.length ?? 0) > 0
}

/** Logged training: skill sessions, gym sessions or body measurements. */
function hasHistory(state: AppState): boolean {
  return state.sessions.length > 0 || (state.gym?.sessions.length ?? 0) > 0 || state.measurements.length > 0
}

/** How much a dataset holds, for deciding between two unrelated ones: history, then setup, then nothing. */
function substanceRank(state: AppState): number {
  return state.sessions.length > 0 || (state.gym?.sessions.length ?? 0) > 0 ? 2 : state.onboarded ? 1 : 0
}

function quarantine(raw: string, reason: string) {
  try {
    localStorage.setItem(QUARANTINE_KEY, JSON.stringify({ at: Date.now(), reason, raw }))
    return true
  } catch {
    return false
  }
}

/** The quarantined original, if one is being kept. */
export function quarantinedData(): { at: number; reason: string; raw: string } | null {
  try {
    const stored = localStorage.getItem(QUARANTINE_KEY)
    if (!stored) return null
    const parsed = JSON.parse(stored)
    return typeof parsed?.raw === 'string' && typeof parsed?.at === 'number'
      ? { at: parsed.at, reason: typeof parsed.reason === 'string' ? parsed.reason : 'unreadable', raw: parsed.raw }
      : null
  } catch {
    return null
  }
}

export function clearQuarantine(): void {
  try {
    localStorage.removeItem(QUARANTINE_KEY)
  } catch {
    /* nothing to clear */
  }
}

function loadState(): LoadResult {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(STORAGE_KEY)
  } catch {
    return { state: initialState(), empty: true }
  }
  if (!raw) return { state: initialState(), empty: true }
  try {
    const parsed = JSON.parse(raw)
    if (isNewerSave(parsed)) {
      // Shown as far as this version can read it; nothing is written, so the
      // newer version's fields stay on disk. No snapshot or quarantine either:
      // nothing here is about to change.
      return { state: normalizeState(parsed), empty: false, newer: true }
    }
    const { state: normalized, report } = normalizeStateWithReport(parsed)
    const next = reconcileAchievements(normalized)

    // Upgrades are the moment data is most at risk. Snapshot what was on disk
    // before this version rewrites it.
    const priorVersion = typeof parsed?.version === 'number' ? parsed.version : 1
    if (priorVersion !== next.version) {
      try {
        localStorage.setItem(BACKUP_KEY, raw)
      } catch {
        /* a full disk should not block the upgrade */
      }
    }
    // Repairs are conservative, but conservative is not lossless: keep the
    // exact original bytes whenever normalizing dropped or repaired anything.
    if (reportHasLosses(report)) {
      quarantine(raw, 'Some saved records needed repair when this version loaded them.')
      console.warn('Fitness Lab: saved data needed repair; the original was kept aside.', report)
    }
    return { state: next, empty: false }
  } catch (err) {
    // Unreadable. Keep the bytes before anything can overwrite them.
    quarantine(raw, err instanceof Error ? err.message : 'unreadable')
    return {
      state: initialState(),
      empty: false,
      failed: err instanceof Error ? err.message : 'unreadable',
      rawBytes: raw.length,
    }
  }
}

/** The pre-upgrade snapshot, if one exists. */
export function previousBackup(): { json: string; sessions: number } | null {
  try {
    const raw = localStorage.getItem(BACKUP_KEY)
    if (!raw) return null
    const p = JSON.parse(raw)
    return { json: raw, sessions: Array.isArray(p?.sessions) ? p.sessions.length : 0 }
  } catch {
    return null
  }
}

/**
 * Remove every recovery copy this app keeps outside the main state.
 *
 * A reset that said "permanently deleted" while the pre-upgrade snapshot sat
 * in storage — and the error screen offered to restore it — was a promise the
 * app could not keep. Resolves which stores could not be cleared.
 */
export async function eraseRecoveryCopies(): Promise<{ failed: string[] }> {
  const failed: string[] = []
  for (const key of [BACKUP_KEY, QUARANTINE_KEY]) {
    try {
      localStorage.removeItem(key)
    } catch {
      failed.push(key)
    }
  }
  failed.push(...forgetUnfinishedWork().failed)
  if (!(await clearMirror())) failed.push('on-device backup')
  return { failed }
}

/**
 * Drop the unfinished skill session, the unfinished gym session and the note
 * of what follows today's opener. They belong to the dataset that was there:
 * after a reset or an import, a resumed draft would save the old dataset's
 * work into the new one. Returns the keys that could not be removed.
 */
export function forgetUnfinishedWork(): { failed: string[] } {
  const failed: string[] = []
  for (const key of UNFINISHED_WORK_KEYS) {
    try {
      localStorage.removeItem(key)
    } catch {
      failed.push(key)
    }
  }
  try {
    globalThis.sessionStorage?.removeItem('planchelab.nextBlock')
  } catch {
    failed.push('tab’s next gym block')
  }
  return { failed }
}

/** Rebuild PRs / unlocks / achievements by replaying history (after deletes/imports). */
export function rebuildDerivedState(state: AppState, sessions = state.sessions): AppState {
  const startingCandidates = [state.baseStepId, state.grandfatheredStepId].filter((id): id is StepId =>
    isStepOf(id, 'planche'),
  )
  const base = startingCandidates.reduce<StepId>(
    (highest, id) => (STEP_BY_ID[id].order > STEP_BY_ID[highest].order ? id : highest),
    'foundations',
  )
  // Where the athlete had chosen to stand on each road. A step below the
  // highest unlocked one is a deliberate choice, and survives the replay.
  const selected = trackedSkills(state).map((skill) => {
    const track = trackOf(state, skill)
    const chosen = STEP_BY_ID[track.stepId]
    return {
      skill,
      stepId: track.stepId,
      intentionalLower: track.unlocked.some((id) => (STEP_BY_ID[id]?.order ?? -1) > (chosen?.order ?? 0)),
    }
  })
  // Every other road rewinds to its own base, exactly as the planche does.
  const tracks = state.tracks
    ? (Object.fromEntries(
        Object.entries(state.tracks).map(([skill, track]) => [
          skill,
          { ...track, stepId: track.baseStepId, unlocked: roadUpTo(track.baseStepId) },
        ]),
      ) as NonNullable<AppState['tracks']>)
    : undefined
  let acc: AppState = {
    ...state,
    sessions: [],
    prs: {},
    achievementVersion: ACHIEVEMENT_VERSION,
    achievements: {},
    stepId: base,
    unlocked: roadUpTo(base),
    ...(tracks ? { tracks } : {}),
  }
  for (const s of [...sessions].sort((a, b) => a.startedAt - b.startedAt)) {
    acc = applySession(acc, s).next
  }
  for (const choice of selected) {
    if (choice.intentionalLower && trackOf(acc, choice.skill).unlocked.includes(choice.stepId)) {
      acc = withTrack(acc, choice.skill, { stepId: choice.stepId })
    }
  }
  return acc
}

/**
 * Recheck saved history once when the achievement catalog changes. Existing
 * timestamps win; newly introduced badges use the first historical session
 * at which their rule became true instead of waiting for another workout.
 * Badges whose rule was *corrected* are the exception — see
 * REVALIDATED_ACHIEVEMENTS — and are re-derived from history.
 */
export function reconcileAchievements(state: AppState): AppState {
  if (state.achievementVersion >= ACHIEVEMENT_VERSION) return state
  if (state.sessions.length === 0) return { ...state, achievementVersion: ACHIEVEMENT_VERSION }

  const replayed = rebuildDerivedState({ ...state, achievementVersion: ACHIEVEMENT_VERSION })
  const revalidate = new Set(
    Object.entries(REVALIDATED_ACHIEVEMENTS)
      .filter(([version]) => Number(version) > state.achievementVersion && Number(version) <= ACHIEVEMENT_VERSION)
      .flatMap(([, ids]) => ids),
  )
  const kept = Object.fromEntries(Object.entries(state.achievements).filter(([id]) => !revalidate.has(id)))
  const corrected = Object.fromEntries(Object.entries(replayed.achievements).filter(([id]) => revalidate.has(id)))
  return {
    ...state,
    achievementVersion: ACHIEVEMENT_VERSION,
    achievements: { ...replayed.achievements, ...kept, ...corrected },
  }
}

/**
 * Deliberately place the athlete at a later step without pretending the road
 * was verified. Earlier steps become selectable, while PRs, achievements and
 * filmed evidence remain untouched. Raising the base step makes the choice
 * survive history rebuilds; moving back later never lowers that floor.
 */
export function skipToStep(state: AppState, stepId: StepId): AppState {
  const target = STEP_BY_ID[stepId]
  if (!target) return state
  const track = trackOf(state, target.skill)
  const currentBase = STEP_BY_ID[track.baseStepId] ?? firstStep(target.skill)
  const baseStepId = target.order > currentBase.order ? target.id : currentBase.id
  const unlocked = stepsOf(target.skill)
    .filter((step) => track.unlocked.includes(step.id) || step.order <= target.order)
    .map((step) => step.id)
  return withTrack(state, target.skill, { stepId: target.id, baseStepId, unlocked })
}

/** A symptom report as the reducer accepts it; the id is assigned here. */
export type SymptomInput = Omit<SymptomEvent, 'id'> & { id?: string }

export type Action =
  | { type: 'SET_SKILL_ROUTINE'; id: string; routine?: SkillRoutine; expectedEpoch?: string }
  | { type: 'SAVE_SESSION'; session: Session; resumeFrom?: number; expectedEpoch?: string }
  | { type: 'REVISE_SKILL_REMAINDER'; sessionId: string; from: number; expectedEpoch?: string; remaining?: Session['remaining']; skipped: number }
  | { type: 'DELETE_SESSION'; id: string }
  | { type: 'SET_SETTINGS'; patch: Partial<Settings> }
  /** Set (or, with nothing left in it, clear) the athlete's week plan. */
  | { type: 'SET_WEEK_PLAN'; plan: unknown }
  | { type: 'SET_STEP'; stepId: StepId }
  | { type: 'SKIP_TO_STEP'; stepId: StepId }
  | {
      type: 'COMPLETE_ONBOARDING'
      name: string
      stepId: StepId
      weeklyGoal: number
      /** Minutes per session; absent keeps the default. */
      sessionMinutes?: number
      profile: Profile
      units: Units
      weightKg?: number
      heightCm?: number
      /** Absent when the athlete skipped the placement interview. */
      assessment?: AssessmentRecord
      /** Joint reports made during onboarding, so they reach the first session's rails. */
      symptoms?: SymptomInput[]
      /** The skills chosen, focus first. Absent = the planche alone. */
      skills?: SkillId[]
      /** Where each chosen skill other than the planche was placed. */
      placements?: Partial<Record<SkillId, { stepId: StepId; assessment?: AssessmentRecord; goalStepId?: StepId }>>
    }
  /** Start training a skill, placed on its road. Adds it to the end of the athlete's order. */
  | { type: 'ADD_SKILL'; skill: SkillId; stepId?: StepId; assessment?: AssessmentRecord; goalStepId?: StepId }
  /** The skills trained, in priority order (focus first). A skill left out keeps its progress. */
  | { type: 'SET_SKILLS'; skills: SkillId[] }
  /** The long-term destination on one road (the step's own skill). */
  | { type: 'SET_GOAL'; stepId: StepId }
  | { type: 'SET_REP_GOAL'; skill: SkillId; exerciseId: string }
  | { type: 'SET_VIDEO'; exerciseId: string; url: string | null }
  | { type: 'LOG_MEASUREMENT'; weightKg?: number; heightCm?: number }
  | { type: 'SNOOZE_MEASURE' }
  | { type: 'SET_PROFILE'; patch: Partial<Profile> }
  | { type: 'SET_NAME'; name: string }
  | { type: 'STAMP_BACKUP'; at: number }
  | { type: 'RECORD_SYMPTOM'; event: SymptomInput }
  | {
      /** Attach or correct a saved set's form evidence, e.g. a later gallery check. */
      type: 'UPDATE_SET_FORM'
      sessionId: string
      setAt: number
      form: FormCheck
      source?: SetReviewSource
    }
  /** Re-time a saved hold, e.g. from the video later. Values feed records, so history is replayed. */
  | { type: 'UPDATE_SET_TIMING'; sessionId: string; setAt: number; value: number; timing: SetTiming }
  /** A clip that finished saving after its session did. Evidence-neutral: no replay needed. */
  | { type: 'ATTACH_SET_CLIP'; sessionId: string; setAt: number; clipKey: string }
  | { type: 'SET_SETUP'; exerciseId: string; setup: Omit<ExerciseSetup, 'updatedAt'> | null }
  /** Everything on the gym side (state v9): sessions, locations, preferences. */
  | { type: 'GYM'; op: GymOp; expectedEpoch?: string }
  | { type: 'MERGE_EXTERNAL'; incoming: AppState }
  /** Wholesale replacement: a mirror restore, sample data, or an unguarded legacy caller. */
  | { type: 'REPLACE'; state: AppState; reason?: 'restore' | 'sample' }
  /** An import, applied only if nothing changed since it was staged. */
  | { type: 'IMPORT_REPLACE'; state: AppState; expectedRev: number }
  | { type: 'RESET' }

/** The field-time key for a skill's place on its road: `step` for the planche, as it always was. */
function stepField(skill: SkillId): string {
  return skill === 'planche' ? 'step' : `track.${skill}`
}

/**
 * A change of weekly goal, remembering the goal the finished weeks were
 * trained under. Changed again in the same week, the remembered goal is still
 * the one from before that week.
 */
function goalChange(state: AppState, goal: number, at = Date.now()): Partial<Settings> {
  if (!Number.isFinite(goal) || goal === state.settings.weeklyGoal) return {}
  const prior = state.settings.goalBefore
  const sameWeek = prior !== undefined && weekStart(prior.until) === weekStart(at)
  return {
    weeklyGoal: goal,
    // Kept for older builds, which read only this.
    goalBefore: { goal: sameWeek ? prior.goal : state.settings.weeklyGoal, until: at },
    // What the streak reads: every change, so no finished week is re-judged.
    goalHistory: goalHistoryWith(state.settings, goal, at),
  }
}

function stamp(state: AppState, keys: string[], at = Date.now()): Record<string, number> {
  const times = { ...(state.fieldTimes ?? {}) }
  // Setup, edits and storage events can share a millisecond. A subsequent
  // local write must still be newer than the version it changed.
  for (const key of keys) times[key] = Math.min(MAX_TIME, Math.max(at, (times[key] ?? 0) + 1))
  return times
}

function appendSymptom(state: AppState, input: SymptomInput): AppState {
  const existing = state.symptoms ?? []
  // The same answer arriving twice (a re-render, a resumed draft) is one report.
  if (existing.some((e) => e.at === input.at && e.source === input.source && e.joints === input.joints &&
    Boolean(e.correction) === Boolean(input.correction) && e.correctsAt === input.correctsAt)) return state
  const regions = (input.regions ?? []).filter((r) => REGION_IDS.has(r))
  const event: SymptomEvent = {
    id: input.id ?? newId(),
    at: input.at,
    joints: input.joints,
    ...(regions.length ? { regions: [...new Set(regions)] } : {}),
    source: input.source,
    ...(input.energy ? { energy: input.energy } : {}),
    ...(input.correction ? { correction: true } : {}),
    ...(input.correction && isTime(input.correctsAt) && input.correctsAt <= input.at ? { correctsAt: input.correctsAt } : {}),
  }
  return {
    ...state,
    symptoms: [...existing, event].sort((a, b) => a.at - b.at).slice(-MAX_SYMPTOMS),
  }
}

/**
 * Fold another tab's write into this one.
 *
 * The old merge added and replaced sessions by id and ignored everything else,
 * which lost two kinds of update: a deletion (the stale tab still had the
 * session, wrote it back, and it came back to life) and any setting changed in
 * the other tab (the stale tab's next write reverted it). Now:
 * - a different dataset (reset/import elsewhere) is adopted or refused by
 *   epoch, never merged;
 * - sessions merge by id, minus tombstones from either side;
 * - user-editable fields merge per field, newest write wins.
 */
export function mergeExternalState(local: AppState, incoming: AppState): AppState {
  const localEpoch = local.epoch
  const incomingEpoch = incoming.epoch
  if (localEpoch && incomingEpoch && localEpoch !== incomingEpoch) {
    const adopt = (): AppState => ({
      ...incoming,
      retiredEpochs: [...new Set([...(incoming.retiredEpochs ?? []), localEpoch])].slice(-MAX_RETIRED_EPOCHS),
      rev: Math.max(local.rev ?? 0, incoming.rev ?? 0),
    })
    // A fresh object makes the persistence effect rewrite ours, so a stale
    // write does not stay in storage.
    const keep = (): AppState => ({ ...local })
    const incomingIsStale = local.retiredEpochs?.includes(incomingEpoch) ?? false
    const localIsStale = incoming.retiredEpochs?.includes(localEpoch) ?? false
    // The other tab reset, imported or loaded samples: this dataset is gone.
    if (localIsStale && !incomingIsStale) return adopt()
    // A tab still holding a dataset this one replaced must not merge back in.
    if (incomingIsStale && !localIsStale) return keep()
    // Unrelated datasets: one with history outranks one with only a setup,
    // which outranks an untouched placeholder. The empty state a tab shows
    // while it boots once won on epoch order alone and replaced a full
    // history. (A reset is not this case: it retires the old epoch above.)
    const localRank = substanceRank(local)
    const incomingRank = substanceRank(incoming)
    if (localRank !== incomingRank) return incomingRank > localRank ? adopt() : keep()
    // Two replacements raced. Any consistent rule converges; the epoch order is
    // one every tab computes identically, so they cannot ping-pong forever.
    return incomingEpoch > localEpoch ? adopt() : keep()
  }

  const tombstones = [...new Set([...(local.deletedSessionIds ?? []), ...(incoming.deletedSessionIds ?? [])])].slice(
    -MAX_TOMBSTONES,
  )
  const dead = new Set(tombstones)
  const byId = new Map<string, Session>()
  for (const s of local.sessions) if (!dead.has(s.id)) byId.set(s.id, s)
  let sessionsChanged = local.sessions.some((s) => dead.has(s.id))
  for (const s of incoming.sessions) {
    if (dead.has(s.id)) continue
    const current = byId.get(s.id)
    const merged = current ? mergeSkillSession(current, s) : s
    if (merged !== current) {
      byId.set(s.id, merged)
      sessionsChanged = true
    }
  }

  const lt = local.fieldTimes ?? {}
  const it = incoming.fieldTimes ?? {}
  const newer = (key: string) => (it[key] ?? 0) > (lt[key] ?? 0)
  const fieldTimes = { ...lt }
  let fieldsChanged = false
  const settings = { ...local.settings }
  for (const key of Object.keys(incoming.settings) as (keyof Settings)[]) {
    if (key === 'goalHistory') continue
    if (newer(`settings.${key}`) && settings[key] !== incoming.settings[key]) {
      ;(settings as Record<string, unknown>)[key] = incoming.settings[key]
      fieldTimes[`settings.${key}`] = it[`settings.${key}`]
      fieldsChanged = true
    }
  }
  // Every goal change either tab made, by its time: the newer list alone
  // would drop the other tab's change and re-judge the weeks it covered.
  const goalHistory = mergeGoalHistory(local.settings.goalHistory, incoming.settings.goalHistory)
  if (goalHistory !== local.settings.goalHistory) {
    settings.goalHistory = goalHistory
    fieldsChanged = true
  }
  // Finishing setup is one-way, and the dataset began when either tab first
  // had it: a tab still on the welcome screen once wrote `onboarded: false`
  // over a setup finished in another.
  const onboarded = local.onboarded || incoming.onboarded
  const startedAt = Math.min(local.startedAt, incoming.startedAt)
  if (onboarded !== local.onboarded || startedAt !== local.startedAt) fieldsChanged = true
  const profile = { ...local.profile }
  for (const key of new Set([...Object.keys(incoming.profile), ...Object.keys(local.profile)]) as Set<keyof Profile>) {
    if (newer(`profile.${key}`) && JSON.stringify(profile[key]) !== JSON.stringify(incoming.profile[key])) {
      ;(profile as Record<string, unknown>)[key] = incoming.profile[key]
      fieldTimes[`profile.${key}`] = it[`profile.${key}`]
      fieldsChanged = true
    }
  }
  const videoLinks = { ...local.videoLinks }
  for (const key of new Set([...Object.keys(incoming.videoLinks), ...Object.keys(local.videoLinks)])) {
    if (newer(`videoLinks.${key}`) && videoLinks[key] !== incoming.videoLinks[key]) {
      if (incoming.videoLinks[key]) videoLinks[key] = incoming.videoLinks[key]
      else delete videoLinks[key]
      fieldTimes[`videoLinks.${key}`] = it[`videoLinks.${key}`]
      fieldsChanged = true
    }
  }
  const setups = { ...(local.setups ?? {}) }
  const incomingSetups = new Set([...Object.keys(incoming.setups ?? {}),
    ...Object.keys(it).filter((key) => key.startsWith('setup.')).map((key) => key.slice('setup.'.length))])
  for (const id of incomingSetups) {
    const key = `setup.${id}`
    const ours = setups[id], theirs = incoming.setups?.[id]
    const localAt = lt[key] ?? ours?.updatedAt ?? -1
    const otherAt = it[key] ?? theirs?.updatedAt ?? -1
    // At the same instant a deliberate removal wins; two edits use a stable tie-break.
    if (otherAt < localAt || (otherAt === localAt && (!ours || (theirs && stableJson(theirs) <= stableJson(ours))))) continue
    if (theirs) setups[id] = theirs
    else delete setups[id]
    fieldTimes[key] = otherAt
    fieldsChanged = true
  }
  const skillRoutines = { ...local.skillRoutines }
  const routineKeys = new Set([...Object.keys(incoming.skillRoutines ?? {}),
    ...Object.keys(it).filter((key) => key.startsWith('skillRoutine.')).map((key) => key.slice('skillRoutine.'.length))])
  for (const id of routineKeys) {
    if (!validRoutineId(id)) continue
    const key = 'skillRoutine.' + id
    const ours = skillRoutines[id], theirs = incoming.skillRoutines?.[id]
    const localAt = lt[key] ?? (ours ? 0 : -1), otherAt = it[key] ?? 0
    if (otherAt < localAt || (otherAt === localAt && (!ours || (theirs && stableJson(theirs) <= stableJson(ours))))) continue
    if (theirs) skillRoutines[id] = theirs
    else delete skillRoutines[id]
    fieldTimes[key] = otherAt
    fieldsChanged = true
  }
  let name = local.name
  if (newer('name') && incoming.name !== local.name) {
    name = incoming.name
    fieldTimes.name = it.name
    fieldsChanged = true
  }
  let stepFields: Pick<AppState, 'stepId' | 'baseStepId' | 'unlocked' | 'grandfatheredStepId'> = {
    stepId: local.stepId,
    baseStepId: local.baseStepId,
    unlocked: local.unlocked,
    grandfatheredStepId: local.grandfatheredStepId,
  }
  if (newer('step')) {
    stepFields = {
      stepId: incoming.stepId,
      baseStepId: incoming.baseStepId,
      unlocked: incoming.unlocked,
      grandfatheredStepId: incoming.grandfatheredStepId,
    }
    fieldTimes.step = it.step
    fieldsChanged = true
  }

  // The other roads converge the same way: the newer write of a track wins,
  // and a track only the other tab has is adopted. History is then replayed,
  // so unlocks follow the merged sessions rather than either tab's snapshot.
  let tracks = local.tracks
  let tracksChanged = false
  for (const skill of SKILL_IDS) {
    if (skill === 'planche') continue
    const theirs = incoming.tracks?.[skill]
    if (!theirs) continue
    const key = stepField(skill)
    const ours = local.tracks?.[skill]
    const goalKey = `repGoal.${skill}`
    const newerGoal = newer(goalKey)
    if (!ours || newer(key) || newerGoal) {
      const road = !ours || newer(key) ? theirs : ours
      const repGoal = !ours || newerGoal ? theirs.repGoal : ours.repGoal
      const merged = road.repGoal === repGoal ? road : { ...road, repGoal }
      tracks = { ...tracks, [skill]: merged }
      if ((!ours || newer(key)) && it[key] !== undefined) fieldTimes[key] = it[key]
      if (newerGoal) fieldTimes[goalKey] = it[goalKey]
      tracksChanged = true
      fieldsChanged = true
    }
  }

  const symptomIds = new Set((local.symptoms ?? []).map((s) => s.id))
  const newSymptoms = (incoming.symptoms ?? []).filter((s) => !symptomIds.has(s.id))
  const measurementTimes = new Set(local.measurements.map((m) => m.at))
  const newMeasurements = incoming.measurements.filter((m) => !measurementTimes.has(m.at))
  const lastBackupAt = Math.max(local.lastBackupAt ?? 0, incoming.lastBackupAt ?? 0) || undefined
  const measureSnoozedAt = Math.max(local.measureSnoozedAt ?? 0, incoming.measureSnoozedAt ?? 0) || undefined
  const assessment =
    incoming.assessment && (!local.assessment || incoming.assessment.at > local.assessment.at)
      ? incoming.assessment
      : local.assessment
  const tombstonesChanged = tombstones.length !== (local.deletedSessionIds ?? []).length
  const gym = mergeGym(local.gym, incoming.gym)
  const gymChanged = gym !== local.gym

  if (
    !sessionsChanged &&
    !gymChanged &&
    !fieldsChanged &&
    !tombstonesChanged &&
    newSymptoms.length === 0 &&
    newMeasurements.length === 0 &&
    lastBackupAt === local.lastBackupAt &&
    measureSnoozedAt === local.measureSnoozedAt &&
    assessment === local.assessment
  ) {
    return local
  }

  const merged: AppState = {
    ...local,
    ...stepFields,
    onboarded,
    startedAt,
    name,
    settings,
    profile,
    videoLinks,
    setups,
    ...(local.skillRoutines || routineKeys.size ? { skillRoutines } : {}),
    fieldTimes,
    deletedSessionIds: tombstones,
    symptoms: [...(local.symptoms ?? []), ...newSymptoms].sort((a, b) => a.at - b.at).slice(-MAX_SYMPTOMS),
    measurements: [...local.measurements, ...newMeasurements].sort((a, b) => a.at - b.at),
    lastBackupAt,
    measureSnoozedAt,
    ...(assessment ? { assessment } : {}),
    ...(tracks ? { tracks } : {}),
    ...(gym ? { gym } : {}),
  }
  return sessionsChanged || tracksChanged || stepFields.stepId !== local.stepId
    ? rebuildDerivedState(merged, [...byId.values()].sort((a, b) => a.startedAt - b.startedAt))
    : merged
}

/**
 * Setup finished again over a history (a tab that showed the welcome screen
 * over saved training, say). Finishing it once replaced the measurements, the
 * kit, the birth year, the start date and the placements — an athlete placed
 * at tuck went back to foundations. Now it marks setup finished and fills in
 * only what was never given: logged history, placements and any answer the
 * athlete already gave stay as they are, kit is only ever added, and a
 * measurement is added beside the others.
 */
function completeOnboardingOverHistory(
  state: AppState,
  action: Extract<Action, { type: 'COMPLETE_ONBOARDING' }>,
): AppState {
  const times = state.fieldTimes ?? {}
  const given = (key: string) => times[key] !== undefined
  const applied: string[] = []
  const profile: Profile = { ...state.profile }
  const write = profile as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(action.profile)) {
    if (value === undefined || key === 'skills') continue
    if (key === 'equipment') {
      const union = [...new Set([...state.profile.equipment, ...(Array.isArray(value) ? value : [])])]
      if (union.length !== state.profile.equipment.length) {
        profile.equipment = union
        applied.push('profile.equipment')
      }
      continue
    }
    if (write[key] !== undefined && given(`profile.${key}`)) continue
    if (JSON.stringify(write[key]) === JSON.stringify(value)) continue
    write[key] = value
    applied.push(`profile.${key}`)
  }
  if (action.heightCm !== undefined && profile.heightCm === undefined) {
    profile.heightCm = action.heightCm
    applied.push('profile.heightCm')
  }
  const chosen = [...new Set((action.skills ?? ['planche']).filter((id) => SKILL_ID_SET.has(id)))]
  const skills = state.profile.skills?.length && given('profile.skills') ? state.profile.skills : chosen.length ? chosen : ['planche' as SkillId]
  if (JSON.stringify(skills) !== JSON.stringify(state.profile.skills)) {
    profile.skills = skills
    applied.push('profile.skills')
  }
  const settings: Settings = { ...state.settings }
  if (!given('settings.weeklyGoal')) Object.assign(settings, goalChange(state, action.weeklyGoal))
  if (!given('settings.units')) settings.units = action.units
  if (action.sessionMinutes !== undefined && Number.isFinite(action.sessionMinutes) && !given('settings.sessionMinutes')) {
    settings.sessionMinutes = Math.min(120, Math.max(5, Math.round(action.sessionMinutes)))
  }
  for (const key of ['weeklyGoal', 'goalBefore', 'goalHistory', 'units', 'sessionMinutes'] as const) {
    if (settings[key] !== state.settings[key]) applied.push(`settings.${key}`)
  }
  const name = state.name.trim() ? state.name : action.name
  if (name !== state.name) applied.push('name')
  const at = Date.now()
  const measurement: Measurement | undefined =
    action.weightKg !== undefined || action.heightCm !== undefined
      ? { at, weightKg: action.weightKg, heightCm: action.heightCm }
      : undefined
  let next: AppState = {
    ...state,
    onboarded: true,
    name,
    ...(state.assessment || !action.assessment ? {} : { assessment: action.assessment }),
    profile,
    settings,
    measurements: measurement ? [...state.measurements, measurement].sort((a, b) => a.at - b.at) : state.measurements,
    fieldTimes: stamp(state, applied, at),
  }
  // A road the athlete had not started is placed as answered; a road already
  // walked keeps its place (`addTrack` leaves an existing track alone).
  for (const skill of skills) {
    if (skill === 'planche') continue
    const placement = action.placements?.[skill]
    if (next.tracks?.[skill]) continue
    next = addTrack(next, skill, at, placement?.stepId, placement?.assessment)
    if (placement?.goalStepId && isStepOf(placement.goalStepId, skill)) {
      next = withTrack(next, skill, { goalStepId: placement.goalStepId })
    }
    next = { ...next, fieldTimes: stamp(next, [stepField(skill)], at) }
  }
  for (const event of action.symptoms ?? []) next = appendSymptom(next, event)
  return next
}

function reduceAction(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'SAVE_SESSION': {
      if (action.expectedEpoch && action.expectedEpoch !== state.epoch) return state
      let incoming = action.session
      // A deleted session stays deleted. Saved again (a resumed draft, a second
      // tap), it came back in memory and vanished again on the next load.
      if ((state.deletedSessionIds ?? []).includes(incoming.id)) return state
      // One session per id: the same save twice is one session, and a later
      // save of it replaces the earlier one. Two copies once counted twice for
      // the goal and the load until a reload set one aside as conflicting.
      const existing = state.sessions.find((s) => s.id === incoming.id)
      if (action.resumeFrom !== undefined) {
        if (!existing?.remaining || skillPlanVersion(existing) !== action.resumeFrom) return state
        incoming = continueSkillSession(existing, incoming)
      }
      if (existing) {
        if (JSON.stringify(existing) === JSON.stringify(incoming)) return state
        const sessions = state.sessions.map((s) => (s.id === incoming.id ? incoming : s))
        return rebuildDerivedState({ ...state, sessions }, sessions)
      }
      if (state.sessions.some((s) => s.startedAt > incoming.startedAt)) {
        return rebuildDerivedState(state, [...state.sessions, incoming])
      }
      return applySession(state, incoming).next
    }
    case 'REVISE_SKILL_REMAINDER': {
      if (action.expectedEpoch && action.expectedEpoch !== state.epoch) return state
      const session = state.sessions.find((s) => s.id === action.sessionId)
      if (!session?.remaining || skillPlanVersion(session) !== action.from || !Number.isInteger(action.skipped) || action.skipped < 0) return state
      const revised = reviseSkillRemainder(session, action.remaining, action.skipped, Date.now())
      return { ...state, sessions: state.sessions.map((s) => s.id === session.id ? revised : s) }
    }
    case 'DELETE_SESSION': {
      const deletedSessionIds = [...new Set([...(state.deletedSessionIds ?? []), action.id])].slice(-MAX_TOMBSTONES)
      return rebuildDerivedState(
        { ...state, deletedSessionIds },
        state.sessions.filter((s) => s.id !== action.id),
      )
    }
    case 'SET_SETTINGS': {
      const patch: Partial<Settings> = {
        ...action.patch,
        ...(typeof action.patch.weeklyGoal === 'number' ? goalChange(state, action.patch.weeklyGoal) : {}),
      }
      return {
        ...state,
        settings: { ...state.settings, ...patch },
        fieldTimes: stamp(state, Object.keys(patch).map((k) => `settings.${k}`)),
      }
    }
    case 'SET_WEEK_PLAN': {
      const weekPlan = sanitizeWeekPlan(action.plan)
      // The days the athlete has named are the sessions they mean to do: the
      // weekly goal follows, or it would go on asking for a different number.
      const days = plannedTrainingDays(weekPlan)
      const goal = days > 0 ? goalChange(state, days) : {}
      return {
        ...state,
        settings: { ...state.settings, weekPlan, ...goal },
        fieldTimes: stamp(state, ['settings.weekPlan', ...Object.keys(goal).map((k) => `settings.${k}`)]),
      }
    }
    case 'SET_STEP': {
      const skill = skillOfStep(action.stepId)
      if (!STEP_BY_ID[action.stepId] || !trackOf(state, skill).unlocked.includes(action.stepId)) return state
      return { ...withTrack(state, skill, { stepId: action.stepId }), fieldTimes: stamp(state, [stepField(skill)]) }
    }
    case 'SKIP_TO_STEP':
      return {
        ...skipToStep(state, action.stepId),
        fieldTimes: stamp(state, [stepField(skillOfStep(action.stepId))]),
      }
    case 'ADD_SKILL': {
      if (!SKILL_ID_SET.has(action.skill)) return state
      const placed = addTrack(state, action.skill, Date.now(), action.stepId, action.assessment)
      const goal =
        action.goalStepId && isStepOf(action.goalStepId, action.skill) && action.skill !== 'planche'
          ? withTrack(placed, action.skill, { goalStepId: action.goalStepId })
          : placed
      const current = activeSkills(goal)
      const skills = current.includes(action.skill) ? current : [...current, action.skill]
      return {
        ...goal,
        profile: { ...goal.profile, skills },
        fieldTimes: stamp(state, ['profile.skills', stepField(action.skill)]),
      }
    }
    case 'SET_SKILLS': {
      const wanted = [...new Set(action.skills.filter((id) => SKILL_ID_SET.has(id)))]
      if (!wanted.length) return state
      // A skill listed for the first time starts at the beginning of its road.
      let next = state
      for (const skill of wanted) next = addTrack(next, skill, Date.now())
      return {
        ...next,
        profile: { ...next.profile, skills: wanted },
        fieldTimes: stamp(state, ['profile.skills']),
      }
    }
    case 'SET_GOAL': {
      const skill = skillOfStep(action.stepId)
      if (!STEP_BY_ID[action.stepId]) return state
      return {
        ...withTrack(state, skill, { goalStepId: action.stepId }),
        fieldTimes: stamp(state, [skill === 'planche' ? 'profile.goalStepId' : stepField(skill)]),
      }
    }
    case 'SET_REP_GOAL': {
      if (!isRepGoal(action.skill, action.exerciseId)) return state
      const track = state.tracks?.[action.skill]
      if (!track || track.repGoal === action.exerciseId) return state
      return {
        ...state,
        tracks: { ...state.tracks, [action.skill]: { ...track, repGoal: action.exerciseId } },
        fieldTimes: stamp(state, [`repGoal.${action.skill}`]),
      }
    }
    case 'COMPLETE_ONBOARDING': {
      if (hasHistory(state)) return completeOnboardingOverHistory(state, action)
      // The top-level step is the planche's; an athlete who did not choose the
      // planche keeps it at its first step, untrained and out of the way.
      const target = isStepOf(action.stepId, 'planche') ? STEP_BY_ID[action.stepId] : STEP_BY_ID.foundations
      const unlocked = roadUpTo(target.id)
      const chosen = [...new Set((action.skills ?? ['planche']).filter((id) => SKILL_ID_SET.has(id)))]
      const skills: SkillId[] = chosen.length ? chosen : ['planche']
      let next: AppState = {
        ...state,
        onboarded: true,
        name: action.name,
        startedAt: Date.now(),
        stepId: target.id,
        baseStepId: target.id,
        unlocked,
        ...(action.assessment ? { assessment: action.assessment } : {}),
        profile: { ...action.profile, heightCm: action.heightCm ?? action.profile.heightCm, skills },
        measurements:
          action.weightKg !== undefined || action.heightCm !== undefined
            ? [{ at: Date.now(), weightKg: action.weightKg, heightCm: action.heightCm }]
            : [],
        settings: {
          ...state.settings,
          weeklyGoal: action.weeklyGoal,
          units: action.units,
          ...(action.sessionMinutes !== undefined && Number.isFinite(action.sessionMinutes)
            ? { sessionMinutes: Math.min(120, Math.max(5, Math.round(action.sessionMinutes))) }
            : {}),
        },
        fieldTimes: stamp(state, [
          'name',
          'step',
          'settings.weeklyGoal',
          'settings.units',
          ...(action.sessionMinutes !== undefined ? ['settings.sessionMinutes'] : []),
          'profile.skills',
          ...skills.filter((skill) => skill !== 'planche').map(stepField),
          ...Object.keys(action.profile).map((k) => `profile.${k}`),
        ]),
      }
      for (const skill of skills) {
        if (skill === 'planche') continue
        const placement = action.placements?.[skill]
        next = addTrack(next, skill, Date.now(), placement?.stepId, placement?.assessment)
        if (placement?.goalStepId && isStepOf(placement.goalStepId, skill)) {
          next = withTrack(next, skill, { goalStepId: placement.goalStepId })
        }
      }
      for (const event of action.symptoms ?? []) next = appendSymptom(next, event)
      return next
    }
    case 'SET_VIDEO': {
      const videoLinks = { ...state.videoLinks }
      if (action.url) videoLinks[action.exerciseId] = action.url
      else delete videoLinks[action.exerciseId]
      return { ...state, videoLinks, fieldTimes: stamp(state, [`videoLinks.${action.exerciseId}`]) }
    }
    case 'LOG_MEASUREMENT': {
      const entry: Measurement = { at: Date.now() }
      if (action.weightKg !== undefined && action.weightKg >= 20 && action.weightKg <= 400) {
        entry.weightKg = action.weightKg
      }
      if (action.heightCm !== undefined && action.heightCm >= 100 && action.heightCm <= 250) {
        entry.heightCm = action.heightCm
      }
      if (entry.weightKg === undefined && entry.heightCm === undefined) return state
      return {
        ...state,
        measurements: [...state.measurements, entry],
        ...(entry.heightCm !== undefined
          ? {
              profile: { ...state.profile, heightCm: entry.heightCm },
              // Stamped like any profile edit, or two tabs never agree on the height.
              fieldTimes: stamp(state, ['profile.heightCm'], entry.at),
            }
          : {}),
      }
    }
    case 'SNOOZE_MEASURE':
      return { ...state, measureSnoozedAt: Date.now() }
    case 'SET_PROFILE':
      return {
        ...state,
        profile: { ...state.profile, ...action.patch },
        fieldTimes: stamp(state, Object.keys(action.patch).map((k) => `profile.${k}`)),
      }
    case 'SET_NAME':
      return state.name === action.name ? state : { ...state, name: action.name, fieldTimes: stamp(state, ['name']) }
    case 'STAMP_BACKUP':
      return { ...state, lastBackupAt: action.at }
    case 'RECORD_SYMPTOM':
      return appendSymptom(state, action.event)
    case 'UPDATE_SET_FORM': {
      let found = false
      const at = Date.now()
      const sessions = state.sessions.map((s) => {
        if (s.id !== action.sessionId) return s
        const sets = s.sets.map((set) => {
          if (set.at !== action.setAt) return set
          const next = updateSetReview(set, action.form, at, action.source)
          if (next !== set) found = true
          return next
        })
        return found ? { ...s, sets, updatedAt: Math.max(s.updatedAt ?? 0, at) } : s
      })
      if (!found) return state
      // Unlocks and badges depend on form evidence, so history is replayed.
      return rebuildDerivedState({ ...state, sessions }, sessions)
    }
    case 'UPDATE_SET_TIMING': {
      if (!Number.isFinite(action.value) || action.value < 0) return state
      let found = false
      const sessions = state.sessions.map((s) => {
        if (s.id !== action.sessionId) return s
        const sets = s.sets.map((set) => {
          if (set.at !== action.setAt || set.kind !== 'hold') return set
          found = true
          // The stopwatch reading is the observation; it survives a re-timing.
          return { ...set, value: Math.round(action.value * 10) / 10, timing: action.timing, timingEditedAt: Math.max(Date.now(), (set.timingEditedAt ?? 0) + 1) }
        })
        return found ? { ...s, sets, updatedAt: Date.now() } : s
      })
      return found ? rebuildDerivedState({ ...state, sessions }, sessions) : state
    }
    case 'ATTACH_SET_CLIP': {
      let found = false
      const sessions = state.sessions.map((s) => {
        if (s.id !== action.sessionId) return s
        const sets = s.sets.map((set) => {
          if (set.at !== action.setAt || set.clipKey === action.clipKey) return set
          found = true
          return { ...set, clipKey: action.clipKey, clipEditedAt: Math.max(Date.now(), (set.clipEditedAt ?? 0) + 1) }
        })
        return found ? { ...s, sets, updatedAt: Date.now() } : s
      })
      return found ? { ...state, sessions } : state
    }
    case 'SET_SKILL_ROUTINE': {
      if ((action.expectedEpoch && action.expectedEpoch !== state.epoch) || !validRoutineId(action.id)) return state
      const skillRoutines = { ...state.skillRoutines }
      if (action.routine) {
        const routine = readSkillRoutine(action.routine)
        if (!routine) return state
        skillRoutines[action.id] = routine
      } else delete skillRoutines[action.id]
      return { ...state, skillRoutines, fieldTimes: stamp(state, ['skillRoutine.' + action.id]) }
    }
    case 'SET_SETUP': {
      const setups = { ...(state.setups ?? {}) }
      const key = `setup.${action.exerciseId}`
      const fieldTimes = stamp(state, [key], Math.max(Date.now(), (setups[action.exerciseId]?.updatedAt ?? 0) + 1))
      if (action.setup) setups[action.exerciseId] = { ...action.setup, updatedAt: fieldTimes[key] }
      else delete setups[action.exerciseId]
      return { ...state, setups, fieldTimes }
    }
    case 'GYM': {
      if (action.expectedEpoch && action.expectedEpoch !== state.epoch) return state
      const gym = reduceGym(state.gym, action.op)
      return gym === state.gym ? state : { ...state, gym }
    }
    case 'MERGE_EXTERNAL':
      return mergeExternalState(state, action.incoming)
    case 'REPLACE': {
      const replaced = reconcileAchievements(normalizeState(action.state))
      if (action.reason === 'sample') {
        // Sample data is a different dataset, not an edit of this one.
        return {
          ...replaced,
          epoch: newEpoch(),
          retiredEpochs: [...(state.retiredEpochs ?? []), ...(state.epoch ? [state.epoch] : [])].slice(
            -MAX_RETIRED_EPOCHS,
          ),
        }
      }
      return replaced
    }
    case 'IMPORT_REPLACE': {
      // The guard that makes the import a transaction: if anything was saved
      // after the file was staged, the staged snapshot is stale and replacing
      // with it would silently erase that newer work.
      if ((state.rev ?? 0) !== action.expectedRev) return state
      const imported = reconcileAchievements(normalizeState(action.state))
      return {
        ...imported,
        epoch: newEpoch(),
        retiredEpochs: [...(state.retiredEpochs ?? []), ...(state.epoch ? [state.epoch] : [])].slice(
          -MAX_RETIRED_EPOCHS,
        ),
      }
    }
    case 'RESET':
      return {
        ...initialState(),
        settings: { ...state.settings },
        retiredEpochs: [...(state.retiredEpochs ?? []), ...(state.epoch ? [state.epoch] : [])].slice(
          -MAX_RETIRED_EPOCHS,
        ),
      }
  }
}

/** Every change is a new revision, so long operations can detect a newer write. */
export function reducer(state: AppState, action: Action): AppState {
  const next = reduceAction(state, action)
  if (next === state) return state
  return { ...next, rev: Math.max(state.rev ?? 0, next.rev ?? 0) + 1 }
}

/** Whether the latest changes reached durable storage, in the athlete's terms. */
export interface PersistStatus {
  /** The primary copy (localStorage). "Saved" means this. */
  primary: 'ok' | 'failed' | 'held'
  /** The second on-device copy (IndexedDB). */
  mirror: 'ok' | 'failed' | 'pending' | 'idle'
  error?: string
  /** Writes are held because a newer version of the app saved this data: refreshing is the fix (`App`'s banner says so). */
  newer?: true
}

interface StoreValue {
  state: AppState
  dispatch: (action: Action) => void
  /** The latest state, readable from async code after its awaits. */
  getState: () => AppState
  /** Check at the point of use before removing recordings based on this history. */
  isHistoryCurrent: (sessions: AppState['sessions']) => boolean
  persist: PersistStatus
  boot: BootInfo
  /** Resolve an unreadable boot: start fresh (the original stays quarantined). */
  startFresh: () => void
  /** Retry writing the current state to both copies now. */
  retrySave: () => void
}

const StoreCtx = createContext<StoreValue | null>(null)

/** How long boot waits for the mirror before showing an editable UI anyway. */
const MIRROR_BOOT_WAIT_MS = 1500

/** Whether a failed write was the browser running out of room for this site. */
function isQuotaError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { name?: unknown; code?: unknown }
  return e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22 || e.code === 1014
}

/**
 * Keep a copy that is about to be written over, in the quarantine slot. An
 * earlier copy already kept there is never replaced: false means this one
 * could not be kept.
 */
function setAside(raw: string, reason: string): boolean {
  const kept = quarantinedData()
  if (kept) return kept.raw === raw
  return quarantine(raw, reason)
}

const NEWER_VERSION_NOTICE =
  'Your data was saved by a newer version of Fitness Lab. This copy of the app is older, so it is not saving anything: refresh the page to update it.'

export function StoreProvider({ children }: { children: ReactNode }) {
  const [load] = useState(loadState)
  const [state, dispatch] = useReducer(reducer, load.state)
  const stateRef = useRef(state)
  stateRef.current = state
  const savedPrimary = useRef<{ sessions: AppState['sessions']; json: string } | null>(null)
  const mirrorTimer = useRef<number | undefined>(undefined)
  const pendingMirror = useRef<string | null>(null)
  // The mirror can hold work the primary copy never got (a full disk fails
  // the primary write), so nothing is written to it until the boot read has
  // looked. The first write after a stale boot once replaced three sessions
  // with one.
  const mirrorOpen = useRef(false)
  const [mirrorChecked, setMirrorChecked] = useState(false)
  // A failed save is said once a session, not on every write.
  const storageWarned = useRef(false)
  const completedSetupEpoch = useRef<string | null>(null)
  // A newer version's data is never written over: its fields would be lost.
  const [newerHeld, setNewerHeld] = useState(Boolean(load.newer))
  const newerRef = useRef(Boolean(load.newer))
  const [persist, setPersist] = useState<PersistStatus>({ primary: load.failed || load.newer ? 'held' : 'ok', mirror: 'idle' })
  const [boot, setBoot] = useState<BootInfo>(() =>
    load.failed
      ? { phase: 'checking-backup', failure: { reason: load.failed, bytes: load.rawBytes ?? 0 } }
      : load.empty
        ? { phase: 'checking-backup' }
        : { phase: 'ready' },
  )
  // While the saved data is unreadable and unresolved, nothing may overwrite
  // it — not even the empty placeholder state the app is showing.
  const holdWrites = newerHeld || boot.phase === 'unreadable' || (boot.phase === 'checking-backup' && Boolean(load.failed))
  const holdRef = useRef(holdWrites)
  holdRef.current = holdWrites

  const holdForNewer = useCallback(() => {
    if (newerRef.current) return
    newerRef.current = true
    holdRef.current = true
    window.clearTimeout(mirrorTimer.current)
    pendingMirror.current = null
    setNewerHeld(true)
    pushToast(NEWER_VERSION_NOTICE, 'danger')
  }, [])

  // Said once, even where effects run twice (StrictMode in development).
  const newerAnnounced = useRef(false)
  useEffect(() => {
    if (!load.newer || newerAnnounced.current) return
    newerAnnounced.current = true
    pushToast(NEWER_VERSION_NOTICE, 'danger')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const flushMirror = useCallback(() => {
    window.clearTimeout(mirrorTimer.current)
    // Never before the boot read has looked, and never while writes are held.
    if (!mirrorOpen.current || holdRef.current) return
    const json = pendingMirror.current
    if (json === null) return
    pendingMirror.current = null
    void writeMirror(json).then((ok) => {
      setPersist((p) => (p.mirror === (ok ? 'ok' : 'failed') ? p : { ...p, mirror: ok ? 'ok' : 'failed' }))
    })
  }, [])

  const writeNow = useCallback(
    (current: AppState) => {
      let json: string
      try {
        json = JSON.stringify(current)
      } catch {
        savedPrimary.current = null
        return
      }
      try {
        localStorage.setItem(STORAGE_KEY, json)
        savedPrimary.current = { sessions: current.sessions, json }
        if (current.onboarded && current.epoch && completedSetupEpoch.current !== current.epoch) {
          // Only retire the unfinished setup once the completed profile is on disk.
          try {
            localStorage.removeItem(SETUP_DRAFT_KEY)
            completedSetupEpoch.current = current.epoch
          } catch { /* The completed profile is already saved. */ }
        }
        setPersist((p) => (p.primary === 'ok' && !p.error ? p : { ...p, primary: 'ok', error: undefined }))
      } catch (err) {
        savedPrimary.current = null
        // Storage full, evicted, or private mode. Keep going: the mirror is the
        // recovery copy for exactly this failure — but say so, because silence
        // here is how an athlete closes the app believing a session was saved.
        const full = isQuotaError(err)
        setPersist((p) => ({ ...p, primary: 'failed', error: full ? 'storage is full' : 'storage unavailable' }))
        if (!storageWarned.current) {
          storageWarned.current = true
          pushToast(
            full
              ? 'Storage on this device is full, so your latest changes may not be kept. Export a backup now (Settings → Data), then free up some space.'
              : 'This browser is not letting Fitness Lab save, so your latest changes may not be kept. Export a backup now (Settings → Data).',
            'danger',
          )
        }
      }
      // Not reported as 'pending' in React state: toggling it on every change
      // would re-render every store consumer twice per write for no benefit.
      pendingMirror.current = json
      window.clearTimeout(mirrorTimer.current)
      mirrorTimer.current = window.setTimeout(flushMirror, MIRROR_DEBOUNCE_MS)
    },
    [flushMirror],
  )

  // Persist on every change: localStorage immediately, the IndexedDB mirror
  // debounced (it's the recovery copy, not the hot path).
  useEffect(() => {
    if (holdWrites) {
      setPersist((p) => (p.primary === 'held' ? p : { ...p, primary: 'held' }))
      return
    }
    writeNow(state)
  }, [state, holdWrites, writeNow])

  // A pending mirror write must not die with a backgrounded tab: hidden can be
  // the last moment a phone ever runs this page.
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushMirror()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flushMirror)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flushMirror)
    }
  }, [flushMirror])

  // Other tabs are independent writers; fold their writes in.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== STORAGE_KEY || !event.newValue) return
      try {
        const parsed = JSON.parse(event.newValue)
        // A newer version is open elsewhere: merging would strip its fields
        // and the next write would put the stripped copy back.
        if (isNewerSave(parsed)) {
          holdForNewer()
          return
        }
        if (newerRef.current) return
        dispatch({ type: 'MERGE_EXTERNAL', incoming: normalizeState(parsed) })
      } catch {
        /* ignore an incomplete/corrupt external write */
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [holdForNewer])

  // Boot reads the mirror every time, before anything is written to it.
  // Primary copy missing or unreadable: look for the mirror before handing the
  // athlete an editable app. A restore that arrives *after* they have started
  // using it must not overwrite what they did — that is the late-mirror race
  // that replaced fresh onboarding choices with an older recovered state — and
  // the copy it found is kept aside rather than lost to the next mirror write.
  // Primary copy read fine: the mirror can still be newer (a full disk fails
  // the primary write and only the mirror gets the session), so it is merged
  // in; the merge keeps the newer of everything and honours deletions.
  useEffect(() => {
    let cancelled = false
    const checking = boot.phase === 'checking-backup'
    const bootRev = stateRef.current.rev ?? 0
    let settled = false
    const finishWithoutRestore = () => {
      if (settled || !checking) return
      settled = true
      setBoot((b) => (load.failed ? { ...b, phase: 'unreadable' } : { phase: 'ready' }))
    }
    const timer = checking ? window.setTimeout(finishWithoutRestore, MIRROR_BOOT_WAIT_MS) : undefined
    /**
     * The boot read is done, so the mirror may be written from now on. A merge
     * or restore drops the write queued from the stale state (the next state's
     * write queues its own); `keepClosed` leaves the mirror as it is.
     */
    const openMirror = (dropPending: boolean, keepClosed = false) => {
      if (keepClosed || newerRef.current) return
      if (dropPending) pendingMirror.current = null
      mirrorOpen.current = true
      setMirrorChecked(true)
      if (pendingMirror.current !== null) {
        window.clearTimeout(mirrorTimer.current)
        mirrorTimer.current = window.setTimeout(flushMirror, MIRROR_DEBOUNCE_MS)
      }
    }
    void readMirror().then((raw) => {
      if (cancelled) return
      let parsed: unknown = null
      if (raw) {
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = null
        }
      }
      if (isNewerSave(parsed)) {
        // A newer version wrote the mirror; this one must not write over it.
        holdForNewer()
        window.clearTimeout(timer)
        finishWithoutRestore()
        return
      }
      let recovered: AppState | null = null
      if (raw && parsed) {
        try {
          const candidate = normalizeState(parsed)
          if (hasSubstance(candidate)) recovered = candidate
        } catch {
          recovered = null
        }
      }
      if (!raw || !recovered || newerRef.current) {
        window.clearTimeout(timer)
        finishWithoutRestore()
        openMirror(false)
        return
      }
      if (checking) {
        if ((stateRef.current.rev ?? 0) !== bootRev) {
          // The athlete has already acted. Their newer state wins; the older
          // copy is offered, not imposed — and kept, because the next mirror
          // write would otherwise be the end of it.
          const kept = setAside(raw, 'An on-device backup found after you had started; your newer data was kept.')
          pushToast(
            kept
              ? 'An older on-device backup was found after you had started. Your current data was kept, and the backup is kept aside in Settings → Data.'
              : 'An older on-device backup was found after you had started. Your current data was kept — export it before restoring anything else.',
            'info',
            8000,
          )
          openMirror(false, !kept)
          return
        }
        window.clearTimeout(timer)
        settled = true
        dispatch({ type: 'REPLACE', state: recovered, reason: 'restore' })
        setBoot({ phase: 'ready' })
        pushToast(
          load.failed
            ? 'Your saved data could not be read, so the on-device backup was restored. The unreadable copy is kept aside in Settings → Data.'
            : 'Restored your data from the on-device backup.',
          'success',
          6000,
        )
        openMirror(true)
        return
      }
      const local = stateRef.current
      const merged = mergeExternalState(local, recovered)
      if (merged === local) {
        openMirror(false)
        return
      }
      if (local.epoch !== recovered.epoch && merged.epoch !== recovered.epoch) {
        // A different dataset, and this one stays. One this browser replaced on
        // purpose (a reset, an import) is let go; any other is kept aside first.
        const retired = recovered.epoch !== undefined && (local.retiredEpochs ?? []).includes(recovered.epoch)
        const kept = retired || setAside(raw, 'A different on-device backup was found; the data in this browser was kept.')
        if (!retired) {
          pushToast(
            kept
              ? 'A different on-device backup was found. The data in this browser was kept, and the backup is kept aside in Settings → Data.'
              : 'A different on-device backup was found. The data in this browser was kept — export it before restoring anything else.',
            'info',
            8000,
          )
        }
        openMirror(false, !kept)
        return
      }
      dispatch({ type: 'MERGE_EXTERNAL', incoming: recovered })
      pushToast(
        'Changes that had not reached this browser’s main storage were found in the on-device backup and put back.',
        'success',
        6000,
      )
      openMirror(true)
    })
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Once there is anything worth protecting, ask the browser to exempt this
  // origin from automatic storage cleanup.
  useEffect(() => {
    if (state.onboarded) void requestPersistence()
  }, [state.onboarded])

  // Theme: apply the class and mirror the choice for the pre-paint bootstrap.
  useEffect(() => {
    const t = state.settings.theme
    try {
      localStorage.setItem(THEME_KEY, t)
    } catch {
      /* non-fatal */
    }
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const dark = t === 'system' ? mq.matches : t === 'dark'
      document.documentElement.classList.toggle('dark', dark)
    }
    apply()
    if (t === 'system') {
      mq.addEventListener('change', apply)
      return () => mq.removeEventListener('change', apply)
    }
  }, [state.settings.theme])

  useEffect(() => {
    configureAudio(state.settings.sound, state.settings.voice, state.settings.volume, state.settings.soundThroughSilent === true)
    // Every argument is a dependency: without the last, switching on "play
    // through the silent switch" did nothing until another sound setting moved.
  }, [state.settings.sound, state.settings.voice, state.settings.volume, state.settings.soundThroughSilent])

  const getState = useCallback(() => stateRef.current, [])
  const isHistoryCurrent = useCallback((sessions: AppState['sessions']) => {
    const saved = savedPrimary.current
    if (!mirrorChecked || holdRef.current || newerRef.current || persist.primary !== 'ok' ||
        stateRef.current.sessions !== sessions || saved?.sessions !== sessions) return false
    // Another tab can commit a restore before its storage event reaches React.
    try { return localStorage.getItem(STORAGE_KEY) === saved.json } catch { return false }
  }, [mirrorChecked, persist.primary])
  const startFresh = useCallback(() => setBoot({ phase: 'ready' }), [])
  const retrySave = useCallback(() => {
    writeNow(stateRef.current)
    flushMirror()
  }, [writeNow, flushMirror])

  const value = useMemo(
    () => ({ state, dispatch, getState, isHistoryCurrent, persist: newerHeld ? { ...persist, newer: true as const } : persist, boot, startFresh, retrySave }),
    [state, getState, isHistoryCurrent, persist, newerHeld, boot, startFresh, retrySave],
  )
  return <StoreCtx.Provider value={value}>{children}</StoreCtx.Provider>
}

export function useStore(): StoreValue {
  const v = useContext(StoreCtx)
  if (!v) throw new Error('useStore must be used inside StoreProvider')
  return v
}

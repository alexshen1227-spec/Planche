import type { AppState, CheckIn, SetLog, Settings, TrainingSurface, Workout } from '../types'
import { readinessTimeline } from './signals'
import { pushToast } from './toast'
import { calendarDaysBetween } from './time'

/**
 * Crash-proof live-session storage.
 *
 * A phone that sleeps or backgrounds the tab can have its page discarded by
 * the OS to reclaim memory — which used to wipe an in-progress workout
 * entirely. Every meaningful change is mirrored here so the session can be
 * picked up exactly where it left off, even after a full reload.
 */

export const SKILL_DRAFT_KEY = 'planchelab.draft'
/**
 * Older than this, a draft with nothing logged (a hold that was running when
 * the page went away) is yesterday's session, not an interruption. A draft
 * with saved sets, a recorded interruption or a decision to skip/stop survives
 * until the athlete finishes or discards it.
 */
export const MAX_EMPTY_DRAFT_AGE_MS = 18 * 3_600_000

export interface SessionDraft {
  v: 1 | 2
  /** Allocated when the player opens so a restored draft still names the same session. */
  sessionId?: string
  epoch?: string
  savedAt: number
  workout: Workout
  startedAt: number
  /** Inactive time already completed before the current pause. */
  pausedMs?: number
  /** Wall-clock time when the app most recently became inactive. */
  pausedAt?: number
  blockIndex: number
  setIndex: number
  logs: SetLog[]
  /** A hold was running when the page went away. */
  wasHolding: boolean
  /** Seconds already accumulated on that interrupted hold. */
  holdElapsed: number
  restEndsAt: number | null
  /** Stable phases that can be resumed exactly. Older v1 drafts omit this. */
  phase?: 'ready' | 'rest' | 'summary'
  /** A backgrounded hold awaiting the athlete's log-or-redo decision (credited seconds). */
  interrupted?: number
  /** The stopwatch reading behind `interrupted`, so the raw observation survives a reload. */
  interruptedRaw?: number
  interruptedAt?: { bi: number; si: number; stoppedAt?: number; side?: 'left' | 'right' }
  /** When training actually ended (the summary opened). Review time after it is not training. */
  endedAt?: number
  /** The athlete chose to finish before the plan was complete. */
  finishedEarly?: boolean
  /** Where to return after a mistaken report. Earlier drafts recorded only whether rest was interrupted. */
  attemptReport?: { at: number; setAt?: number; interruptedRest?: boolean; returnTo?: 'rest' | 'ready' }
  restTotal?: number
  checkIn?: CheckIn
  /** Per-set stop setup carried to the next hold. */
  walkedBack?: boolean
  /** Session camera choice; may differ from the profile default. */
  cameraOn?: boolean
  /** Also restore a support chosen before the first completed hold. */
  surface?: TrainingSurface
  rpe?: number
  notes?: string
  /**
   * Timestamps of the sets logged in each block, by block index. The next
   * set's adjusted target is derived from them, so a reload resumes with the
   * same targets the athlete was being given.
   */
  blockLogAts?: Record<number, number[]>
  skippedByBlock?: Record<number, number>
}

export type DraftInput = Omit<SessionDraft, 'v' | 'savedAt'>

export function restoredAttemptReport(state: AppState, draft?: SessionDraft | null) {
  if (!draft || (!draft.logs.length && !draft.attemptReport)) return null
  const saved = draft.attemptReport
  const report = readinessTimeline(state).reverse().find((entry) =>
    entry.source === 'attempt' && entry.joints !== 'good' && entry.at >= draft.startedAt &&
    (saved ? entry.at === saved.at : entry.at <= draft.savedAt),
  )
  if (!report || report.joints === 'good') return null
  return {
    at: report.at, joints: report.joints, regions: report.regions ?? [],
    setAt: saved ? saved.setAt : draft.logs.at(-1)?.at,
    returnTo: saved?.returnTo ?? ((saved?.interruptedRest ?? draft.phase !== 'summary') ? 'rest' as const : undefined),
  }
}

/**
 * Restore choices made inside the session before falling back to Settings.
 *
 * These are session state, not profile state: an athlete can correct the stop
 * setup after one set and can turn filming off for this workout. Losing either
 * on reload changes recorded seconds or unexpectedly reopens the camera.
 */
export function restoredSessionSetup(
  draft: Pick<SessionDraft, 'walkedBack' | 'cameraOn'> | null | undefined,
  settings: Pick<Settings, 'phoneWithinReach' | 'recordForm'>,
): { walkedBack: boolean; cameraOn: boolean } {
  return {
    walkedBack: draft?.walkedBack ?? !settings.phoneWithinReach,
    cameraOn: draft?.cameraOn ?? settings.recordForm,
  }
}

export function saveDraft(input: DraftInput): void {
  try {
    const draft: SessionDraft = { ...input, v: 2, savedAt: Date.now() }
    localStorage.setItem(SKILL_DRAFT_KEY, JSON.stringify(draft))
  } catch {
    // Storage unavailable — the session still runs, it just can't be resumed.
  }
}

/** The athlete still has a log-or-redo decision even when the stop allowance uses all the measured time. */
export function hasPendingHold(draft: Pick<SessionDraft, 'wasHolding' | 'holdElapsed' | 'interrupted'>): boolean {
  return (draft.wasHolding && draft.holdElapsed > 0) || hasInterruptedReading(draft.interrupted)
}

function hasInterruptedReading(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function hasSavedSkillWork(draft: Pick<SessionDraft, 'logs' | 'attemptReport' | 'interrupted' | 'skippedByBlock'>): boolean {
  return Boolean(draft.logs.length || draft.attemptReport || Object.values(draft.skippedByBlock ?? {}).some((count) => count > 0) ||
    hasInterruptedReading(draft.interrupted))
}

export function loadDraft(now = Date.now(), epoch?: string): SessionDraft | null {
  try {
    const raw = localStorage.getItem(SKILL_DRAFT_KEY)
    if (!raw) return null
    const d = JSON.parse(raw) as SessionDraft
    if ((d?.v !== 1 && d?.v !== 2) || !d.workout || !Array.isArray(d.logs)) return null
    if (d.epoch && epoch && d.epoch !== epoch) return null
    // Nothing logged and nothing mid-hold means nothing to lose — don't force
    // someone back into a session they only opened and walked away from. An
    // interrupted first hold still counts as work worth recovering.
    if (d.skippedByBlock) {
      d.skippedByBlock = Object.fromEntries(Object.entries(d.skippedByBlock).filter(([index, count]) =>
        Number.isInteger(Number(index)) && Number.isInteger(count) && count > 0 && count <= (d.workout.blocks?.[Number(index)]?.sets ?? 0)))
    }
    if (!hasSavedSkillWork(d)) {
      // Another tab may own this still-empty workout. Reading it must not erase its snapshot.
      if (now - d.savedAt > MAX_EMPTY_DRAFT_AGE_MS) {
        clearDraft()
        return null
      }
      if (!hasPendingHold(d)) return null
    }
    // An old one is offered like any other, and the athlete is told how old.
    announceOldDraft(d, now)
    return d
  } catch {
    return null
  }
}

/**
 * What to tell the athlete about an unfinished session past the interruption
 * window, or null while it is still a recent interruption.
 */
export function oldDraftNotice(draft: Pick<SessionDraft, 'savedAt' | 'logs' | 'interrupted' | 'attemptReport'>, now = Date.now()): string | null {
  if (!Number.isFinite(draft.savedAt) || now - draft.savedAt <= MAX_EMPTY_DRAFT_AGE_MS) return null
  const days = calendarDaysBetween(draft.savedAt, now)
  const when = days <= 0 ? 'earlier today' : days === 1 ? 'yesterday' : `${days} days ago`
  const sets = draft.logs.length
  if (!sets && draft.interrupted !== undefined) return `Your first hold from ${when} is waiting. Open the workout to log it or redo it.`
  if (!sets && draft.attemptReport) return `Your stopped workout from ${when} is ready to review.`
  if (!sets) return `Your unfinished workout from ${when} is ready to review.`
  return `This unfinished session is from ${when}, with ${sets} ${sets === 1 ? 'set' : 'sets'} logged. Finish it to save those sets, or end it without saving.`
}

/** The draft last announced, so reading it again in the same visit says nothing more. */
let announced: number | undefined

function announceOldDraft(draft: SessionDraft, now: number) {
  const text = oldDraftNotice(draft, now)
  if (!text || announced === draft.savedAt) return
  announced = draft.savedAt
  pushToast(text, 'info', 10_000)
}

export function clearDraft(): void {
  try {
    localStorage.removeItem(SKILL_DRAFT_KEY)
  } catch {
    /* nothing to clean up */
  }
}

export function hasDraft(): boolean {
  return loadDraft() !== null
}
